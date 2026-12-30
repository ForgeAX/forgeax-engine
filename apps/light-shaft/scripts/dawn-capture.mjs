import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { buildFrameModel, decodeTape, summarizePasses } from '@forgeax/engine/rhi-debug';
import { assertCleanLightShaftInspection } from './shaft-metrics.mjs';

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

export function png({ width, height, bytes }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  assert.equal(bytes.length, stride * height);
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw.set(bytes.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function countDraws(pass) {
  const wc = pass?.workCounts ?? {};
  return (wc.drawIndexedIndirect ?? 0) + (wc.drawIndexed ?? 0) + (wc.drawIndirect ?? 0) + (wc.draw ?? 0);
}

function before(a, b) {
  return Boolean(a.length && b.length && a.at(-1).passIndex < b[0].passIndex);
}

function verifySceneSpecificContracts({
  scene, occ, mainBloomPasses, lightShafts, gbufferDraws, matching, withOptionalNeighbors, gate,
}) {
  if (scene === 'alpine') {
    gate(occ.length === 4, 'expected 4 fused light-shaft-occlusion passes, got ' + occ.length);
    gate(!occ.some(p => p.label === 'light-shaft-occlusion-finish'),
      'unexpected standalone light-shaft-occlusion-finish pass');
    gate((lightShafts?.occlusion?.passNames?.length ?? 0) === 4,
      'expected lightShafts.occlusion.passNames length 4');
    gate(before(occ, matching(/atmosphere-opaque-composition/)), 'occlusion before atmosphere');
    const fog = matching(/analytic-fog/);
    if (fog.length) gate(before(occ, fog), 'occlusion before fog');
    gate(lightShafts?.occlusion?.format === 'r16float' && occ.length &&
      occ.every(p => p.colorTargets[0]?.format === 'r16float'), 'r16float occlusion');
    if (!withOptionalNeighbors) {
      gate(mainBloomPasses.length === 0,
        'expected 0 Main HDR Bloom passes in Scene A, got ' + mainBloomPasses.length);
    }
    return;
  }
  gate(lightShafts?.bloom.exposureSource === 'auto', 'Auto exposure');
  gate(gbufferDraws >= 9 && gbufferDraws <= 12,
    'expected Scene B standard-gbuffer draws in [9, 12] (down from 219), got ' + gbufferDraws);
  if (!withOptionalNeighbors) {
    gate(mainBloomPasses.length === 8,
      'expected 8 Main HDR Bloom passes (bloomQuality=3) in Scene B, got ' + mainBloomPasses.length);
  }
}

function verifyBloomTargetAndBindings({ model, bloom, shaftInputs, apply, resolve, lightShafts, gate }) {
  const target = apply?.colorTargets[0];
  const format = lightShafts?.bloom?.format;
  gate(['rg11b10ufloat', 'rgba16float'].includes(format) &&
    bloom.some(p => p.label.includes('downsample')) &&
    bloom.every(p => p === apply || p.colorTargets[0]?.format === format), 'bloom target format');

  gate(resolve?.colorTargets[2]?.format === 'r16float',
    'expected taa-resolve color attachment 2 (stability) format r16float, got ' + resolve?.colorTargets[2]?.format);
  const downBindings = (model.works[shaftInputs[0]?.workRange?.[0]]?.bindings ?? [])
    .filter(b => b.groupIndex === 0)
    .sort((a, b) => a.binding - b.binding);
  gate(JSON.stringify(downBindings.map(b => b.binding)) === JSON.stringify([0, 1, 2, 3, 4]),
    'expected light-shaft-bloom-downsample @group(0) bindings [0,1,2,3,4], got ' +
    JSON.stringify(downBindings.map(b => b.binding)));

  const start = model.commands.find(c => c.kind === 'beginRenderPass' && c.passIndex === apply?.passIndex);
  const bindings = model.works[apply?.workRange?.[0]]?.bindings ?? [];
  const source = binding => bindings.find(b => b.groupIndex === 0 && b.binding === binding)?.resourceId;
  gate(target && start?.params.desc.colorAttachments[0]?.loadOp === 'load',
    'bloom-apply must additively blend onto sceneColor (loadOp=load)');
  gate(source(1) === shaftInputs.at(-1)?.colorTargets[0]?.viewId && !source(4) && !source(5),
    'Apply must read last blurred shaft (slot 1) and autoExposure (slot 3) with zero extra composite slots');
  return { target, start };
}

function findFullResSceneCopies({ model, passes, target, start, previous, apply }) {
  const copies = model.commands.filter(c => {
    if (c.kind !== 'copyTextureToTexture' || !target) return false;
    const { copySize, source: copySrc, destination } = c.params;
    return (copySize.width ?? copySize[0]) === target.width &&
      (copySize.height ?? copySize[1]) === target.height &&
      [copySrc.textureHandleId, destination.textureHandleId].includes(target.textureId) &&
      c.eventIndex <= start?.eventIndex &&
      c.eventIndex > (model.passes[previous?.passIndex]?.endEventIndex ?? -1);
  });
  const copyPasses = passes.filter(p => {
    if (!/copy/i.test(p.label)) return false;
    if (/light-shaft.*bloom/i.test(p.label)) return true;
    return p.passIndex > previous?.passIndex &&
      p.passIndex <= apply?.passIndex &&
      p.colorTargets.some(t => t.width === target?.width && t.height === target?.height);
  });
  return { copies, copyPasses };
}

function summarizeGpuTimings(timings) {
  const frame = timings?.frame;
  return frame?.passes.map(p => ({
    name: p.passName,
    status: p.status,
    ms: p.status === 'measured'
      ? Number(BigInt(p.endTick) - BigInt(p.beginningTick)) * frame.timestampPeriodNanoseconds / 1e6
      : null,
  }));
}

export function summarize(bytes, lightShafts, timings, scene, check, options = {}) {
  const { withOptionalNeighbors = false, label = scene } = options;
  const model = buildFrameModel(decodeTape(bytes).unwrap());
  const passes = summarizePasses(model);
  const occ = passes.filter(p => p.label?.startsWith('light-shaft-occlusion-'));
  const bloom = passes.filter(p => p.label?.startsWith('light-shaft-bloom-'));
  const gate = (ok, message) => check(ok, label + ' ' + message);
  const matching = regex => passes.filter(p => regex.test(p.label ?? ''));

  assertCleanLightShaftInspection(lightShafts, check, label);
  gate(!matching(/^light-shaft-.*-taa$/).length, 'unexpected private light-shaft-*-taa pass');
  gate(!matching(/light-shaft-occlusion-apply/).length, 'unexpected light-shaft-occlusion-apply pass');
  const hasFsScatter = model.works.some(w =>
    (w.pipeline?.shaders ?? []).some(sh => sh.entryPoint === 'fs_scatter' || (sh.source ?? '').includes('fs_scatter')),
  );
  gate(!hasFsScatter, 'unexpected fs_scatter shader entry point or source residue');

  const gbufferDraws = countDraws(passes.find(p => p.label === 'standard-gbuffer'));
  const apPass = passes.find(p =>
    p.label === 'atmosphere-opaque-composition' ||
    (p.label ?? '').includes('atmosphere-opaque-composition'),
  );
  const apDraws = countDraws(apPass);
  const expectedApDraws = apPass?.label?.includes('atmosphere-background') ? 2 : 1;
  const mainBloomPasses = matching(/^bloom-(prefilter|downsample|horizontal-|vertical-)/);

  gate(!matching(/^standard-deferred-forward-opaque$/).length,
    'unexpected standard-deferred-forward-opaque pass (D1 diffuseTransmission must be removed)');
  gate(!matching(/^standard-scene-data$/).length,
    'unexpected standard-scene-data pass (D1 secondary scene-data redraw must be eliminated)');
  gate(!matching(/^ssao-/).length, 'unexpected SSAO pass (D4 ambientOcclusion must be disabled)');
  gate(!matching(/^(ssr-|hzb-reduce-)/).length, 'unexpected SSR/HZB pass (D3 SSR must be removed)');
  gate(apPass && apDraws === expectedApDraws,
    `expected ${expectedApDraws}-draw Fast AP in ${apPass?.label ?? 'atmosphere-opaque-composition'}, got ${apDraws}`);
  gate(apPass?.colorTargets.length === 1,
    'expected single color target on atmosphere-opaque-composition (separate scatter MRT removed)');

  verifySceneSpecificContracts({
    scene, occ, mainBloomPasses, lightShafts, gbufferDraws, matching, withOptionalNeighbors, gate,
  });

  const pre = matching(/^(volume-composite|.*transparent|oit-composite)/);
  const dof = matching(/^(depth-of-field|dof-)/);
  const aa = matching(/^(taa|temporal-upscaler)(-|$)/);
  const post = matching(/^(auto-exposure|standard-grade|standard-tonemap)/);
  const shaftInputs = bloom.filter(p => !p.label.endsWith('-apply'));
  const apply = bloom.find(p => p.label === 'light-shaft-bloom-apply');
  const resolve = aa.find(p => p.label === 'taa-resolve');
  gate(shaftInputs.length === 4 && bloom.length === 5, 'expected 5 light-shaft-bloom passes (downsample + 3 blurs + apply)');
  gate(resolve && before(bloom, aa), 'light-shaft-bloom-* chain must execute before temporal anti-aliasing');
  gate(post.length && before(bloom, post), 'light-shaft-bloom-* must execute before auto-exposure / tonemap');
  if (withOptionalNeighbors) {
    gate(before(matching(/volume-composite/), bloom), 'bloom after volume');
    gate(before(bloom, dof), 'bloom before depth of field');
  }
  if (pre.length) gate(before(pre, bloom), 'bloom after volume and transparency');
  if (dof.length) gate(before(bloom, dof), 'bloom before depth of field');

  const { target, start } = verifyBloomTargetAndBindings({
    model, bloom, shaftInputs, apply, resolve, lightShafts, gate,
  });
  const { copies, copyPasses } = findFullResSceneCopies({
    model, passes, target, start, previous: pre.at(-1) ?? apPass, apply,
  });
  gate(!copies.length && !copyPasses.length, 'full-resolution scene color copy found');

  const gpu = summarizeGpuTimings(timings);
  gate(gpu?.some(p => p.name.startsWith('light-shaft-') && Number.isFinite(p.ms)),
    'missing GPU timings for shaft passes');
  return {
    passCount: passes.length,
    gbufferDraws,
    apDraws,
    occlusionPassCount: occ.length,
    bloomPassCount: bloom.length,
    mainBloomPassCount: mainBloomPasses.length,
    names: passes.map(p => p.label ?? ''),
    lightShafts,
    gpu: gpu ?? timings,
    copies,
    copyPasses,
    order: { pre: pre.map(p => p.label), depthOfField: dof.map(p => p.label), aa: aa.map(p => p.label) },
    targets: [...occ, ...bloom].map(({ label: passLabel, colorTargets }) => ({ label: passLabel, colorTargets })),
  };
}

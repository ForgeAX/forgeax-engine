import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolvePostColorDomainContract } from '../render-pipeline';
import { createStandardOutputPlan } from './helpers/standard-output-graph';

const clusteredSource = readFileSync(
  new URL('../pipeline/standard-deferred-lane.ts', import.meta.url),
  'utf8',
);
const standardBuildContextSource = readFileSync(
  new URL('../pipeline/standard-build-context.ts', import.meta.url),
  'utf8',
);
const clusterGraphSource = readFileSync(
  new URL('../pipeline/standard-lighting/graph.ts', import.meta.url),
  'utf8',
);
const forwardSource = readFileSync(
  new URL('../pipeline/standard-forward-lane.ts', import.meta.url),
  'utf8',
);
const recordSource = readFileSync(new URL('../record/frame.ts', import.meta.url), 'utf8');
const frameLightingSource = readFileSync(
  new URL('../record/frame-lighting.ts', import.meta.url),
  'utf8',
);

describe('Standard clustered post color-domain order', () => {
  it('retains the LUT stage before the single output encoder', () => {
    const plan = createStandardOutputPlan({
      temporal: true,
      meter: true,
      bloom: true,
      exposure: true,
      whiteBalance: true,
      lut: true,
      fxaa: true,
    });
    expect(plan.logicalStages).toEqual([
      'temporal',
      'meter',
      'bloom',
      'exposure-white-balance',
      'tone',
      'lut',
      'fxaa',
      'output-encoding',
    ]);
  });

  it('keeps transparent and bloom work in linear HDR before tone output', () => {
    const stages = resolvePostColorDomainContract('linear-hdr');
    expect(stages).toContainEqual(['transparent-blend', 'linear-hdr', 'linear-hdr']);
    expect(stages).toContainEqual(['bloom', 'linear-hdr', 'linear-hdr']);
    expect(stages).toContainEqual(['output-transform', 'linear-hdr', 'display-encoded']);
    expect(stages).toContainEqual(['fxaa', 'display-encoded', 'display-encoded']);
    expect(stages).toContainEqual(['post-effect', 'display-encoded', 'display-encoded']);
    expect(stages).toContainEqual(['present', 'display-encoded', 'display-encoded']);
    expect(stages.findIndex(([name]) => name === 'output-transform')).toBeGreaterThan(
      stages.findIndex(([name]) => name === 'bloom'),
    );
  });

  it('keeps the real Standard producer and record owner as one provenance chain', () => {
    expect(clusterGraphSource).toContain("graph.addComputePass('cluster-membership-producer'");
    expect(clusterGraphSource).toContain("buffers.lightIndexList, usage: 'storage-write'");
    expect(clusterGraphSource).toContain('pass.dispatchWorkgroups(');
  });

  it('routes both Standard lanes through the one shared post-chain owner', () => {
    // Ordered Deferred and graph Deferred funnel into the same post-chain owner.
    expect(clusteredSource.match(/addStandardPost\(/g)).toHaveLength(2);
    expect(forwardSource.match(/addStandardPost\(/g)).toHaveLength(1);
    expect(clusteredSource).not.toContain("target(graph, 'ldr-color'");
    expect(forwardSource).not.toContain("target(graph, 'ldr-color'");
  });

  it('retains clustered Spot shadow receiver and atlas dependencies', () => {
    const result = resolvePostColorDomainContract('linear-hdr');
    expect(result).toContainEqual(['bloom', 'linear-hdr', 'linear-hdr']);
    expect(clusteredSource).toContain('spotShadow: shadows.spot');
    expect(clusteredSource).toMatch(/addStandardVolumetricFog\([\s\S]*?sources\.shadows,/);
    expect(standardBuildContextSource).toContain('spotShadow: shadows.spot?.view');
    expect(clusterGraphSource).toContain("'hdrp-light-index-list'");
  });

  it('routes clustered direct-light recording through the Spot modifier uploader', () => {
    expect(frameLightingSource).toMatch(
      /writeLightModifierTextures\(\s*internals,\s*pipelineState,\s*work,\s*frameState,?\s*\)/,
    );
    expect(recordSource).toContain(
      'pending.work.execute(encoder, recordContext(internals).framePassNames)',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { createMaterialLayoutCache } from '../assembly/material/layout-cache';
import {
  MaterialPipelineRequestCache,
  materialPipelineRequestFacts,
} from '../assembly/material/pipeline-request-cache';
import { createMaterialPipelineLookup } from '../assembly/material-pipeline-requests';
import { materialPipelineAttachments } from '../assembly/material-shader-policy';
import type { RendererPipelineCacheState } from '../assembly/recovery/renderer-recover';

describe('material pipeline requests', () => {
  it('keeps an outer device request intact when an attachment getter issues a second one', () => {
    type Inputs = Parameters<typeof createMaterialPipelineLookup>;
    type Owner = Inputs[0];
    type Request = Parameters<ReturnType<typeof createMaterialPipelineLookup>>[0];
    const owner = {} as ReturnType<Owner['currentPipelineCacheState']>;
    const device = { caps: { backendKind: 'webgpu' } } as ReturnType<Owner['currentBuildDevice']>;
    const artifact = { ok: true, value: {} };
    const registry = {
      isSourceBackedMaterialArtifact: () => false,
      findMaterialArtifact: () => artifact,
      materialShaderManifestEntry: () => undefined,
    } as unknown as ReturnType<Owner['getShader']>;
    const assets = { getMaterialArtifact: () => undefined } as unknown as Owner['assets'];
    const requests: Owner['pipelineRequests'] = new WeakMap();
    const scratch: NonNullable<Inputs[4]> = { idle: [] };
    const counts = new Map<string, number>();
    const prepared: Owner['preparedPipelineOwners'] = new WeakMap();
    const builds: string[] = [];
    const build: Inputs[1] = (shader) => {
      builds.push(shader);
      return {} as NonNullable<ReturnType<Inputs[1]>>;
    };
    const request = createMaterialPipelineLookup(
      {
        getShader: () => registry,
        assets,
        internals: { device } as Owner['internals'],
        currentPipelineCacheState: () => owner,
        pipelineRequests: requests,
        currentMaterialShaderUvSetCounts: () => counts,
        currentPipelineState: () => null,
        currentBuildDevice: () => device,
        preparedPipelineOwners: prepared,
      },
      build,
      () => undefined,
      () => false,
      scratch,
    );
    const inner: Request = ['inner', false];
    const outer: Request = ['outer', true];
    const attachments: GPUTextureFormat[] = ['rgba16float'];
    let nested = false;
    Object.defineProperty(attachments, 0, {
      get() {
        if (!nested) {
          nested = true;
          request(inner);
        }
        return 'rgba16float';
      },
    });
    outer[17] = attachments;
    const result = request(outer);
    outer[17] = ['rgba16float'];
    expect(request(outer)).toBe(result);
    expect(request(inner)).not.toBe(result);
    expect(builds).toEqual(['inner', 'outer']);
    const idle = scratch.idle;
    Object.defineProperty(attachments, 1, {
      get() {
        throw new Error('attachment read');
      },
    });
    outer[17] = attachments;
    expect(() => request(outer)).toThrow('attachment read');
    expect(scratch.idle).toBe(idle);
    expect(scratch.idle?.every((field) => field === undefined)).toBe(true);
    outer[17] = ['rgba16float'];
    expect(request(outer)).toBe(result);
  });
  it('compares complete facts when request types and lengths differ', () => {
    const cache = new MaterialPipelineRequestCache<object>();
    const a = {},
      b = {};
    cache.set(['shader', 1, undefined], a);
    cache.set(['shader', null, undefined], b);
    expect(cache.get(['shader', 1, undefined])).toBe(a);
    expect(cache.get(['shader', null, undefined])).toBe(b);
    expect(cache.get(['shader', 1.5, undefined])).toBeUndefined();
    expect(cache.get(['shader', true, undefined])).toBeUndefined();
    expect(cache.get(['shader', 1, null])).toBeUndefined();
    expect(cache.get(['shader', 1, undefined, 'extra'])).toBeUndefined();
  });
  it('updates exact leaves at capacity and preserves signed zero, NaN and trailing fields', () => {
    const requests = new MaterialPipelineRequestCache<number>(5);
    const rows = [[0], [-0], [NaN], [undefined], []];
    for (const [index, row] of rows.entries()) requests.set(row, index);
    requests.set([-0], 17);
    expect(rows.map((row) => requests.get(row))).toEqual([0, 17, 2, 3, 4]);
    requests.set([undefined, undefined], 5);
    expect(rows.map((row) => requests.get(row))).toEqual(Array(5).fill(undefined));
    expect(requests.get([undefined, undefined])).toBe(5);
  });
  it('reuses scoped request rows without retaining a prior pass or overwriting an issued key', () => {
    const cache = new MaterialPipelineRequestCache<number>(Infinity, 2);
    const first = {};
    const second = {};
    const facts = [first, second];
    const issued = cache.captureFacts(facts);
    facts[1] = first;
    const nested = cache.captureFacts(facts);
    const overflow = cache.captureFacts([first, null]);
    cache.set(nested, 1);
    cache.set(issued, 2);
    cache.set(overflow, 3);
    expect(cache.get([first, first])).toBe(1);
    expect(cache.get([first, second])).toBe(2);
    expect(cache.get([first, null])).toBe(3);

    cache.clear();
    expect(issued).toEqual([undefined, undefined]);
    expect(nested).toEqual([undefined, undefined]);
    expect(cache.get([first, second])).toBeUndefined();
    expect(cache.get([first, null])).toBeUndefined();
    const next = cache.captureFacts([second, NaN, -0, undefined]);
    expect(next).toBe(issued);
    cache.set(next, 4);
    expect(cache.get([second, NaN, 0, undefined])).toBeUndefined();
    expect(cache.get([second, NaN, -0, undefined])).toBe(4);
  });
  it('reissues small branch storage across passes and releases wide branch keys', () => {
    const cache = new MaterialPipelineRequestCache<object>(Infinity, 8);
    let branch: object | undefined;
    let cells: unknown[] | undefined;
    for (let pass = 0; pass < 60; pass++) {
      const owner = {};
      const answer = {};
      const extra = {};
      cache.set(cache.captureFacts([owner, NaN]), answer);
      cache.set(cache.captureFacts([extra, NaN]), {});
      branch ??= Reflect.get(cache, 'root');
      expect(Reflect.get(cache, 'root')).toBe(branch);
      cells ??= Reflect.get(branch as object, 'inline');
      expect(Reflect.get(branch as object, 'inline')).toBe(cells);
      expect(cache.get([owner, NaN])).toBe(answer);
      expect(cache.get([{}, NaN])).toBeUndefined();
      if (pass % 2 === 0) {
        for (let n = 0; n < 10; n++) cache.set([n, NaN], answer);
        expect(cache.get([9, NaN])).toBe(answer);
        expect(cache.get([owner, NaN])).toBe(answer);
        expect(Reflect.get(branch as object, 'wide')).toBeInstanceOf(Map);
      }
      cache.clear();
      expect(Reflect.get(branch as object, 'wide')).toBeUndefined();
      expect(cells?.every((value) => value === undefined)).toBe(true);
      expect(cache.get([owner, NaN])).toBeUndefined();
    }
  });
  it('retains high-variant rotation and bounds one-off requests', () => {
    const cache = new MaterialPipelineRequestCache<number>(64);
    const owner = {};
    for (let index = 0; index < 32; index++) cache.set([owner, index, 'forward'], index);
    for (let round = 0; round < 4; round++)
      for (let index = 0; index < 32; index++)
        expect(cache.get([owner, index, 'forward'])).toBe(index);
    expect(cache.hits).toBe(128);
    expect(cache.get([{}, 0, 'forward'])).toBeUndefined();
    for (let index = 32; index <= 64; index++) cache.set([owner, index, 'forward'], index);
    expect(cache.get([owner, 0, 'forward'])).toBeUndefined();
    expect(cache.get([owner, 64, 'forward'])).toBe(64);
  });
  it('retains prepared layouts by artifact and generation before parsing their source', () => {
    let sourceReads = 0;
    const artifact = {
      program: { identity: 'admitted-source-identity' },
      get source() {
        sourceReads++;
        return '';
      },
    };
    let state = {
      preparedMaterialPipelineLayoutCache: new Map(),
      perShaderMaterialLayoutCache: new Map(),
    } as unknown as RendererPipelineCacheState;
    let builds = 0;
    const pipelineState = { viewBindGroupLayout: {}, materialBindGroupLayout: {} };
    const device = {
      createPipelineLayout: () => {
        builds++;
        return { ok: true, value: {} };
      },
    };
    const cache = createMaterialLayoutCache({
      currentPipelineCacheState: () => state,
      currentPipelineState: () => pipelineState,
      currentBuildDevice: () => device,
      getShader: () => ({ findMaterialArtifact: () => ({ ok: true, value: artifact }) }),
      viewAndSceneDepthLayoutEntries: () => [],
      reportError: () => {},
    } as unknown as Parameters<typeof createMaterialLayoutCache>[0]);
    const first = cache.getOrBuildPreparedMaterialPipelineLayout('forgeax::default-unlit');
    expect(cache.getOrBuildPreparedMaterialPipelineLayout('forgeax::default-unlit')).toBe(first);
    expect(builds).toBe(1);
    expect(sourceReads).toBe(0); // Layouts keep admitted identity, including the first cold selection.
    state = {
      preparedMaterialPipelineLayoutCache: new Map(),
      perShaderMaterialLayoutCache: new Map(),
    } as unknown as RendererPipelineCacheState;
    expect(cache.getOrBuildPreparedMaterialPipelineLayout('forgeax::default-unlit')).not.toBe(
      first,
    );
    expect(builds).toBe(2);
    expect(sourceReads).toBe(0);
  });
  it('shares list pipeline requests across index widths and distinguishes strip restart widths', () => {
    const args = ['shader', true] as Parameters<typeof materialPipelineRequestFacts>[0];
    for (const topology of [
      'triangle-list',
      'line-list',
      'point-list',
      'triangle-strip',
      'line-strip',
    ] as const) {
      args[3] = topology;
      args[4] = 'uint16';
      const first = materialPipelineRequestFacts(args);
      args[4] = 'uint32';
      const second = materialPipelineRequestFacts(args);
      if (topology.endsWith('strip')) expect(second).not.toEqual(first);
      else expect(second).toEqual(first);
    }
  });

  it('normalizes freshly allocated constants and attachment arrays without hiding value edits', () => {
    const cache = new MaterialPipelineRequestCache<object>();
    const args = ['shader', true] as Parameters<typeof materialPipelineRequestFacts>[0];
    args[17] = ['rgba16float', 'rgba8unorm'];
    args[21] = { '64000': 7, '64001': 3 };
    const pipeline = {};
    cache.set(materialPipelineRequestFacts(args), pipeline);
    args[17] = ['rgba16float', 'rgba8unorm'];
    const constants = { '64001': 3, '64000': 7 };
    args[21] = constants;
    expect(cache.get(materialPipelineRequestFacts(args))).toBe(pipeline);
    constants['64000'] = 0;
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
    constants['64000'] = 7;
    args[17] = ['rgba16float', 'r32float'];
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
    args[17] = ['rgba16float', 'rgba8unorm'];
    args[8] = 4;
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
    args[8] = undefined;
    args[11] = null;
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
  });
  it('keeps attachment order and arbitrary constant names distinct in reused storage', () => {
    const args = ['shader', false] as Parameters<typeof materialPipelineRequestFacts>[0];
    const scratch: ReturnType<typeof materialPipelineRequestFacts> = [];
    const cache = new MaterialPipelineRequestCache<number>();
    args[17] = ['rgba8unorm', 'rgba16float'];
    args[21] = { zebra: 3, alpha: 2, '1': 7, '10': 8, '2': 9 };
    const pipeline = 5;
    cache.set(materialPipelineRequestFacts(args, scratch).slice(), pipeline);
    args[21] = { '2': 9, '10': 8, '1': 7, alpha: 2, zebra: 3 };
    expect(cache.get(materialPipelineRequestFacts(args, scratch))).toBe(pipeline);
    args[17] = ['rgba16float', 'rgba8unorm'];
    expect(cache.get(materialPipelineRequestFacts(args, scratch))).toBeUndefined();
    args[17] = [];
    cache.set(materialPipelineRequestFacts(args, scratch).slice(), 7);
    args[17] = undefined;
    expect(cache.get(materialPipelineRequestFacts(args, scratch))).toBeUndefined();
  });

  it('distinguishes default color, explicit no color and explicit no depth requests', () => {
    const cache = new MaterialPipelineRequestCache<object>();
    const args = ['shader', false] as Parameters<typeof materialPipelineRequestFacts>[0];
    const ordinary = {},
      colorless = {},
      depthless = {};
    cache.set(materialPipelineRequestFacts(args), ordinary);
    args[9] = null;
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
    cache.set(materialPipelineRequestFacts(args), colorless);
    args[9] = undefined;
    args[11] = null;
    expect(cache.get(materialPipelineRequestFacts(args))).toBeUndefined();
    cache.set(materialPipelineRequestFacts(args), depthless);
    args[11] = undefined;
    expect(cache.get(materialPipelineRequestFacts(args))).toBe(ordinary);
    args[9] = null;
    expect(cache.get(materialPipelineRequestFacts(args))).toBe(colorless);
    args[9] = undefined;
    args[11] = null;
    expect(cache.get(materialPipelineRequestFacts(args))).toBe(depthless);
    expect(
      materialPipelineAttachments('forward', 'bgra8unorm-srgb', undefined, undefined, 1),
    ).toMatchObject({ colorFormats: ['bgra8unorm-srgb'], depthFormat: 'depth32float-stencil8' });
    expect(
      materialPipelineAttachments('shadow-caster', null, [], 'depth32float-stencil8', 1),
    ).toMatchObject({ colorFormats: [], depthFormat: 'depth32float-stencil8' });
    expect(materialPipelineAttachments('forward', 'rgba16float', [], null, 1)).toMatchObject({
      colorFormats: ['rgba16float'],
      depthFormat: undefined,
    });
    expect(materialPipelineAttachments('shadow-caster', null, [], null, 1)).toMatchObject({
      colorFormats: [],
      depthFormat: undefined,
    });
  });
  it('compares generation and artifact owners at the tail of a request', () => {
    const cache = new MaterialPipelineRequestCache<object>();
    const shader = {},
      device = {},
      pipeline = {};
    cache.set(['shader', 0.25, shader, device], pipeline);
    expect(cache.get(['shader', 0.25, shader, device])).toBe(pipeline);
    expect(cache.get(['shader', 0.25, {}, device])).toBeUndefined();
    expect(cache.get(['shader', 0.25, shader, {}])).toBeUndefined();
    expect(cache.get(['shader', 0.75, shader, device])).toBeUndefined();
  });
});

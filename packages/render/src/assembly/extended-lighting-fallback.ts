import type {
  Buffer,
  Result,
  RhiDevice,
  RhiError,
  Sampler,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { LTC_TABLE_HEIGHT, LTC_TABLE_WIDTH, LTC_TABLES } from '@forgeax/engine-shader';
import { mipDimension, textureFormatBlock } from '@forgeax/engine-types';
import type { DeviceScope } from '../device/device-scope';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import {
  COOKIE_MATRIX_BYTES,
  COOKIE_MIP_LEVEL_COUNT,
  COOKIE_SLICE_CAPACITY,
  COOKIE_SLICE_MIP_CHAIN_BYTES,
  COOKIE_SLICE_SIZE,
  EXTENDED_LIGHTING_TOPOLOGY,
  type ExtendedLightingResourceCandidate,
  IES_SLICE_CAPACITY,
  IES_SLICE_HEIGHT,
  IES_SLICE_WIDTH,
} from '../prepare/extended-lighting/resources';
import { createCookieProjectionMatrixData } from '../prepare/extended-lighting/spot-modifiers';
import { runShimSyncStep } from './renderer-helpers';

type FallbackDevice = Pick<
  RhiDevice,
  'createBuffer' | 'createTexture' | 'createTextureView' | 'queue'
>;

interface ExtendedLightingFallbackResources {
  readonly iesProfileTexture: Texture;
  readonly cookieTexture: Texture;
  readonly cookieMatrixBuffer: Buffer;
  readonly iesProfileTextureView: TextureView;
  readonly cookieTextureView: TextureView;
  readonly ltcLambertTextureView: TextureView;
  readonly ltcGgxTextureView: TextureView;
}

function requireResult<T>(fn: () => Result<T, RhiError>, expected: string, hint: string): T {
  const result = runShimSyncStep(fn, 'webgpu-runtime-error', expected, hint);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Publish a resident array or LTC table and its sampled view from the same extent. */
function createLightingTexture(
  device: FallbackDevice,
  label: string,
  format: 'r16float' | 'rgba8unorm' | 'rgba16float',
  size: { width: number; height: number; depthOrArrayLayers: number },
  data: Uint8Array,
  mipLevelCount = 1,
  diagnostic = label,
): { texture: Texture; view: TextureView } {
  const table = size.depthOrArrayLayers === 1;
  const texture = requireResult(
    () =>
      device.createTexture({
        label,
        size,
        format,
        mipLevelCount,
        sampleCount: 1,
        dimension: '2d',
        usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
        viewFormats: [],
        textureBindingViewDimension: undefined,
      }),
    `createTexture (${label}) succeeded`,
    table
      ? 'check resident LTC table texture capabilities'
      : 'check extended-lighting array-layer and texture-binding limits',
  );
  const { bytesPerBlock } = textureFormatBlock(format);
  for (let level = 0; level < mipLevelCount; ++level) {
    const width = mipDimension(size.width, level);
    const height = mipDimension(size.height, level);
    const bytesPerRow = width * bytesPerBlock;
    const byteLength = bytesPerRow * height * size.depthOrArrayLayers;
    requireResult(
      () =>
        device.queue.writeTexture(
          { texture, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
          data.byteLength === byteLength ? data : data.subarray(0, byteLength),
          { offset: 0, bytesPerRow, rowsPerImage: height },
          { width, height, depthOrArrayLayers: size.depthOrArrayLayers },
        ),
      `queue.writeTexture (${diagnostic}) succeeded`,
      table
        ? 'verify resident LTC table row alignment'
        : 'verify extended-lighting modifier row alignment',
    );
  }
  const view = requireResult(
    () =>
      device.createTextureView(
        texture,
        table
          ? { label: `${label}-view`, dimension: '2d' }
          : {
              label: `${label}-view`,
              dimension: '2d-array',
              arrayLayerCount: size.depthOrArrayLayers,
            },
      ),
    `createTextureView (${diagnostic}) succeeded`,
    table
      ? 'verify resident LTC view matches shader binding'
      : 'verify 2d-array view matches modifier BGL',
  );
  return { texture, view };
}

/** Allocate the always-valid fallback resources for the extended-lighting BGL. */
export function createExtendedLightingFallbackResources(
  device: FallbackDevice,
  enabled: boolean,
): ExtendedLightingFallbackResources | undefined {
  if (!enabled) return undefined;
  const iesSize = {
    width: IES_SLICE_WIDTH,
    height: IES_SLICE_HEIGHT,
    depthOrArrayLayers: IES_SLICE_CAPACITY,
  };
  const cookieSize = {
    width: COOKIE_SLICE_SIZE,
    height: COOKIE_SLICE_SIZE,
    depthOrArrayLayers: COOKIE_SLICE_CAPACITY,
  };
  const iesBytes = IES_SLICE_WIDTH * IES_SLICE_HEIGHT * IES_SLICE_CAPACITY * 2;
  const scratch = new Uint8Array(
    Math.max(iesBytes, COOKIE_SLICE_SIZE ** 2 * COOKIE_SLICE_CAPACITY * 4),
  );
  // IEEE binary16 1.0 (little endian). writeTexture snapshots each upload before this scratch is reused.
  for (let offset = 1; offset < iesBytes; offset += 2) scratch[offset] = 0x3c;
  const ies = createLightingTexture(
    device,
    'fallback-ies-profile-array',
    'r16float',
    iesSize,
    scratch,
    1,
    'fallback IES array',
  );
  scratch.fill(255);
  const cookie = createLightingTexture(
    device,
    'fallback-cookie-array',
    'rgba8unorm',
    cookieSize,
    scratch,
    COOKIE_MIP_LEVEL_COUNT,
    'fallback Cookie array',
  );
  const createLtc = (label: string, table: Uint16Array) =>
    createLightingTexture(
      device,
      label,
      'rgba16float',
      { width: LTC_TABLE_WIDTH, height: LTC_TABLE_HEIGHT, depthOrArrayLayers: 1 },
      new Uint8Array(table.buffer, table.byteOffset, table.byteLength),
    ).view;
  const cookieMatrixBuffer = requireResult(
    () =>
      device.createBuffer({
        label: 'fallback-cookie-matrices',
        size: COOKIE_MATRIX_BYTES,
        usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_UNIFORM,
        mappedAtCreation: false,
      }),
    'createBuffer (fallback Cookie matrices) succeeded',
    'check uniform-buffer size and usage support',
  );
  requireResult(
    () =>
      device.queue.writeBuffer(
        cookieMatrixBuffer,
        0,
        createCookieProjectionMatrixData(COOKIE_SLICE_CAPACITY),
      ),
    'queue.writeBuffer (fallback Cookie matrices) succeeded',
    'verify Cookie matrix payload alignment',
  );
  return {
    iesProfileTexture: ies.texture,
    cookieTexture: cookie.texture,
    cookieMatrixBuffer,
    iesProfileTextureView: ies.view,
    cookieTextureView: cookie.view,
    ltcLambertTextureView: createLtc('extended-lighting-ltc-lambert', LTC_TABLES.lambert),
    ltcGgxTextureView: createLtc('extended-lighting-ltc-ggx', LTC_TABLES.ggx),
  };
}

/** Pipeline fields that carry the resident extended-lighting fallback set. */
interface ExtendedLightingPipelineResources extends Partial<ExtendedLightingFallbackResources> {
  readonly extendedLightingAvailable?: boolean;
  readonly defaultSampler: Sampler;
}

/** The accepted-resource candidate for a pipeline whose fallback set is complete. */
export function extendedLightingFallbackCandidate(
  state: ExtendedLightingPipelineResources,
  scope: DeviceScope,
): ExtendedLightingResourceCandidate | undefined {
  if (
    state.extendedLightingAvailable !== true ||
    state.iesProfileTexture === undefined ||
    state.cookieTexture === undefined ||
    state.cookieMatrixBuffer === undefined ||
    state.iesProfileTextureView === undefined ||
    state.cookieTextureView === undefined ||
    state.ltcLambertTextureView === undefined ||
    state.ltcGgxTextureView === undefined
  ) {
    return undefined;
  }
  return {
    topology: EXTENDED_LIGHTING_TOPOLOGY,
    generation: scope.generation,
    scope,
    iesSliceCount: 0,
    cookieSliceCount: 0,
    cookieMatrices: 0,
    sampler: state.defaultSampler,
    iesTexture: state.iesProfileTexture,
    cookieTexture: state.cookieTexture,
    cookieMatrixBuffer: state.cookieMatrixBuffer,
    descriptorBytes:
      IES_SLICE_WIDTH * IES_SLICE_HEIGHT * 2 * IES_SLICE_CAPACITY +
      COOKIE_SLICE_MIP_CHAIN_BYTES * COOKIE_SLICE_CAPACITY +
      COOKIE_MATRIX_BYTES,
    uploadCount: 5,
  };
}

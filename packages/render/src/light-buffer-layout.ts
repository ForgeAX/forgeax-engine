// @forgeax/engine-render - host-side DirectLightSlot ABI and buffer helpers.
//
// Point, Spot, Rect and additional unshadowed Directional snapshots share
// one reflected seven-row Cluster slot.
// The same packer is used by the Cluster producer and every Cluster consumer.
// No-storage devices carry a bounded unshadowed point subset in the View UBO.

export const CLUSTER_LIGHT_VIEW_SLOT = 30;
export const CLUSTER_GRID_VIEW_SLOT = 31;
export const CLUSTER_INDICES_VIEW_SLOT = 32;
export const CLUSTER_PARAMS_VIEW_SLOT = 33;

import { err, ok, type Result, RhiError } from '@forgeax/engine-rhi';
import type { ShaderReflection, ShaderReflectionBoundGlobal } from '@forgeax/engine-types';
import { LIGHTING_CHANNELS_DEFAULT } from './components/lighting-channels';
import { projectDeferredLightingMask } from './pipeline/standard-lighting/deferred-channels';
import type {
  DirectionalLightSnapshot,
  PointLightSnapshot,
  RectAreaDirectLightSnapshot,
  SpotLightSnapshot,
} from './render-system-extract';
// Owns the byte-frozen std430 layout (D-S2). Point, Spot, and Rect all use the
// same seven-row DirectLightSlot; the kind and resource identities are carried
// by the metadata row. Point uses the angular lanes as neutral values. Spot
// uses row 3's x/y/z lanes for volume shadow receiver controls and w for the
// extended-lighting roll angle. Rect uses row 2/3 for its two tangent axes.
//
// AC anchor: requirements AC-04 (c) + C-7 (16 B alignment); plan-strategy
// section 2 D-S2 (byte-frozen layout); research Finding 2 (Bevy
// invRangeSquared naming) + Finding 9 (Bevy storage buffer pattern).
//
// Cap gate: maxStorageBuffersPerShaderStage >= 4 (Cluster occupies four
// storage entries: meshSSBO + light_data + cluster_grid + light_index_list;
// default WebGPU minimum is 8, requirements assumption A-7 + plan R-4). The closed
// `RhiErrorCode` union has no `'rhi-not-supported'` member; the
// plan-strategy phrasing collapses onto the spec-aligned `'limit-exceeded'`
// arm which already documents "input value exceeded device.limits.<name>"
// (RhiError JSDoc on packages/rhi/src/errors.ts). Reusing `'limit-exceeded'`
// keeps `RhiErrorCode` count at 18 (AGENTS.md error model evolution
// contract: minor add-only; w20a explicitly forbids count drift).

/**
 * Minimum storage-buffer count needed by the M3 record stage.
 *
 *   1. Mesh SSBO (current/previous entity_world + temporal; per-renderable dynamic
 *      offset, 256 B stride).
 *   2. Cluster light_data SSBO.
 *   3. Cluster membership grid SSBO.
 *   4. Cluster light-index-list SSBO.
 *
 * Cluster needs four storage-backed resources in the Standard bind group.
 * This is the complete local-light transport.
 */
export const STORAGE_BUFFER_MIN_REQUIRED = 4;

/**
 * Cap gate at createRenderer time: check whether the device has enough
 * storage-buffer slots for the PBR pipeline (M3 requires
 * `STORAGE_BUFFER_MIN_REQUIRED = 4`). Returns a three-way signal:
 *
 *  - `Result.ok(true)`  — storage buffer capable (cap >= 4);
 *  - `Result.ok(false)` — no storage buffer capability at all (cap === 0);
 *    consumer walks the uniform-fallback path;
 *  - `Result.err(RhiError)` — cap in (0, 4); not enough storage slots to run
 *    but also not a clean zero-cap uniform-fallback case (e.g. downlevel
 *    adapter with 1-3 slots). The error carries `'limit-exceeded'` with
 *    `LimitExceededDetail` shape.
 *
 * Uniform-fallback path decision (plan D-5): `cap === 0` is the wgpu
 * WebGL2 backend signal (`downlevel_webgl2_defaults().limits.
 * maxStorageBuffersPerShaderStage = 0`). It remains a mesh/instance fallback;
 * other local-light frames require a Cluster storage transport; up to four
 * unshadowed point lights use the View-uniform raster lane.
 */
/** Closed direct-light kind carried by the unified seven-row slot. */
export const DirectLightSlotKind = {
  POINT: 0,
  SPOT: 1,
  RECT_AREA: 2,
  DIRECTIONAL: 3,
} as const;
export type DirectLightSlotKind = 'point' | 'spot' | 'rect-area' | 'directional';

/** Metadata identity used for absent shadow, IES, and Cookie resources. */
export const DIRECT_LIGHT_SLOT_METADATA_SENTINEL = 0xffffffff;
/**
 * SpotLight projector marker carried in the shared shadow identity word. The
 * lower 30 bits retain the selected shadow tile; projector-only spots use tile
 * zero because their matrix is deliberately published in View lane zero.
 */
export const DIRECT_LIGHT_SLOT_PROJECTOR_FLAG = 0x40000000;
export const DIRECT_LIGHT_SLOT_TILE_MASK = DIRECT_LIGHT_SLOT_PROJECTOR_FLAG - 1;
/**
 * The kind word keeps the closed kind in its low byte; Spot packs its live PCF
 * kernel width above it so the receiver filter follows the component per frame.
 */
export const DIRECT_LIGHT_SLOT_KIND_MASK = 0xff;
export const DIRECT_LIGHT_SLOT_PCF_SHIFT = 8;
const PUNCTUAL_PCF_KERNEL_MAX = 5;

function punctualPcfKernel(value: number | undefined): number {
  return Math.min(PUNCTUAL_PCF_KERNEL_MAX, Math.max(1, Math.round(value ?? 3)));
}
export interface ReflectedDirectLightSlotLayout {
  readonly capacity: number;
  readonly byteSize: number;
  readonly rowByteOffsets: readonly number[];
  readonly positionOffset: number;
  readonly rangeOffset: number;
  readonly colorOffset: number;
  readonly firstAngleOffset: number;
  readonly primaryAxisOffset: number;
  readonly secondAngleOffset: number;
  readonly auxiliaryAxisOffset: number;
  readonly metadataByteOffset: number;
  readonly kindByteOffset: number;
  readonly shadowByteOffset: number;
  readonly iesProfileByteOffset: number;
  readonly cookieByteOffset: number;
  readonly rollDegByteOffset: number;
  /** Point/Spot extended source: tube half axis xyz + sphere radius (world metres). */
  readonly sourceOffset: number;
  readonly floatCount: number;
  readonly vec4Count: number;
  readonly lightingChannelsByteOffset: number;
}

export interface StandardClusterReflectedAbi {
  readonly directLightSlot: ReflectedDirectLightSlotLayout;
  readonly clusterUniformBytes: number;
  readonly clusterUniformOffsets: Readonly<
    Record<'grid' | 'near_far_log' | 'ao' | 'direct_ao' | 'texture' | 'cluster_layout', number>
  >;
}

type ClusterReflectionGlobal = ShaderReflectionBoundGlobal;
type ClusterReflectionMember = NonNullable<ClusterReflectionGlobal['members']>[number];
type ClusterLightDataGlobal = ClusterReflectionGlobal & {
  readonly resourceKind: 'storage-buffer';
  readonly addressSpace: 'storage';
  readonly elementStride: number;
  readonly arrayLength: number;
  readonly members: readonly ClusterReflectionMember[];
};
type ClusterUniformGlobal = ClusterReflectionGlobal & {
  readonly resourceKind: 'buffer';
  readonly addressSpace: 'uniform';
  readonly span: number;
  readonly members: readonly ClusterReflectionMember[];
};

function isClusterLightDataGlobal(
  global: ClusterReflectionGlobal | undefined,
): global is ClusterLightDataGlobal {
  return (
    global?.resourceKind === 'storage-buffer' &&
    global.addressSpace === 'storage' &&
    global.elementStride !== undefined &&
    global.arrayLength !== undefined &&
    Number.isSafeInteger(global.arrayLength) &&
    global.arrayLength > 0 &&
    global.members !== undefined
  );
}

function isClusterUniformGlobal(
  global: ClusterReflectionGlobal | undefined,
): global is ClusterUniformGlobal {
  return (
    global?.resourceKind === 'buffer' &&
    global.addressSpace === 'uniform' &&
    global.span !== undefined &&
    global.members !== undefined
  );
}

function requiredClusterGlobals(
  reflection: ShaderReflection,
):
  | { readonly lightData: ClusterLightDataGlobal; readonly uniform: ClusterUniformGlobal }
  | undefined {
  const globals = reflection.boundGlobals;
  if (globals === undefined) return undefined;
  const lightData = globals.find(
    (global) => global.group === 0 && global.binding === CLUSTER_LIGHT_VIEW_SLOT,
  );
  const uniform = globals.find(
    (global) => global.group === 0 && global.binding === CLUSTER_PARAMS_VIEW_SLOT,
  );
  if (!isClusterLightDataGlobal(lightData) || !isClusterUniformGlobal(uniform)) return undefined;
  return { lightData, uniform };
}

function readReflectedVec4Rows(
  members: readonly ClusterReflectionMember[],
  names: readonly string[],
  byteSpan: number,
  expectedType: (index: number) => 'vec4<f32>' | 'vec4<u32>',
): readonly number[] | undefined {
  if (byteSpan !== names.length * 16) return undefined;
  const byName = new Map(members.map((member) => [member.name, member]));
  const offsets: number[] = [];
  for (let index = 0; index < names.length; index++) {
    const member = byName.get(names[index] as string);
    if (
      member === undefined ||
      member.size !== 16 ||
      member.alignment !== 16 ||
      member.offset !== index * 16 ||
      member.type !== expectedType(index)
    )
      return undefined;
    offsets.push(member.offset);
  }
  return offsets;
}

const DIRECT_LIGHT_SLOT_FIELDS = [
  'position',
  'colorTimesIntensity',
  'direction',
  'auxiliary',
  'metadata',
  'channels',
  'source',
] as const;
const CLUSTER_UNIFORM_FIELDS = [
  'grid',
  'near_far_log',
  'ao',
  'direct_ao',
  'texture',
  'cluster_layout',
] as const;

/** Resolve the host Cluster layout from the compiler reflection published with Standard PBR. */
export function deriveStandardClusterReflectedAbi(
  reflections: readonly (ShaderReflection | undefined)[],
): StandardClusterReflectedAbi | undefined {
  if (reflections.length === 0) return undefined;
  let resolved: StandardClusterReflectedAbi | undefined;
  for (const reflection of reflections) {
    const candidate = deriveStandardClusterAbiFromReflection(reflection);
    if (candidate === undefined) return undefined;
    if (resolved !== undefined && JSON.stringify(candidate) !== JSON.stringify(resolved))
      return undefined;
    resolved = candidate;
  }
  return resolved;
}

function deriveStandardClusterAbiFromReflection(
  reflection: ShaderReflection | undefined,
): StandardClusterReflectedAbi | undefined {
  if (reflection?.schemaVersion !== 'shader-reflection/3') return undefined;
  const globals = requiredClusterGlobals(reflection);
  if (globals === undefined) return undefined;
  const { lightData, uniform } = globals;
  const slotOffsets = readReflectedVec4Rows(
    lightData.members,
    DIRECT_LIGHT_SLOT_FIELDS,
    lightData.elementStride,
    (i) => (i === 4 || i === 5 ? 'vec4<u32>' : 'vec4<f32>'),
  );
  const uniformOffsets = readReflectedVec4Rows(
    uniform.members,
    CLUSTER_UNIFORM_FIELDS,
    uniform.span,
    (i) => (i === 1 || i === 3 ? 'vec4<f32>' : 'vec4<u32>'),
  );
  if (slotOffsets === undefined || uniformOffsets === undefined) return undefined;
  const [position, color, direction, auxiliary, metadata, channels, source] = slotOffsets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const [grid, near_far_log, ao, direct_ao, texture, cluster_layout] = uniformOffsets as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return {
    directLightSlot: {
      capacity: lightData.arrayLength,
      byteSize: lightData.elementStride,
      rowByteOffsets: slotOffsets,
      positionOffset: position,
      rangeOffset: position + 12,
      colorOffset: color,
      firstAngleOffset: color + 12,
      primaryAxisOffset: direction,
      secondAngleOffset: direction + 12,
      auxiliaryAxisOffset: auxiliary,
      metadataByteOffset: metadata,
      kindByteOffset: metadata,
      shadowByteOffset: metadata + 4,
      iesProfileByteOffset: metadata + 8,
      cookieByteOffset: metadata + 12,
      rollDegByteOffset: auxiliary + 12,
      sourceOffset: source,
      floatCount: lightData.elementStride / Float32Array.BYTES_PER_ELEMENT,
      vec4Count: lightData.elementStride / 16,
      lightingChannelsByteOffset: channels,
    },
    clusterUniformBytes: uniform.span,
    clusterUniformOffsets: { grid, near_far_log, ao, direct_ao, texture, cluster_layout },
  };
}

export type DirectLightSnapshot =
  | PointLightSnapshot
  | SpotLightSnapshot
  | RectAreaDirectLightSnapshot
  | DirectionalLightSnapshot;

function directLightMetadata(value: number | undefined): number {
  return value === undefined ? DIRECT_LIGHT_SLOT_METADATA_SENTINEL : value >>> 0;
}

/** Keep the historic all-zero lane for inverse-square, including uncooked input. */
export function packSpotDecay(decay: number | undefined): number {
  const exponent = Math.fround(decay ?? 2);
  if (exponent === 2) return 0;
  // Explicit zero carries the negative-zero bit so it differs from the default lane.
  return exponent === 0 ? -0 : exponent;
}

const DEFAULT_AXIS_X = [1, 0, 0] as const;
const DEFAULT_AXIS_Y = [0, 1, 0] as const;

function writeSlotVec3(out: Float32Array, byteOffset: number, value: ArrayLike<number>): void {
  const index = byteOffset / 4;
  out[index] = value[0] ?? 0;
  out[index + 1] = value[1] ?? 0;
  out[index + 2] = value[2] ?? 0;
}

/** Row 6: tube half axis (sourceLength / 2 along the light axis) and sphere radius. */
function writeLightSource(
  out: Float32Array,
  layout: ReflectedDirectLightSlotLayout,
  snapshot: PointLightSnapshot | SpotLightSnapshot,
): void {
  const index = layout.sourceOffset / 4;
  const halfLength = (snapshot.sourceLength ?? 0) / 2;
  const axis = snapshot.kind === 'spot' ? snapshot.direction : snapshot.sourceAxis;
  if (halfLength > 0 && axis !== undefined) {
    out[index] = (axis[0] ?? 0) * halfLength;
    out[index + 1] = (axis[1] ?? 0) * halfLength;
    out[index + 2] = (axis[2] ?? 0) * halfLength;
  }
  out[index + 3] = snapshot.sourceRadius ?? 0;
}

/** One transport-owned staging record for the reflected seven-row direct light ABI. */
export class DirectLightSlotWriter {
  readonly floats: Float32Array;
  private readonly words: Uint32Array;

  constructor(private readonly layout: ReflectedDirectLightSlotLayout) {
    this.floats = new Float32Array(layout.floatCount);
    this.words = new Uint32Array(this.floats.buffer);
  }

  write(
    snapshot: DirectLightSnapshot,
    projectorSelected?: boolean,
    channelMapping = 0,
    projectedChannel = 0,
  ): void {
    const layout = this.layout;
    const out = this.floats;
    const metadata = this.words;
    // Kinds share physical rows. Clear unused lanes and reflected padding on every replacement.
    metadata.fill(0);
    const rawChannels = snapshot.lightingChannels ?? LIGHTING_CHANNELS_DEFAULT;
    metadata[layout.lightingChannelsByteOffset / 4] = rawChannels;
    if (channelMapping !== 0)
      metadata[layout.lightingChannelsByteOffset / 4 + 2] = projectDeferredLightingMask(
        rawChannels,
        channelMapping,
      );
    metadata[layout.lightingChannelsByteOffset / 4 + 3] = projectedChannel;
    if (snapshot.kind === 'directional') {
      writeSlotVec3(out, layout.colorOffset, snapshot.color);
      const axis = layout.primaryAxisOffset / 4;
      out[axis] = snapshot.direction[0] ?? 0;
      out[axis + 1] = snapshot.direction[1] ?? -1;
      out[axis + 2] = snapshot.direction[2] ?? 0;
      metadata[layout.kindByteOffset / 4] = DirectLightSlotKind.DIRECTIONAL;
      metadata[layout.shadowByteOffset / 4] = DIRECT_LIGHT_SLOT_METADATA_SENTINEL;
      metadata[layout.iesProfileByteOffset / 4] = DIRECT_LIGHT_SLOT_METADATA_SENTINEL;
      metadata[layout.cookieByteOffset / 4] = DIRECT_LIGHT_SLOT_METADATA_SENTINEL;
      return;
    }
    writeSlotVec3(out, layout.positionOffset, snapshot.position);
    out[layout.rangeOffset / 4] = snapshot.invRangeSquared;
    writeSlotVec3(out, layout.colorOffset, snapshot.color);

    if (snapshot.kind === 'point') {
      writeLightSource(out, layout, snapshot);
      out[layout.firstAngleOffset / 4] = snapshot.decay ?? 2;
      if (snapshot.iesProfileSlice !== undefined) {
        writeSlotVec3(out, layout.primaryAxisOffset, snapshot.axisY ?? DEFAULT_AXIS_Y);
        writeSlotVec3(out, layout.auxiliaryAxisOffset, snapshot.axisX ?? DEFAULT_AXIS_X);
      }
    } else if (snapshot.kind === 'spot') {
      writeLightSource(out, layout, snapshot);
      out[layout.firstAngleOffset / 4] = snapshot.cosInner;
      out[layout.lightingChannelsByteOffset / 4 + 1] = packSpotDecay(snapshot.decay);
      writeSlotVec3(out, layout.primaryAxisOffset, snapshot.direction);
      out[layout.secondAngleOffset / 4] = snapshot.cosOuter;
      out[layout.auxiliaryAxisOffset / 4] = snapshot.depthBias ?? 0.00001;
      out[layout.auxiliaryAxisOffset / 4 + 1] = snapshot.normalBias ?? 0.05;
      out[layout.auxiliaryAxisOffset / 4 + 2] = snapshot.shadowIntensity ?? 1;
      out[layout.rollDegByteOffset / 4] = snapshot.rollDeg ?? 0;
    } else {
      out[layout.firstAngleOffset / 4] = snapshot.halfWidth;
      writeSlotVec3(out, layout.primaryAxisOffset, snapshot.axisY);
      out[layout.secondAngleOffset / 4] = snapshot.halfHeight;
      writeSlotVec3(out, layout.auxiliaryAxisOffset, snapshot.axisX);
    }

    metadata[layout.kindByteOffset / 4] =
      snapshot.kind === 'point'
        ? DirectLightSlotKind.POINT |
          (punctualPcfKernel(snapshot.pcfKernelSize) << DIRECT_LIGHT_SLOT_PCF_SHIFT)
        : snapshot.kind === 'spot'
          ? DirectLightSlotKind.SPOT |
            (punctualPcfKernel(snapshot.pcfKernelSize) << DIRECT_LIGHT_SLOT_PCF_SHIFT)
          : DirectLightSlotKind.RECT_AREA;
    const spotProjectorSelected =
      snapshot.kind === 'spot' &&
      (projectorSelected ??
        (snapshot.projectorAsset !== undefined && snapshot.lightViewProj !== undefined));
    const spotShadowMetadata =
      snapshot.kind === 'spot'
        ? spotProjectorSelected
          ? DIRECT_LIGHT_SLOT_PROJECTOR_FLAG |
            ((snapshot.shadowAtlasTile >= 0 ? snapshot.shadowAtlasTile : 0) &
              DIRECT_LIGHT_SLOT_TILE_MASK)
          : directLightMetadata(snapshot.shadowAtlasTile)
        : undefined;
    metadata[layout.shadowByteOffset / 4] = directLightMetadata(
      snapshot.kind === 'point'
        ? snapshot.shadowAtlasLayer
        : snapshot.kind === 'spot'
          ? spotShadowMetadata
          : undefined,
    );
    metadata[layout.iesProfileByteOffset / 4] = directLightMetadata(snapshot.iesProfileSlice);
    metadata[layout.cookieByteOffset / 4] = directLightMetadata(
      spotProjectorSelected && snapshot.kind === 'spot'
        ? snapshot.projectorSlice
        : snapshot.kind === 'point'
          ? undefined
          : snapshot.cookieSlice,
    );
  }

  copyChanged(target: Uint32Array, offset: number): boolean {
    for (let index = 0; index < this.words.length; index++) {
      if (target[offset + index] === this.words[index]) continue;
      target.set(this.words, offset);
      return true;
    }
    return false;
  }
}

/** Return an independently owned slot for callers that retain packed bytes. */
export function packDirectLightSlot(
  snapshot: DirectLightSnapshot,
  layout: ReflectedDirectLightSlotLayout,
  projectorSelected?: boolean,
  channelMapping = 0,
): Float32Array {
  const writer = new DirectLightSlotWriter(layout);
  writer.write(snapshot, projectorSelected, channelMapping);
  return writer.floats;
}

export function packClusterUniform(input: {
  readonly grid: { readonly x: number; readonly y: number; readonly z: number };
  readonly near: number;
  readonly far: number;
  readonly ssaoIntensity?: number;
  readonly lightCount?: number;
  /**
   * Additional DirectionalLights stored after the binned lights. The shader
   * loops them outside the grid.
   */
  readonly directionalLightCount?: number;
  readonly directLightingStrength?: number;
  readonly screen?: { readonly width: number; readonly height: number };
  readonly reflectedAbi: Pick<
    StandardClusterReflectedAbi,
    'clusterUniformBytes' | 'clusterUniformOffsets'
  > & {
    readonly directLightSlot: Pick<
      StandardClusterReflectedAbi['directLightSlot'],
      'vec4Count' | 'capacity'
    >;
  };
  readonly textureAddressing?: {
    readonly width: number;
    readonly gridOffset: number;
    readonly indexOffset: number;
  };
  readonly clusterGridStrideU32: number;
  readonly clusterGridCountWordOffsetU32: number;
}): ArrayBuffer {
  const {
    grid,
    near,
    far,
    ssaoIntensity = 0,
    lightCount = 0,
    directionalLightCount = 0,
    directLightingStrength = 0,
    screen,
    reflectedAbi,
    textureAddressing,
    clusterGridStrideU32,
    clusterGridCountWordOffsetU32,
  } = input;
  const { clusterUniformBytes, clusterUniformOffsets: offsets } = reflectedAbi;
  const buf = new ArrayBuffer(clusterUniformBytes);
  const data = new DataView(buf);
  const writeRow = (
    row: keyof typeof offsets,
    float: boolean,
    values: readonly [number, number, number, number],
  ) => {
    const base = offsets[row];
    for (let i = 0; i < 4; i += 1)
      if (float) data.setFloat32(base + i * 4, values[i] as number, true);
      else data.setUint32(base + i * 4, (values[i] as number) >>> 0, true);
  };
  const slotCapacity = reflectedAbi.directLightSlot.capacity;
  const binnedLights = Math.min(Math.max(lightCount, 0), slotCapacity);
  writeRow('grid', false, [grid.x, grid.y, grid.z, binnedLights]);
  // logFarOverNear: log(far/near) used by the shader for log-z slice mapping;
  // guard against near=0 / far<=near. f32[7] = SSAO intensity (0 = disabled-equivalent).
  writeRow('near_far_log', true, [
    near,
    far,
    near > 0 && far > near ? Math.log(far / near) : 0,
    ssaoIntensity,
  ]);
  writeRow('direct_ao', true, [
    directLightingStrength,
    screen === undefined ? 0 : 1,
    screen?.width ?? 0,
    screen?.height ?? 0,
  ]);
  writeRow('texture', false, [
    reflectedAbi.directLightSlot.vec4Count,
    textureAddressing?.gridOffset ?? 0,
    textureAddressing?.indexOffset ?? 0,
    textureAddressing?.width ?? 0,
  ]);
  writeRow('cluster_layout', false, [
    clusterGridStrideU32,
    clusterGridCountWordOffsetU32,
    0,
    Math.min(Math.max(directionalLightCount, 0), slotCapacity - binnedLights),
  ]);
  return buf;
}

export function assertStorageBufferCap(cap: number): Result<boolean, RhiError> {
  if (cap >= STORAGE_BUFFER_MIN_REQUIRED) {
    return ok(true);
  }
  if (cap === 0) {
    return ok(false);
  }
  return err(
    new RhiError({
      code: 'limit-exceeded',
      expected: `device.limits.maxStorageBuffersPerShaderStage >= ${STORAGE_BUFFER_MIN_REQUIRED}, or exactly 0 for the mesh-only fallback`,
      hint: `device.limits.maxStorageBuffersPerShaderStage = ${cap} < ${STORAGE_BUFFER_MIN_REQUIRED} and != 0. WebGPU spec default minimum is 8; this adapter cannot run the unified Cluster local-light path.`,
      detail: {
        maxStorageBufferBindingSize: cap,
        requestedBytes: STORAGE_BUFFER_MIN_REQUIRED,
      },
    }),
  );
}

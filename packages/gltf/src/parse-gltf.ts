// parse-gltf.ts - JSON-side glTF importer entry.
// The public parse, GLB, asset-pack, mesh, and scene helpers live here.

import { reconcileMeshLodMeta } from '@forgeax/engine-import';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  createMeshMaterialSlotTable,
  ImportError,
  type ImportSubAsset,
  MESH_MATERIAL_SLOT_SOURCE_OVERRIDE_PAYLOAD_SCHEMA,
  type MeshMaterialSlotTopologyEntry,
  reconcileMeshMaterialSlotTopology,
  type SkeletonPod,
} from '@forgeax/engine-types';
import {
  type AccessorJson,
  type AccessorRole,
  type BufferViewJson,
  decodeAccessor,
  decodeAttributeAccessor,
  unknownAccessor,
} from './accessor/decode-accessor.js';
import { decodeColorAccessor } from './accessor/decode-color.js';
import { COMPONENT_TYPE } from './accessor/layout.js';
import { checkExtensions, type GltfExtensionsJson } from './check-extensions.js';
import { Base64DecodeError, dataUriBase64Payload, decodeBase64 } from './data-uri.js';
import {
  type DracoCompressionJson,
  type GltfDracoDecodeCapability,
  projectDracoPrimitives,
} from './draco-decode.js';
import {
  err,
  type GltfError,
  type GltfMorphInvalidDetail,
  gltfErr,
  gltfFailure,
  malformedHeader,
  ok,
  type Result,
} from './errors.js';
import {
  extractImageBytes,
  type GltfImageIr,
  type GltfImageJson,
  parseGltfImages,
} from './extract-image-bytes.js';
import { withFlatNormals } from './flat-normals.js';
import { deriveTextureColorSpace } from './image-color-space.js';
import { type GltfLodRelation, parseGltfLodExtension } from './lod/parse-lod.js';
import {
  type GltfMaterialIr,
  type GltfMaterialJson,
  type GltfSamplerIr,
  type GltfTextureIr,
  parseMaterial,
} from './material/parse-material.js';
import {
  type GltfBufferViewDecodeCapability,
  type MeshoptBufferViewJson,
  projectMeshoptBufferViews,
} from './meshopt-decode.js';
import { type GltfAnimationClipRecord, parseAnimation } from './parse-animation.js';
import { type GltfCameraIr, type GltfCameraJson, parseCamera } from './parse-camera';
import { parseGlbChunks } from './parse-glb-chunks.js';
import { parseGltfHeader } from './parse-gltf-header.js';
import { parseSkin, type SkinJson } from './parse-skin.js';
import { type GltfDocItem, type GltfMetaJson, reimportReuseMeta } from './reimport-reuse-meta.js';
import type { GltfSourceKeyError } from './source-key.js';
import {
  gltfTextureContentIdentity,
  TEXTURE_IDENTITY_CONTENT,
  usesTextureContentIdentity,
} from './texture-content.js';
import { type DecomposedTransform, decomposeNodeTransform } from './transform.js';

export type { GltfImageIr } from './extract-image-bytes.js';
export type {
  GltfMaterialIr,
  GltfMaterialJson,
  GltfNormalTextureInfoIr,
  GltfOcclusionTextureInfoIr,
  GltfSamplerIr,
  GltfTextureInfoIr,
  GltfTextureIr,
  GltfTextureTransformIr,
  NormalTextureInfoJson,
  OcclusionTextureInfoJson,
  TextureInfoJson,
} from './material/parse-material.js';

export interface MeshPrimitiveJson {
  readonly extensions?: { readonly KHR_draco_mesh_compression?: DracoCompressionJson };
  readonly attributes?: Record<string, number>;
  readonly indices?: number;
  readonly material?: number;
  readonly mode?: number;
  readonly targets?: ReadonlyArray<Record<string, number>>;
}

export interface MeshJson {
  readonly name?: string;
  readonly weights?: readonly number[];
  readonly primitives: readonly MeshPrimitiveJson[];
}

interface InstancingAttributes {
  readonly TRANSLATION?: number;
  readonly ROTATION?: number;
  readonly SCALE?: number;
}

const INSTANCING_TMP_MAT = mat4.create();
const INSTANCING_TV = vec3.create();
const INSTANCING_RV = quat.create();
const INSTANCING_SV = vec3.create(1, 1, 1);

function decodeTrsSlot(
  nodeIndex: number,
  label: 'TRANSLATION' | 'ROTATION' | 'SCALE',
  idx: number | undefined,
  expectedCount: number | undefined,
  tables: AccessorTables,
): Result<{ readonly values?: Float32Array; readonly count: number | undefined }, GltfError> {
  if (idx === undefined) return ok({ count: expectedCount });
  const acc = tables.accessors[idx];
  if (acc === undefined) return unknownAccessor(idx);
  if (expectedCount !== undefined && acc.count !== expectedCount) {
    return err(
      gltfErr('gltf-instancing-count-mismatch', {
        nodeIndex,
        accessor: label,
        expectedCount,
        actualCount: acc.count,
      }),
    );
  }
  const decoded = decodeAttributeAccessor(idx, acc, tables.bufferViews, tables.buffers);
  return decoded.ok ? ok({ values: decoded.value, count: acc.count }) : err(decoded.error);
}

/** Decode EXT_mesh_gpu_instancing TRS attributes into packed column-major mat4s. */
function decodeNodeInstancing(
  nodeIndex: number,
  attributes: InstancingAttributes,
  tables: AccessorTables,
): Result<NodeInstancingIr, GltfError> {
  const tSlot = decodeTrsSlot(nodeIndex, 'TRANSLATION', attributes.TRANSLATION, undefined, tables);
  if (!tSlot.ok) return tSlot;
  const rSlot = decodeTrsSlot(
    nodeIndex,
    'ROTATION',
    attributes.ROTATION,
    tSlot.value.count,
    tables,
  );
  if (!rSlot.ok) return rSlot;
  const sSlot = decodeTrsSlot(nodeIndex, 'SCALE', attributes.SCALE, rSlot.value.count, tables);
  if (!sSlot.ok) return sSlot;

  const tValues = tSlot.value.values;
  const rValues = rSlot.value.values;
  const sValues = sSlot.value.values;
  const n = sSlot.value.count ?? 0;
  const transforms = new Float32Array(n * 16);
  const tmp = INSTANCING_TMP_MAT;
  const tv = INSTANCING_TV;
  const rv = INSTANCING_RV;
  const sv = INSTANCING_SV;
  for (let i = 0; i < n; i++) {
    const o3 = i * 3;
    const o4 = i * 4;
    tv[0] = tValues ? (tValues[o3] ?? 0) : 0;
    tv[1] = tValues ? (tValues[o3 + 1] ?? 0) : 0;
    tv[2] = tValues ? (tValues[o3 + 2] ?? 0) : 0;
    rv[0] = rValues ? (rValues[o4] ?? 0) : 0;
    rv[1] = rValues ? (rValues[o4 + 1] ?? 0) : 0;
    rv[2] = rValues ? (rValues[o4 + 2] ?? 0) : 0;
    rv[3] = rValues ? (rValues[o4 + 3] ?? 1) : 1;
    sv[0] = sValues ? (sValues[o3] ?? 1) : 1;
    sv[1] = sValues ? (sValues[o3 + 1] ?? 1) : 1;
    sv[2] = sValues ? (sValues[o3 + 2] ?? 1) : 1;
    mat4.compose(tmp, tv, rv, sv);
    transforms.set(tmp, i * 16);
  }
  return ok({ count: n, transforms });
}

export interface GltfMeshIr {
  readonly name?: string;
  readonly positions: Float32Array;
  readonly normals?: Float32Array;
  readonly texcoord0?: Float32Array;
  readonly texcoord1?: Float32Array;
  readonly texcoord2?: Float32Array;
  readonly texcoord3?: Float32Array;
  readonly texcoord4?: Float32Array;
  readonly texcoord5?: Float32Array;
  readonly texcoord6?: Float32Array;
  readonly texcoord7?: Float32Array;
  readonly tangents?: Float32Array;
  readonly colors0?: Float32Array;
  readonly joints0?: Uint16Array;
  readonly weights0?: GltfSkinWeights;
  readonly morphTargets?: readonly {
    readonly position?: Float32Array;
    readonly normal?: Float32Array;
    readonly tangent?: Float32Array;
  }[];
  readonly morphWeights?: Float32Array;
  readonly indices?: Uint16Array | Uint32Array;
  readonly materialIndex: number | null;
  readonly meshIndex: number;
}

/** glTF TEXCOORD_n sets carried on {@link GltfMeshIr} as `texcoord<n>`. */
export const GLTF_UV_SET_COUNT = 8;
type GltfUvSetField = `texcoord${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7}`;

/** The mesh's TEXCOORD_<set> values; undefined when absent or out of range. */
export function gltfMeshUvSet(mesh: GltfMeshIr, set: number): Float32Array | undefined {
  return mesh[`texcoord${set}` as GltfUvSetField];
}

export interface NodeInstancingIr {
  readonly count: number;
  readonly transforms: Float32Array;
}

export type GltfPunctualLightType = 'directional' | 'point' | 'spot';

export interface GltfPunctualLightIr {
  readonly type: GltfPunctualLightType;
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range?: number;
  readonly spot?: { readonly innerConeAngle: number; readonly outerConeAngle: number };
}

export interface GltfNodeIr {
  readonly name?: string;
  readonly transform: DecomposedTransform;
  readonly meshIndex: number | null;
  readonly morphWeights?: Float32Array;
  readonly skinIndex: number | null;
  readonly children: readonly number[];
  readonly instancing?: NodeInstancingIr;
  readonly camera: GltfCameraIr | null;
  readonly lightIndex?: number | null;
}

export interface GltfSceneIr {
  readonly name?: string;
  readonly nodes: readonly number[];
}

export interface GltfDiagnosticsIr {
  readonly nodeNames: readonly string[];
  readonly unsupportedExtensions: readonly string[];
  readonly matrixTrsCoexistNodes: readonly number[];
}

export interface GltfDoc {
  readonly meshes: readonly GltfMeshIr[];
  readonly materials: readonly GltfMaterialIr[];
  readonly nodes: readonly GltfNodeIr[];
  readonly scenes: readonly GltfSceneIr[];
  readonly textures: readonly GltfTextureIr[] | undefined;
  readonly images: readonly GltfImageIr[] | undefined;
  readonly samplers: readonly GltfSamplerIr[] | undefined;
  readonly skeletons: readonly SkeletonPod[];
  readonly animationClips: readonly GltfAnimationClipRecord[];
  readonly defaultSceneIndex: number;
  readonly diagnostics: GltfDiagnosticsIr;
  readonly lights?: readonly GltfPunctualLightIr[];
  readonly extensions?: {
    readonly KHR_lights_punctual?: { readonly lights?: readonly GltfPunctualLightIr[] };
  };
  readonly lod?: GltfLodRelation;
}

interface BuffersJson {
  readonly byteLength: number;
  readonly uri?: string;
}

interface RootGltfJson extends GltfExtensionsJson {
  readonly asset?: { readonly version?: string };
  readonly scene?: number;
  readonly scenes?: ReadonlyArray<{ readonly name?: string; readonly nodes?: readonly number[] }>;
  readonly nodes?: ReadonlyArray<{
    readonly name?: string;
    readonly mesh?: number;
    readonly skin?: number;
    readonly camera?: number;
    readonly children?: readonly number[];
    readonly matrix?: readonly number[];
    readonly translation?: readonly number[];
    readonly rotation?: readonly number[];
    readonly scale?: readonly number[];
    readonly weights?: readonly number[];
    readonly extras?: { readonly MSFT_screencoverage?: readonly number[] };
    readonly extensions?: {
      readonly KHR_lights_punctual?: { readonly light?: number };
      readonly EXT_mesh_gpu_instancing?: { readonly attributes?: InstancingAttributes };
      readonly MSFT_lod?: { readonly ids?: readonly number[] };
    };
  }>;
  readonly extensions?: {
    readonly KHR_lights_punctual?: {
      readonly lights?: ReadonlyArray<{
        readonly type?: string;
        readonly color?: readonly number[];
        readonly intensity?: number;
        readonly range?: number;
        readonly spot?: { readonly innerConeAngle?: number; readonly outerConeAngle?: number };
      }>;
    };
    readonly MSFT_screencoverage?: { readonly scales?: readonly number[] };
  };
  readonly skins?: readonly SkinJson[];
  readonly meshes?: readonly MeshJson[];
  readonly cameras?: readonly GltfCameraJson[];
  readonly materials?: ReadonlyArray<GltfMaterialJson>;
  readonly textures?: ReadonlyArray<{
    readonly sampler?: number;
    readonly source?: number;
    readonly name?: string;
    readonly extensions?: { readonly KHR_texture_basisu?: { readonly source?: number } };
  }>;
  readonly images?: readonly GltfImageJson[];
  readonly samplers?: ReadonlyArray<{
    readonly magFilter?: number;
    readonly minFilter?: number;
    readonly wrapS?: number;
    readonly wrapT?: number;
    readonly name?: string;
  }>;
  readonly accessors?: readonly AccessorJson[];
  readonly bufferViews?: readonly BufferViewJson[];
  readonly buffers?: readonly BuffersJson[];
  readonly animations?: ReadonlyArray<{
    readonly name?: string;
    readonly channels: ReadonlyArray<{
      readonly sampler: number;
      readonly target: { readonly node?: number; readonly path: string };
    }>;
    readonly samplers: ReadonlyArray<{
      readonly input: number;
      readonly output: number;
      readonly interpolation?: string;
    }>;
  }>;
}

export type ExternalLoader = (uri: string) => Promise<ArrayBuffer>;

async function resolveBuffer(
  buf: BuffersJson,
  externalLoader: ExternalLoader,
  binChunk: Uint8Array | undefined,
): Promise<Uint8Array> {
  if (buf.uri === undefined) {
    if (binChunk === undefined) {
      throw new Error('parseGltf: buffer 0 has no uri and no GLB BIN chunk available');
    }
    return binChunk;
  }
  const dataPayload = dataUriBase64Payload(buf.uri);
  if (dataPayload !== undefined) return decodeBase64(dataPayload);
  return new Uint8Array(await externalLoader(buf.uri));
}

interface ParseGltfInternalsContext {
  readonly externalLoader: ExternalLoader;
  readonly binChunk?: Uint8Array;
  readonly filePath: string;
  readonly meshopt?: GltfBufferViewDecodeCapability;
  readonly draco?: GltfDracoDecodeCapability;
}

export type GltfParseError = GltfError | ImportError;

export interface GltfParseOptions {
  readonly meshopt?: GltfBufferViewDecodeCapability;
  readonly draco?: GltfDracoDecodeCapability;
}

const isNonNegFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

function parsePunctualLights(
  json: RootGltfJson,
  filePath: string,
): Result<readonly GltfPunctualLightIr[], GltfError> {
  const lights: GltfPunctualLightIr[] = [];
  for (const light of json.extensions?.KHR_lights_punctual?.lights ?? []) {
    const type = light?.type;
    if (type !== 'directional' && type !== 'point' && type !== 'spot') {
      return malformedHeader(filePath, 0);
    }
    const color = light.color ?? [1, 1, 1];
    if (color.length < 3 || color.slice(0, 3).some((v) => !isNonNegFinite(v) || v > 1)) {
      return malformedHeader(filePath, 0);
    }
    const intensity = light.intensity ?? 1;
    const range = light.range;
    if (!isNonNegFinite(intensity) || (range !== undefined && !isNonNegFinite(range))) {
      return malformedHeader(filePath, 0);
    }
    let spot: GltfPunctualLightIr['spot'];
    if (type === 'spot') {
      const innerConeAngle = light.spot?.innerConeAngle ?? 0;
      const outerConeAngle = light.spot?.outerConeAngle ?? Math.PI / 4;
      if (
        !isNonNegFinite(innerConeAngle) ||
        !isNonNegFinite(outerConeAngle) ||
        innerConeAngle >= outerConeAngle ||
        outerConeAngle > Math.PI / 2
      ) {
        return malformedHeader(filePath, 0);
      }
      spot = { innerConeAngle, outerConeAngle };
    }
    lights.push({
      type,
      color: [color[0] ?? 1, color[1] ?? 1, color[2] ?? 1],
      intensity,
      ...(range === undefined || range === 0 ? {} : { range }),
      ...(spot === undefined ? {} : { spot }),
    });
  }
  return ok(lights);
}

interface AccessorTables {
  readonly accessors: readonly AccessorJson[];
  readonly bufferViews: readonly BufferViewJson[];
  readonly buffers: readonly Uint8Array[];
}

interface ProjectedGeometry extends AccessorTables {
  readonly meshes: readonly MeshJson[];
}

type MorphTargetIr = NonNullable<GltfMeshIr['morphTargets']>[number];
type MorphInvalidReason = GltfMorphInvalidDetail['reason'];
type NodeJson = NonNullable<RootGltfJson['nodes']>[number];
type GltfParseDiagnostics = {
  nodeNames: string[];
  unsupportedExtensions: string[];
  matrixTrsCoexistNodes: number[];
};

async function resolveBuffers(
  buffersJson: readonly BuffersJson[],
  ctx: ParseGltfInternalsContext,
): Promise<Result<Uint8Array[], GltfParseError>> {
  const buffers: Uint8Array[] = [];
  for (let i = 0; i < buffersJson.length; i++) {
    const bufJson = buffersJson[i];
    if (bufJson === undefined) continue;
    try {
      buffers.push(await resolveBuffer(bufJson, ctx.externalLoader, ctx.binChunk));
    } catch (e) {
      if (e instanceof Base64DecodeError) {
        return err(
          new ImportError({
            code: 'source-validation-failed',
            expected: `glTF buffer ${i} data URI to contain a valid base64 payload`,
            detail: {
              diagnostics: [
                {
                  code: 'gltf-buffer-data-uri-invalid',
                  severity: 'error',
                  sourcePath: ctx.filePath,
                  sourceRange: { start: 0, end: 0, line: 1, column: 1 },
                  rule: 'gltf-buffer-data-uri-base64',
                  expected: 'a valid base64 payload after ;base64,',
                  actual: `buffer ${i}: ${e.message}`,
                  hint: 'repair the buffer data URI or provide a valid external .bin sibling',
                },
              ],
            },
          }),
        );
      }
      return malformedHeader(ctx.filePath, 0);
    }
  }
  return ok(buffers);
}

async function projectCompressedGeometry(
  json: RootGltfJson,
  buffers: readonly Uint8Array[],
  ctx: ParseGltfInternalsContext,
): Promise<Result<ProjectedGeometry, GltfError>> {
  const required = json.extensionsRequired ?? [];
  const projected = await projectMeshoptBufferViews(
    (json.bufferViews ?? []) as readonly MeshoptBufferViewJson[],
    buffers,
    required,
    ctx.meshopt,
  );
  if (!projected.ok) return err(projected.error);
  return projectDracoPrimitives(
    json.meshes ?? [],
    json.accessors ?? [],
    projected.value.bufferViews,
    projected.value.buffers,
    required,
    ctx.draco,
  );
}

type DecodedAccessorByKind = {
  readonly f32: Float32Array;
  readonly u8: Uint8Array;
  readonly u16: Uint16Array;
  readonly u32: Uint32Array;
};

function decodeTypedAccessor<K extends keyof DecodedAccessorByKind>(
  index: number,
  tables: AccessorTables,
  role: AccessorRole,
  kinds: readonly K[],
): Result<DecodedAccessorByKind[K], GltfError> {
  const accessor = tables.accessors[index];
  if (accessor === undefined) return unknownAccessor(index);
  const decoded = decodeAccessor({
    accessorIndex: index,
    accessor,
    bufferViews: tables.bufferViews,
    buffers: tables.buffers,
    role,
  });
  if (!decoded.ok) return err(decoded.error);
  if (!(kinds as readonly string[]).includes(decoded.value.kind)) return unknownAccessor(index);
  return ok(decoded.value.data as DecodedAccessorByKind[K]);
}

function decodePositions(
  prim: MeshPrimitiveJson,
  tables: AccessorTables,
): Result<{ readonly positions: Float32Array; readonly vertexCount: number }, GltfError> {
  const idx = prim.attributes?.POSITION;
  if (idx === undefined) return unknownAccessor(-1);
  const accessor = tables.accessors[idx];
  if (accessor === undefined) return unknownAccessor(idx);
  const positions = decodeAttributeAccessor(idx, accessor, tables.bufferViews, tables.buffers);
  return positions.ok ? ok({ positions: positions.value, vertexCount: accessor.count }) : positions;
}

function decodeColors0(
  attrs: Readonly<Record<string, number>>,
  positions: Float32Array,
  tables: AccessorTables,
): Result<Float32Array | undefined, GltfError> {
  const colorIdx = attrs.COLOR_0;
  if (colorIdx === undefined) return ok(undefined);
  const colorAccessor = tables.accessors[colorIdx];
  if (colorAccessor === undefined) {
    return gltfFailure('gltf-color-accessor-malformed', {
      semantic: 'COLOR_0',
      accessorIndex: colorIdx,
      reason: 'reference',
    });
  }
  const decoded = decodeColorAccessor({
    accessorIndex: colorIdx,
    accessor: colorAccessor,
    bufferViews: tables.bufferViews,
    buffers: tables.buffers,
    semantic: 'COLOR_0',
  });
  if (!decoded.ok) return err(decoded.error);
  if (decoded.value.length !== (positions.length / 3) * 4) {
    return gltfFailure('gltf-color-accessor-malformed', {
      semantic: 'COLOR_0',
      accessorIndex: colorIdx,
      reason: 'count',
    });
  }
  return ok(decoded.value);
}

function decodeVertexAttribute(
  attrs: Readonly<Record<string, number>>,
  semantic: string,
  type: string,
  vertexCount: number,
  tables: AccessorTables,
): Result<Float32Array | undefined, GltfError> {
  const index = attrs[semantic];
  if (index === undefined) return ok(undefined);
  const accessor = tables.accessors[index];
  if (accessor === undefined) return unknownAccessor(index);
  if (accessor.type !== type || accessor.count !== vertexCount)
    return gltfFailure('gltf-accessor-type-mismatch', { accessorIndex: index, reason: 'layout' });
  return decodeAttributeAccessor(index, accessor, tables.bufferViews, tables.buffers);
}

function decodeUvSets(
  attrs: Readonly<Record<string, number>>,
  vertexCount: number,
  tables: AccessorTables,
): Result<{ -readonly [K in GltfUvSetField]?: Float32Array }, GltfError> {
  const uvSets: { -readonly [K in GltfUvSetField]?: Float32Array } = {};
  for (let set = 0; set < GLTF_UV_SET_COUNT; set++) {
    const result = decodeVertexAttribute(attrs, `TEXCOORD_${set}`, 'VEC2', vertexCount, tables);
    if (!result.ok) return result;
    if (result.value !== undefined) uvSets[`texcoord${set}` as GltfUvSetField] = result.value;
  }
  return ok(uvSets);
}

function decodeMorphAttribute(
  accessorIndex: number,
  positions: Float32Array,
  tables: AccessorTables,
): Result<Float32Array, MorphInvalidReason> {
  const targetAccessor = tables.accessors[accessorIndex];
  if (targetAccessor === undefined) return err('attribute-length-mismatch');
  const decoded = decodeAttributeAccessor(
    accessorIndex,
    targetAccessor,
    tables.bufferViews,
    tables.buffers,
  );
  if (!decoded.ok) {
    return err(
      decoded.error.code === 'gltf-accessor-type-mismatch'
        ? 'sparse-or-unsupported-accessor'
        : 'attribute-length-mismatch',
    );
  }
  if (
    targetAccessor.type !== 'VEC3' ||
    targetAccessor.componentType === 5125 ||
    decoded.value.length !== positions.length
  ) {
    return err('attribute-length-mismatch');
  }
  return ok(decoded.value);
}

function widenMorphTangent(deltas: Float32Array, vertexCount: number): Float32Array {
  const tangent = new Float32Array(vertexCount * 4);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    tangent.set(deltas.subarray(vertex * 3, vertex * 3 + 3), vertex * 4);
  }
  return tangent;
}

function decodeMorphTargets(
  meshIndex: number,
  meshJson: MeshJson,
  prim: MeshPrimitiveJson,
  positions: Float32Array,
  tables: AccessorTables,
): Result<MorphTargetIr[], GltfError> {
  const rawTargets = prim.targets ?? [];
  let attributeCount = 0;
  for (const target of rawTargets) {
    if (target.COLOR_0 !== undefined) {
      return gltfFailure('gltf-color-accessor-unsupported', {
        semantic: 'COLOR_0',
        accessorIndex: target.COLOR_0,
        reason: 'morph',
      });
    }
    attributeCount +=
      (target.POSITION === undefined ? 0 : 1) +
      (target.NORMAL === undefined ? 0 : 1) +
      (target.TANGENT === undefined ? 0 : 1);
  }
  const fail = (reason: MorphInvalidReason) =>
    gltfFailure('gltf-morph-invalid', {
      meshIndex,
      primitiveIndex: meshJson.primitives.indexOf(prim),
      reason,
      targetCount: rawTargets.length,
      attributeCount,
      vertexCount: positions.length / 3,
    });
  if (rawTargets.length > 8) return fail('target-count-exceeded');
  if (attributeCount > 8) return fail('attribute-count-exceeded');
  const morphTargets: MorphTargetIr[] = [];
  for (const target of rawTargets) {
    const out: { position?: Float32Array; normal?: Float32Array; tangent?: Float32Array } = {};
    for (const [key, accessorIndex] of Object.entries(target)) {
      if (key !== 'POSITION' && key !== 'NORMAL' && key !== 'TANGENT') continue;
      const decoded = decodeMorphAttribute(accessorIndex, positions, tables);
      if (!decoded.ok) return fail(decoded.error);
      if (key === 'POSITION') out.position = decoded.value;
      else if (key === 'NORMAL') out.normal = decoded.value;
      else out.tangent = widenMorphTangent(decoded.value, positions.length / 3);
    }
    morphTargets.push(out);
  }
  if (meshJson.weights !== undefined && meshJson.weights.length !== rawTargets.length) {
    return fail('weights-length-mismatch');
  }
  return ok(morphTargets);
}

export type GltfSkinWeights = Float32Array | Uint8Array | Uint16Array;

function decodeSkinAttributes(
  meshIndex: number,
  meshJson: MeshJson,
  prim: MeshPrimitiveJson,
  tables: AccessorTables,
): Result<{ readonly joints0?: Uint16Array; readonly weights0?: GltfSkinWeights }, GltfError> {
  const jointsIdx = prim.attributes?.JOINTS_0;
  const weightsIdx = prim.attributes?.WEIGHTS_0;
  const hasJoints = jointsIdx !== undefined;
  const hasWeights = weightsIdx !== undefined;
  if (hasJoints !== hasWeights) {
    return gltfFailure('gltf-skin-attr-asymmetric', {
      meshIndex,
      primitiveIndex: meshJson.primitives.indexOf(prim),
      hasJoints,
      hasWeights,
    });
  }
  if (jointsIdx === undefined || weightsIdx === undefined) return ok({});
  const joints0 = decodeTypedAccessor(jointsIdx, tables, 'joints', ['u16']);
  if (!joints0.ok) return joints0;
  const weights0 = decodeTypedAccessor(weightsIdx, tables, 'weights', ['f32', 'u8', 'u16']);
  if (!weights0.ok) return weights0;
  return ok({ joints0: joints0.value, weights0: weights0.value });
}

function assemblePrimitiveIr(
  meshIndex: number,
  meshJson: MeshJson,
  prim: MeshPrimitiveJson,
  positions: Float32Array,
  normals: Float32Array | undefined,
  tangents: Float32Array | undefined,
  colors0: Float32Array | undefined,
  uvSets: Partial<GltfMeshIr>,
  morphTargets: NonNullable<GltfMeshIr['morphTargets']>,
  skin: Partial<GltfMeshIr>,
  indices: Uint16Array | Uint32Array | undefined,
): GltfMeshIr {
  const meshIr: GltfMeshIr = {
    ...(meshJson.name === undefined ? {} : { name: meshJson.name }),
    positions,
    ...(normals === undefined ? {} : { normals }),
    ...uvSets,
    ...(tangents === undefined ? {} : { tangents }),
    ...(colors0 === undefined ? {} : { colors0 }),
    ...skin,
    ...(morphTargets.length === 0 ? {} : { morphTargets }),
    ...(meshJson.weights === undefined ? {} : { morphWeights: new Float32Array(meshJson.weights) }),
    ...(indices === undefined ? {} : { indices }),
    materialIndex: prim.material ?? null,
    meshIndex,
  };
  return meshIr.normals === undefined && (prim.mode === undefined || prim.mode === 4)
    ? withFlatNormals(meshIr)
    : meshIr;
}

function parsePrimitive(
  meshIndex: number,
  meshJson: MeshJson,
  prim: MeshPrimitiveJson,
  tables: AccessorTables,
): Result<GltfMeshIr, GltfError> {
  const position = decodePositions(prim, tables);
  if (!position.ok) return position;
  const { positions, vertexCount } = position.value;
  const attrs = prim.attributes ?? {};
  const colors0 = decodeColors0(attrs, positions, tables);
  if (!colors0.ok) return colors0;
  const normal = decodeVertexAttribute(attrs, 'NORMAL', 'VEC3', vertexCount, tables);
  if (!normal.ok) return normal;
  const tangent = decodeVertexAttribute(attrs, 'TANGENT', 'VEC4', vertexCount, tables);
  if (!tangent.ok) return tangent;
  const uvSets = decodeUvSets(attrs, vertexCount, tables);
  if (!uvSets.ok) return uvSets;
  const morphTargets = decodeMorphTargets(meshIndex, meshJson, prim, positions, tables);
  if (!morphTargets.ok) return morphTargets;
  const skin = decodeSkinAttributes(meshIndex, meshJson, prim, tables);
  if (!skin.ok) return skin;
  const indices =
    prim.indices === undefined
      ? ok(undefined)
      : decodeTypedAccessor(prim.indices, tables, 'indices', ['u16', 'u32']);
  if (!indices.ok) return indices;
  return ok(
    assemblePrimitiveIr(
      meshIndex,
      meshJson,
      prim,
      positions,
      normal.value,
      tangent.value,
      colors0.value,
      uvSets.value,
      morphTargets.value,
      skin.value,
      indices.value,
    ),
  );
}

function parseMeshes(geometry: ProjectedGeometry): Result<GltfMeshIr[], GltfError> {
  const meshes: GltfMeshIr[] = [];
  for (let meshIndex = 0; meshIndex < geometry.meshes.length; meshIndex++) {
    const meshJson = geometry.meshes[meshIndex];
    if (meshJson === undefined) continue;
    for (const prim of meshJson.primitives) {
      if (prim === undefined) continue;
      const mesh = parsePrimitive(meshIndex, meshJson, prim, geometry);
      if (!mesh.ok) return mesh;
      meshes.push(mesh.value);
    }
  }
  return ok(meshes);
}

async function parseSurfaceInputs(
  json: RootGltfJson,
  buffers: readonly Uint8Array[],
  ctx: ParseGltfInternalsContext,
): Promise<
  Result<Pick<GltfDoc, 'materials' | 'textures' | 'images' | 'samplers'>, GltfParseError>
> {
  const textures: GltfTextureIr[] = (json.textures ?? []).map((t) => ({
    source: t.extensions?.KHR_texture_basisu?.source ?? t.source ?? -1,
    ...(t.sampler === undefined ? {} : { sampler: t.sampler }),
    ...(t.name === undefined ? {} : { name: t.name }),
  }));
  const images = await parseGltfImages(
    json.images ?? [],
    json.bufferViews ?? [],
    buffers,
    ctx.externalLoader,
  );
  if (!images.ok) return images;
  const samplers: GltfSamplerIr[] = (json.samplers ?? []).map((s) => ({
    ...(s.magFilter === undefined ? {} : { magFilter: s.magFilter }),
    ...(s.minFilter === undefined ? {} : { minFilter: s.minFilter }),
    wrapS: s.wrapS ?? 10497,
    wrapT: s.wrapT ?? 10497,
    ...(s.name === undefined ? {} : { name: s.name }),
  }));
  const materials: GltfMaterialIr[] = [];
  for (const material of json.materials ?? []) {
    const parsed = parseMaterial(material, textures);
    if (!parsed.ok) return err(parsed.error);
    materials.push(parsed.value);
  }
  return ok({
    materials,
    textures: textures.length > 0 ? textures : undefined,
    images: images.value.length > 0 ? images.value : undefined,
    samplers: samplers.length > 0 ? samplers : undefined,
  });
}

function parseNode(
  json: RootGltfJson,
  nodeJson: NodeJson,
  nodeIndex: number,
  tables: AccessorTables,
  diagnostics: GltfParseDiagnostics,
): Result<GltfNodeIr, GltfError> {
  const transform = decomposeNodeTransform(nodeJson, nodeIndex, diagnostics);
  if (nodeJson.name !== undefined) diagnostics.nodeNames.push(nodeJson.name);
  const instancingExt = nodeJson.extensions?.EXT_mesh_gpu_instancing;
  const instancing =
    instancingExt === undefined
      ? ok(undefined)
      : decodeNodeInstancing(nodeIndex, instancingExt.attributes ?? {}, tables);
  if (!instancing.ok) return err(instancing.error);
  const cameraIndex = nodeJson.camera;
  const camera =
    cameraIndex === undefined
      ? ok(null)
      : !Number.isSafeInteger(cameraIndex) || cameraIndex < 0
        ? gltfFailure('gltf-camera-invalid', { cameraIndex })
        : parseCamera(json.cameras?.[cameraIndex], cameraIndex);
  if (!camera.ok) return camera;
  return ok({
    ...(nodeJson.name === undefined ? {} : { name: nodeJson.name }),
    transform,
    meshIndex: nodeJson.mesh ?? null,
    skinIndex: nodeJson.skin ?? null,
    children: nodeJson.children ?? [],
    camera: camera.value,
    lightIndex: nodeJson.extensions?.KHR_lights_punctual?.light ?? null,
    ...(instancing.value === undefined ? {} : { instancing: instancing.value }),
    ...(nodeJson.weights === undefined ? {} : { morphWeights: new Float32Array(nodeJson.weights) }),
  });
}

async function parseGltfWithBin(
  json: RootGltfJson,
  ctx: ParseGltfInternalsContext,
): Promise<Result<GltfDoc, GltfParseError>> {
  const headerResult = parseGltfHeader(json, ctx.filePath);
  if (!headerResult.ok) return err(headerResult.error);
  const extResult = checkExtensions(json);
  if (!extResult.ok) return err(extResult.error);
  const lodResult = parseGltfLodExtension(json);
  if (!lodResult.ok) return err(lodResult.error);
  const lightsResult = parsePunctualLights(json, ctx.filePath);
  if (!lightsResult.ok) return err(lightsResult.error);

  const resolvedBuffers = await resolveBuffers(json.buffers ?? [], ctx);
  if (!resolvedBuffers.ok) return resolvedBuffers;
  const projected = await projectCompressedGeometry(json, resolvedBuffers.value, ctx);
  if (!projected.ok) return err(projected.error);
  const geometry = projected.value;
  const meshes = parseMeshes(geometry);
  if (!meshes.ok) return meshes;

  const surfaces = await parseSurfaceInputs(json, geometry.buffers, ctx);
  if (!surfaces.ok) return surfaces;

  const diagnostics: GltfParseDiagnostics = {
    nodeNames: [],
    unsupportedExtensions: [...extResult.value.unsupportedUsed],
    matrixTrsCoexistNodes: [],
  };
  const nodes: GltfNodeIr[] = [];
  const nodesJson = json.nodes ?? [];
  for (let nodeIndex = 0; nodeIndex < nodesJson.length; nodeIndex++) {
    const nodeJson = nodesJson[nodeIndex];
    if (nodeJson === undefined) continue;
    const node = parseNode(json, nodeJson, nodeIndex, geometry, diagnostics);
    if (!node.ok) return node;
    nodes.push(node.value);
  }
  const scenes: GltfSceneIr[] = (json.scenes ?? []).map((s) => ({
    ...(s.name === undefined ? {} : { name: s.name }),
    nodes: s.nodes ?? [],
  }));

  const { accessors, bufferViews, buffers } = geometry;
  const skinResult = parseSkin(json.skins, nodesJson, accessors, bufferViews, buffers);
  if (!skinResult.ok) return err(skinResult.error);
  const animResult = parseAnimation(json.animations, nodesJson, accessors, bufferViews, buffers);
  if (!animResult.ok) return err(animResult.error);

  return ok({
    meshes: meshes.value,
    materials: surfaces.value.materials,
    nodes,
    scenes,
    skeletons: skinResult.value,
    animationClips: animResult.value,
    textures: surfaces.value.textures,
    images: surfaces.value.images,
    samplers: surfaces.value.samplers,
    defaultSceneIndex: json.scene ?? 0,
    diagnostics,
    lights: lightsResult.value,
    ...(lodResult.value.lodNodeIds.length === 0 ? {} : { lod: lodResult.value }),
  });
}

/** Parse a glTF 2.0 JSON document. */
export async function parseGltf(
  json: unknown,
  externalLoader: ExternalLoader,
  filePath: string,
  options: GltfParseOptions = {},
): Promise<Result<GltfDoc, GltfParseError>> {
  if (json === null || typeof json !== 'object') return malformedHeader(filePath, 0);
  return parseGltfWithBin(json as RootGltfJson, { externalLoader, filePath, ...options });
}

/** Parse a GLB 2.0 binary container. */
export async function parseGlb(
  buffer: ArrayBuffer,
  filePath: string,
  options: GltfParseOptions = {},
): Promise<Result<GltfDoc, GltfParseError>> {
  const chunksResult = parseGlbChunks(buffer, filePath);
  if (!chunksResult.ok) return err(chunksResult.error);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(chunksResult.value.jsonChunk));
  } catch {
    return malformedHeader(filePath, 12);
  }
  if (json === null || typeof json !== 'object') return malformedHeader(filePath, 12);
  const externalLoader: ExternalLoader = async (uri: string) => {
    throw new Error(`parseGlb: GLB containers must not reference external URIs (got ${uri})`);
  };
  return parseGltfWithBin(json as RootGltfJson, {
    externalLoader,
    ...(chunksResult.value.binChunk === undefined ? {} : { binChunk: chunksResult.value.binChunk }),
    filePath,
    ...options,
  });
}

export interface GltfAssetPack {
  readonly meta: GltfMetaJson;
  readonly subAssets: readonly ImportSubAsset[];
}

export type GltfAssetPackResult = Result<GltfAssetPack, GltfSourceKeyError | GltfError>;

function nextImportSettings(
  doc: GltfDoc,
  previous: GltfMetaJson['importSettings'] | undefined,
  contentTextures: boolean,
): GltfMetaJson['importSettings'] {
  return {
    defaultSceneIndex: doc.defaultSceneIndex,
    ...(typeof previous?.standardMaterialGuid === 'string'
      ? { standardMaterialGuid: previous.standardMaterialGuid }
      : {}),
    ...(previous?.downscaleMaxDimension !== undefined
      ? { downscaleMaxDimension: previous.downscaleMaxDimension }
      : {}),
    ...(contentTextures
      ? {
          textureIdentity: TEXTURE_IDENTITY_CONTENT,
          ...(previous?.mipmap === undefined ? {} : { mipmap: previous.mipmap }),
          ...(previous?.compressionMode === undefined
            ? {}
            : { compressionMode: previous.compressionMode }),
        }
      : {}),
    diagnostics: {
      ...doc.diagnostics,
      // An external driver can animate an imported mesh without a project-side component reference.
      ...(doc.meshes.some((mesh) => (mesh.morphTargets?.length ?? 0) > 0)
        ? { hasMorphTargets: true as const }
        : {}),
    },
  };
}

function withTextureContentIdentity(
  doc: GltfDoc,
  subAssets: readonly ImportSubAsset[],
  importSettings: Readonly<Record<string, unknown>>,
): ImportSubAsset[] {
  const { extracted } = extractImageBytes(doc.images ?? []);
  const colorSpaces = deriveTextureColorSpace({
    imageCount: (doc.images ?? []).length,
    textures: doc.textures,
    materials: doc.materials,
  });
  const claimed = new Set<string>();
  return subAssets.map((entry) => {
    const image = entry.kind === 'texture' ? extracted.get(entry.sourceIndex) : undefined;
    if (image === undefined) return entry;
    const identity = gltfTextureContentIdentity(
      image.bytes,
      image.mimeType,
      colorSpaces.get(entry.sourceIndex) ?? 'linear',
      importSettings,
    );
    if (claimed.has(identity.guid)) return entry;
    claimed.add(identity.guid);
    return { ...entry, ...identity };
  });
}

function pushDocItems(
  items: GltfDocItem[],
  kind: GltfDocItem['kind'],
  list: readonly ({ readonly name?: string } | undefined)[],
): void {
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry === undefined) continue;
    items.push({ kind, sourceIndex: i, ...(entry.name === undefined ? {} : { name: entry.name }) });
  }
}

function reconcileLodOverrides(
  doc: GltfDoc,
  seenMeshIndices: ReadonlySet<number>,
  subAssetByKindIndex: ReadonlyMap<string, ImportSubAsset>,
  existingMeta: GltfMetaJson | undefined,
  sourceOverrides: Record<string, Readonly<Record<string, unknown>>>,
): Result<void, GltfError> {
  const lodGroups =
    doc.lod === undefined ? [] : doc.lod.groups.length > 0 ? doc.lod.groups : [doc.lod];
  for (const lodGroup of lodGroups) {
    if (lodGroup.lodNodeIds.length === 0) continue;
    const rootMeshIndex = doc.nodes[lodGroup.rootNode]?.meshIndex;
    const referenced = [
      rootMeshIndex,
      ...lodGroup.lodNodeIds.map((id) => doc.nodes[id]?.meshIndex),
    ];
    if (referenced.some((idx) => typeof idx !== 'number' || !seenMeshIndices.has(idx))) {
      return gltfFailure('gltf-lod-invalid', {
        rootNode: lodGroup.rootNode,
        ids: lodGroup.lodNodeIds,
        reason: 'missing-node',
      });
    }
    const rootOutput = subAssetByKindIndex.get(`mesh:${rootMeshIndex as number}`);
    const levels = lodGroup.lodNodeIds.map((nodeIndex, index) => {
      const meshIndex = doc.nodes[nodeIndex]?.meshIndex;
      const output =
        meshIndex === undefined || meshIndex === null
          ? undefined
          : subAssetByKindIndex.get(`mesh:${meshIndex}`);
      return {
        sourceKey: output?.sourceKey ?? `mesh:${meshIndex ?? nodeIndex}`,
        meshGuid: output?.guid ?? '',
        ...(lodGroup.screenSizes[index] === undefined
          ? {}
          : { screenSize: lodGroup.screenSizes[index] }),
      };
    });
    if (rootOutput?.sourceKey !== undefined && levels.every((level) => level.meshGuid !== '')) {
      const projected = reconcileMeshLodMeta(
        existingMeta?.sourceOverrides?.[rootOutput.sourceKey]?.lods,
        levels,
      );
      if (!projected.ok) {
        return gltfFailure('gltf-lod-invalid', {
          rootNode: lodGroup.rootNode,
          ids: lodGroup.lodNodeIds,
          reason: 'coverage',
        });
      }
      sourceOverrides[rootOutput.sourceKey] = {
        ...(sourceOverrides[rootOutput.sourceKey] ?? {}),
        lods: projected.value.lods,
      };
    }
  }
  return ok(undefined);
}

function reconcileMaterialSlotOverrides(
  doc: GltfDoc,
  seenMeshIndices: ReadonlySet<number>,
  subAssets: readonly ImportSubAsset[],
  subAssetByKindIndex: ReadonlyMap<string, ImportSubAsset>,
  existingMeta: GltfMetaJson | undefined,
  sourceOverrides: Record<string, Readonly<Record<string, unknown>>>,
): Result<void, GltfSourceKeyError | GltfError> {
  const materialOutputs = subAssets.filter((entry) => entry.kind === 'material');
  const materialSources = {
    nameByIndex: new Map(
      doc.materials.flatMap((m, i) => (m.name === undefined ? [] : [[i, m.name] as const])),
    ),
    guidByIndex: new Map(materialOutputs.map((entry) => [entry.sourceIndex, entry.guid])),
    sourceKeyByIndex: new Map(
      materialOutputs.flatMap((e) =>
        e.sourceKey === undefined ? [] : [[e.sourceIndex, e.sourceKey] as const],
      ),
    ),
  };
  for (const meshIndex of seenMeshIndices) {
    const meshOutput = subAssetByKindIndex.get(`mesh:${meshIndex}`);
    if (meshOutput?.sourceKey === undefined) continue;
    const materialTable = createMeshMaterialSlotTable('gltf', materialSources);
    for (const primitive of doc.meshes) {
      if (primitive.meshIndex === meshIndex) materialTable.slotFor(primitive.materialIndex);
    }
    const previousPayload = existingMeta?.sourceOverrides?.[meshOutput.sourceKey];
    const previousRaw = previousPayload?.materialSlots;
    const previous = Array.isArray(previousRaw)
      ? previousRaw.filter(
          (slot): slot is MeshMaterialSlotTopologyEntry =>
            slot !== null &&
            typeof slot === 'object' &&
            !Array.isArray(slot) &&
            typeof (slot as { slotName?: unknown }).slotName === 'string',
        )
      : [];
    const reconciled = reconcileMeshMaterialSlotTopology(materialTable.slots, previous);
    if (!reconciled.ok) {
      return err({
        code: 'mesh-material-slot-topology-change',
        expected: `unambiguous material slot identity for mesh ${meshOutput.guid}`,
        hint: reconciled.error.hint,
        detail: {
          sourceIndices: reconciled.error.nextIndices,
          previousIndices: reconciled.error.previousIndices,
        },
      });
    }
    sourceOverrides[meshOutput.sourceKey] = {
      ...(previousPayload ?? {}),
      materialSlots: reconciled.slots,
    };
  }
  return ok(undefined);
}

/** Project a parsed `GltfDoc` into the disk-shape `<source>.meta.json` plus `subAssets[]`. */
export function toAssetPack(
  doc: GltfDoc,
  existingMeta: GltfMetaJson | undefined,
  source: string,
): GltfAssetPackResult {
  const items: GltfDocItem[] = [];
  const seenMeshIndices = new Set<number>();
  for (const m of doc.meshes) {
    if (m === undefined || seenMeshIndices.has(m.meshIndex)) continue;
    seenMeshIndices.add(m.meshIndex);
    items.push({
      kind: 'mesh',
      sourceIndex: m.meshIndex,
      ...(m.name === undefined ? {} : { name: m.name }),
    });
  }
  pushDocItems(items, 'material', doc.materials);
  pushDocItems(items, 'scene', doc.scenes);
  pushDocItems(items, 'texture', doc.images ?? []);
  pushDocItems(items, 'sampler', doc.samplers ?? []);
  for (let i = 0; i < doc.skeletons.length; i++) items.push({ kind: 'skeleton', sourceIndex: i });
  for (let i = 0; i < doc.skeletons.length; i++) items.push({ kind: 'skin', sourceIndex: i });
  pushDocItems(items, 'animation-clip', doc.animationClips);

  const reuse = reimportReuseMeta(items, existingMeta);
  if (!reuse.ok) return reuse;
  const contentTextures = usesTextureContentIdentity(existingMeta?.importSettings);
  const importSettings = nextImportSettings(doc, existingMeta?.importSettings, contentTextures);
  const subAssets = contentTextures
    ? withTextureContentIdentity(doc, reuse.value.subAssets, importSettings)
    : reuse.value.subAssets;
  const subAssetByKindIndex = new Map(
    subAssets.map((entry) => [`${entry.kind}:${entry.sourceIndex}`, entry]),
  );
  const sourceOverrides: Record<string, Readonly<Record<string, unknown>>> = {
    ...(existingMeta?.sourceOverrides ?? {}),
  };
  const lodRes = reconcileLodOverrides(
    doc,
    seenMeshIndices,
    subAssetByKindIndex,
    existingMeta,
    sourceOverrides,
  );
  if (!lodRes.ok) return lodRes;
  const slotRes = reconcileMaterialSlotOverrides(
    doc,
    seenMeshIndices,
    subAssets,
    subAssetByKindIndex,
    existingMeta,
    sourceOverrides,
  );
  if (!slotRes.ok) return slotRes;

  const meta: GltfMetaJson = {
    schemaVersion: 1,
    kind: 'external-asset-package',
    importer: 'gltf',
    source,
    subAssets,
    ...(Object.keys(sourceOverrides).length === 0 ? {} : { sourceOverrides }),
    sourceOverrideDescriptors: subAssets
      .filter((entry) => entry.kind === 'mesh' && entry.sourceKey !== undefined)
      .map((entry) => ({
        sourceKey: entry.sourceKey as string,
        semantic: 'mesh-material-slot-defaults' as const,
        payloadSchema: MESH_MATERIAL_SLOT_SOURCE_OVERRIDE_PAYLOAD_SCHEMA,
      })),
    importSettings,
  };
  return ok({ meta, subAssets });
}

// Keep the component-type table available from this importer module.
export { COMPONENT_TYPE };

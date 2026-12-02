import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  Sampler,
  TextureView,
} from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-rhi';
import type { Asset, AssetHandle, MaterialAsset } from '@forgeax/engine-types';
import { derive, materialValuesToLinearRuntime } from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView } from '../assembly/bgl-helpers';
import { transmissionBackdropAvailable } from '../assembly/device-feature-admission';
import { meshSsboBufferBinding } from '../assembly/mesh-ssbo-grow';
import { materialUsesDirectDfgLut } from '../device/direct-dfg-lut';
import type { ResidencyLease } from '../device/residency-lifetime';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import type { SkylightBindGroupResources } from '../ibl/skylight-bind-group';
import {
  assembleLitMaterialEntries,
  assembleMaterialWithSkylightEntries,
  skylightBindGroupResources,
} from '../ibl/skylight-bind-group';
import { type MaterialSourceSnapshot, materialSourceScope } from '../material-source';
import {
  buildPbrMaterialUserRegionEntries,
  isCanonicalStandardPbrMaterialShader,
  isStandardPbrMaterialShader,
  materialUsesLitSceneInputs,
  omittedStandardMaterialBindings,
  programDeclaresTransmissionBackdrop,
  projectMaterialLayoutEntries,
  sharedMaterialBindingDeclarations,
  standardInputField,
} from '../pbr-pipeline';
import type { RenderResourceScope } from '../publication/resource-scope';
import {
  assetReferenceText,
  materialParametersToParamSchema,
  materialStandardTextureMask,
  materialTextureRef,
  materialTextureValue,
  resolveRuntimeAssetReference,
} from '../render-system-extract';
import { recordContext } from '../world/view-record-context';
import { unwrapRhi } from './helpers';
import {
  appendStandardMaterialExtras,
  defaultViewForUserRegionField,
  residentSampler,
  residentTextureView,
  writePreparedMaterialUbo,
} from './main-pass-material';
import type { RenderSystemInternals } from './render-context';

export type PreparedResolverCaches = {
  readonly preparedPipelineIds: WeakMap<object, string>;
  readonly preparedMaterialPipelineShaders: WeakMap<object, string>;
  readonly preparedGroup0Pipelines: WeakSet<object>;
  readonly preparedViewOnlyPipelines: WeakSet<object>;
  readonly preparedRenderMaterialPipelines: WeakSet<object>;
  /** Live material rows of every resolver, including frames still in flight. */
  readonly materialBindings: PreparedMaterialBindingsScope;
};

export function createPreparedResolverCaches(): PreparedResolverCaches {
  return {
    preparedPipelineIds: new WeakMap(),
    preparedMaterialPipelineShaders: new WeakMap(),
    preparedGroup0Pipelines: new WeakSet(),
    preparedViewOnlyPipelines: new WeakSet(),
    preparedRenderMaterialPipelines: new WeakSet(),
    materialBindings: [],
  };
}

// A number marks an owned UBO slot until a miss creates its physical buffer.
type MaterialBindingEntry = BindGroupEntry | number;
const MATERIAL_UBO_PLACEHOLDER = {} as Buffer;

interface PreparedMaterialBindingRow {
  readonly device: RenderSystemInternals['device'];
  readonly generation: number;
  readonly world: RenderResourceScope;
  readonly sourceWorld: RenderResourceScope;
  readonly sourceAssets: MaterialSourceSnapshot | undefined;
  readonly scopeLease: ResidencyLease | undefined;
  readonly textures: readonly ResidencyLease[];
  readonly layout: BindGroupLayout;
  readonly payload: Uint8Array | undefined;
  readonly entries: readonly MaterialBindingEntry[];
  readonly handle: BindGroup;
  readonly buffer: Buffer | undefined;
  references: number;
  current: boolean;
}

/**
 * Current accepted bindings and outstanding material leases share exact rows.
 * The next frame can reuse the bind group and immutable UBO only after resolving
 * every current value and physical resource.
 */
export type PreparedMaterialBindingsScope = PreparedMaterialBindingRow[];

function samePayload(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) if (left[i] !== right[i]) return false;
  return true;
}

function sameBindingEntry(left: MaterialBindingEntry, right: MaterialBindingEntry): boolean {
  if (typeof left === 'number' || typeof right === 'number') return left === right;
  if (left.binding !== right.binding || left.resource.kind !== right.resource.kind) return false;
  if (left.resource.kind === 'buffer')
    return (
      right.resource.kind === 'buffer' &&
      left.resource.value.buffer === right.resource.value.buffer &&
      left.resource.value.offset === right.resource.value.offset &&
      left.resource.value.size === right.resource.value.size
    );
  return left.resource.value === right.resource.value;
}

function acquireMaterialBinding(
  scope: PreparedMaterialBindingsScope,
  row: PreparedMaterialBindingRow,
) {
  row.references++;
  let released = false;
  return {
    handle: row.handle,
    ...(row.buffer === undefined ? {} : { dynamicOffsets: [0] }),
    release: () => {
      if (released) return ok(undefined);
      released = true;
      --row.references;
      return retireMaterialBinding(scope, row);
    },
  };
}

function retireMaterialBinding(
  scope: PreparedMaterialBindingsScope,
  row: PreparedMaterialBindingRow,
) {
  if (row.references > 0 || row.current) return ok(undefined);
  const index = scope.indexOf(row);
  if (index < 0) return ok(undefined);
  scope.splice(index, 1);
  for (const texture of row.textures) void texture.release(false);
  void row.scopeLease?.release(true);
  return row.buffer === undefined ? ok(undefined) : row.device.destroyBuffer(row.buffer);
}

const EMPTY_BIND_GROUP_SET: ReadonlySet<BindGroup> = new Set();

/** The accepted Feature plan owns one row while submitted resolvers retain their own references. */
export function adoptPreparedMaterialBindings(
  scope: PreparedMaterialBindingsScope,
  handles: ReadonlySet<BindGroup>,
): void {
  for (const row of [...scope]) {
    row.current = handles.has(row.handle);
    unwrapRhi(retireMaterialBinding(scope, row));
  }
}

export function clearPreparedMaterialBindings(scope: PreparedMaterialBindingsScope): void {
  adoptPreparedMaterialBindings(scope, EMPTY_BIND_GROUP_SET);
}

function preparedHandle<Brand extends string>(
  world: RenderResourceScope,
  reference: unknown,
  ...brands: readonly Brand[]
): AssetHandle<Brand> | undefined {
  if (typeof reference === 'number')
    return reference === 0 ? undefined : (reference as AssetHandle<Brand>);
  const guid = assetReferenceText(reference);
  if (guid === undefined) return undefined;
  for (const brand of brands) {
    const resolved = resolveRuntimeAssetReference(world, guid, brand);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function unavailablePreparedMaterial(reason: string, materialHandle: number) {
  return err(new Error(`prepared material ${reason} (handle=${String(materialHandle)})`));
}

type PreparedPipelineState = NonNullable<
  ReturnType<ReturnType<typeof recordContext<RenderSystemInternals>>['getPipelineState']>
>;

class PreparedMaterialAssembler {
  readonly device: RenderSystemInternals['device'];
  readonly generation: number;
  readonly schema: ReturnType<typeof materialParametersToParamSchema>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly fields: readonly string[];
  readonly lit: boolean;
  readonly userRegion: ReturnType<typeof buildPbrMaterialUserRegionEntries>;
  readonly payload: Uint8Array | undefined;
  readonly textureHandles = new Set<AssetHandle<'texture' | 'gpu-texture'>>();

  constructor(
    readonly runtime: RenderSystemInternals,
    readonly pipelineState: PreparedPipelineState,
    readonly world: RenderResourceScope,
    readonly sourceWorld: RenderResourceScope,
    readonly sourceAssets: MaterialSourceSnapshot | undefined,
    readonly material: MaterialAsset,
    readonly shaderId: string,
    readonly handle: number,
    readonly layout: BindGroupLayout,
    readonly skylight: SkylightBindGroupResources | undefined,
    readonly scope: PreparedMaterialBindingsScope | undefined,
  ) {
    this.device = runtime.device;
    this.generation = recordContext(runtime).deviceScope?.generation ?? 0;
    const declared = runtime.getParamSchema?.(shaderId);
    const schema = declared ?? materialParametersToParamSchema(material.parameters ?? [], shaderId);
    const values = materialValuesToLinearRuntime(
      material.values,
      declared === undefined ? schema : [...schema, ...(material.parameters ?? [])],
      material.colorSpace,
    );
    const derived = derive(schema);
    this.schema = schema;
    this.values = values;
    this.fields = [...derived.textureFieldNames];
    this.lit = materialUsesLitSceneInputs(runtime.shaderRegistry, shaderId);
    const emptyLit = schema.length === 0 && this.lit;
    this.userRegion = emptyLit ? [] : buildPbrMaterialUserRegionEntries(schema, [], [], this.lit);
    if (!emptyLit) {
      this.payload = new Uint8Array(Math.max(16, derived.uboLayout.totalBytes));
      writePreparedMaterialUbo(
        this.payload,
        schema,
        values as Readonly<Record<string, number | readonly number[]>>,
      );
    }
  }

  private resolveTextures(): Array<{ sampler: Sampler; view: TextureView }> {
    const { runtime, pipelineState, world, material, shaderId, schema, values } = this;
    const textureMask = materialStandardTextureMask(material.parameters, shaderId, values);
    return this.fields.map((slot) => {
      const field = isStandardPbrMaterialShader(shaderId)
        ? standardInputField(slot, textureMask, values.displacementMode)
        : slot;
      const value = values[field];
      const texVal = materialTextureValue(value);
      const sHandle =
        texVal?.sampler === undefined
          ? undefined
          : preparedHandle(world, texVal.sampler, 'sampler');
      const sampler =
        (sHandle === undefined
          ? undefined
          : residentSampler(world, runtime.gpuStore, runtime, sHandle, false)) ??
        pipelineState.defaultSampler;
      let view = defaultViewForUserRegionField(field, pipelineState, schema);
      const tex = preparedHandle(world, materialTextureRef(value), 'texture', 'gpu-texture');
      if (tex !== undefined) {
        view = residentTextureView(world, runtime.gpuStore, runtime, tex) ?? view;
        this.textureHandles.add(tex);
      }
      return { sampler, view };
    });
  }

  private buildUserEntries(textures: readonly { sampler: Sampler; view: TextureView }[]) {
    const entries: BindGroupEntry[] = [];
    let ti = 0;
    for (let i = 0; i < this.userRegion.length; i++) {
      const expected = this.userRegion[i];
      if (expected?.buffer?.type === 'uniform' && this.payload !== undefined)
        entries.push(
          bgBuf(expected.binding, MATERIAL_UBO_PLACEHOLDER, undefined, this.payload.byteLength),
        );
      else if (
        expected?.sampler?.type === 'filtering' &&
        this.userRegion[i + 1]?.texture !== undefined &&
        textures[ti] !== undefined
      )
        entries.push(bgSamp(expected.binding, (textures[ti] as { sampler: Sampler }).sampler));
      else if (expected?.texture !== undefined && textures[ti] !== undefined)
        entries.push(bgView(expected.binding, (textures[ti++] as { view: TextureView }).view));
      else return err(new Error('prepared material schema contains unsupported binding kinds'));
    }
    return ok(entries);
  }

  private buildEntries() {
    const userRes = this.buildUserEntries(this.resolveTextures());
    if (!userRes.ok) return userRes;
    const { runtime, pipelineState, shaderId, schema, fields, layout } = this;
    const fallback = pipelineState.skylightFallback;
    if (fallback === null)
      return err(new Error('prepared material skylight fallback is unavailable'));
    const sky = this.skylight ?? skylightBindGroupResources(fallback);
    let complete: MaterialBindingEntry[];
    if (this.lit) {
      complete = assembleLitMaterialEntries(
        userRes.value,
        sky,
        derive(schema).userRegionBindingEnd,
      );
    } else {
      const bindings = sharedMaterialBindingDeclarations(runtime.shaderRegistry, shaderId);
      const transmission =
        transmissionBackdropAvailable(this.device.limits.maxSampledTexturesPerShaderStage) ||
        programDeclaresTransmissionBackdrop(bindings, 1 + fields.length * 2);
      const omitted = omittedStandardMaterialBindings(
        fields,
        transmission,
        isStandardPbrMaterialShader(shaderId),
        isCanonicalStandardPbrMaterialShader(shaderId),
        bindings,
      );
      const standard = assembleMaterialWithSkylightEntries(
        userRes.value,
        sky,
        transmission ? undefined : null,
      );
      complete =
        layout === pipelineState.materialBindGroupLayout
          ? standard
          : standard.filter((e) => !omitted.has(e.binding));
    }
    complete = complete.map((e) =>
      typeof e !== 'number' &&
      e.resource.kind === 'buffer' &&
      e.resource.value.buffer === MATERIAL_UBO_PLACEHOLDER
        ? e.binding
        : e,
    );
    if (!this.lit) {
      const extraErr = appendStandardMaterialExtras(
        complete,
        runtime,
        shaderId,
        materialUsesDirectDfgLut(schema),
        this.device.caps.storageBuffer
          ? meshSsboBufferBinding(pipelineState.meshStorageBuffer, 0).buffer
          : undefined,
      );
      if (extraErr !== undefined) return extraErr;
    }
    return ok(projectMaterialLayoutEntries(layout, complete));
  }

  run() {
    const built = this.buildEntries();
    if (!built.ok) return built;
    const entries = built.value;
    const { device, generation, world, layout, payload, scope } = this;
    const previous = scope?.find(
      (row) =>
        row.device === device &&
        row.generation === generation &&
        row.world === world &&
        row.layout === layout &&
        samePayload(row.payload, payload) &&
        row.entries.length === entries.length &&
        row.entries.every(
          (e, i) =>
            entries[i] !== undefined && sameBindingEntry(e, entries[i] as MaterialBindingEntry),
        ),
    );
    if (previous !== undefined && scope !== undefined)
      return ok(acquireMaterialBinding(scope, previous));
    let buffer: Buffer | undefined;
    if (payload !== undefined) {
      const created = device.createBuffer({
        label: `prepared-material:${this.handle}`,
        size: payload.byteLength,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });
      if (!created.ok) return created;
      buffer = created.value;
      const written = device.queue.writeBuffer(buffer, 0, payload);
      if (!written.ok) {
        device.destroyBuffer(buffer);
        return written;
      }
    }
    const actualEntries = entries.flatMap((entry) =>
      typeof entry !== 'number'
        ? [entry]
        : buffer !== undefined
          ? [bgBuf(entry, buffer, undefined, payload?.byteLength)]
          : [],
    );
    const group = device.createBindGroup({ layout, entries: actualEntries });
    if (!group.ok) {
      if (buffer !== undefined) device.destroyBuffer(buffer);
      return group;
    }
    if (scope === undefined)
      return buffer === undefined
        ? group
        : ok({
            handle: group.value,
            dynamicOffsets: [0],
            release: () => device.destroyBuffer(buffer),
          });
    const { sourceWorld, sourceAssets, runtime } = this;
    const row: PreparedMaterialBindingRow = {
      device,
      generation,
      world,
      sourceWorld,
      sourceAssets,
      scopeLease:
        sourceAssets === undefined ? undefined : runtime.gpuStore.retainMaterialScope(world),
      textures:
        sourceAssets === undefined
          ? []
          : [...this.textureHandles].flatMap((h) => {
              const lease = runtime.gpuStore.retainTextureResidency(h, world);
              return lease === undefined ? [] : [lease];
            }),
      layout,
      payload,
      entries,
      handle: group.value,
      buffer,
      references: 0,
      current: false,
    };
    scope.push(row);
    return ok(acquireMaterialBinding(scope, row));
  }
}

export function preparedMaterialBindings(
  runtime: RenderSystemInternals,
  sourceScope: RenderResourceScope,
  materialShaderId: string,
  handle: number,
  layout: BindGroupLayout,
  skylightResources?: SkylightBindGroupResources,
  scope?: PreparedMaterialBindingsScope,
  revision?: number,
  sourceAssets?: MaterialSourceSnapshot,
  resolveVersion?: (handle: number, revision: number) => Asset | undefined,
) {
  const world =
    sourceScope === undefined
      ? undefined
      : materialSourceScope(sourceScope, sourceAssets, resolveVersion);
  const pipelineState = recordContext(runtime).getPipelineState();
  if (world === undefined) return unavailablePreparedMaterial('source-world-unavailable', handle);
  if (!Number.isSafeInteger(handle) || handle <= 0)
    return unavailablePreparedMaterial('asset-handle-invalid', handle);
  if (pipelineState === null)
    return unavailablePreparedMaterial('pipeline-state-unavailable', handle);
  const resolved = world.resolveAsset<MaterialAsset>(handle, revision);
  if (!resolved.ok) return resolved;
  const material = resolved.value;
  if (material.kind !== 'material') {
    const label =
      typeof material.kind === 'string'
        ? (material.kind as string).slice(0, 24)
        : typeof material.kind;
    return unavailablePreparedMaterial(`asset-kind-mismatch:${label}`, handle);
  }
  return new PreparedMaterialAssembler(
    runtime,
    pipelineState,
    world,
    sourceScope,
    sourceAssets,
    material,
    materialShaderId,
    handle,
    layout,
    skylightResources,
    scope,
  ).run();
}

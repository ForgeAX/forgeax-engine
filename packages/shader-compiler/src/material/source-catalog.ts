import type { MaterialError, Result } from '@forgeax/engine-types';
import { createMaterialError, err, ok } from '@forgeax/engine-types';
import { shaderModuleId } from '../module-path.js';

export interface MaterialSourceInput {
  readonly source: string;
  readonly path: string;
  readonly virtual?: boolean;
}

export interface MaterialSourceRecord extends MaterialSourceInput {
  readonly moduleId: string;
  readonly provenance: 'engine' | 'project';
  readonly slots: readonly string[];
}

export interface MaterialSourceCatalogInput {
  readonly roots?: readonly string[];
  readonly engine: readonly MaterialSourceInput[];
  readonly project: readonly MaterialSourceInput[];
}

const SLOT_RE = /^\s*#pragma\s+material_slot\s+([A-Za-z0-9_-]+)\s*$/gm;

function slotsOf(source: string): readonly string[] {
  if (!source.includes('material_slot')) return [];
  return Array.from(source.matchAll(SLOT_RE), (match) => match[1] ?? '').sort();
}

function slotError(source: string, slot: string, module: string): MaterialError {
  return createMaterialError('shader-module-not-found', {
    code: 'shader-module-not-found',
    module: `${source}::${slot}=${module}`,
    source,
  });
}

function namespaceOf(moduleId: string): string {
  return moduleId.split('::')[0] ?? moduleId;
}

function missingModule(
  moduleId: string,
  source: string,
): Result<MaterialSourceRecord, MaterialError> {
  return err(
    createMaterialError('shader-module-not-found', {
      code: 'shader-module-not-found',
      module: moduleId,
      source,
    }),
  );
}

function duplicateModule(moduleId: string, sources: readonly string[]): MaterialError {
  return createMaterialError('shader-module-id-duplicate', {
    code: 'shader-module-id-duplicate',
    module: moduleId,
    sources,
  });
}

function moduleIdError(
  code: 'shader-module-id-missing' | 'shader-module-namespace-reserved',
  source: MaterialSourceInput,
  moduleId?: string,
): MaterialError {
  if (code === 'shader-module-id-missing') {
    return createMaterialError(code, { code, source: source.path });
  }
  const namespace = namespaceOf(moduleId ?? '');
  return createMaterialError(code, { code, module: moduleId ?? '', namespace });
}

export class MaterialSourceCatalog {
  #modules: Map<string, MaterialSourceRecord>;
  #additional?: readonly [string, MaterialSourceRecord];
  readonly roots: readonly string[];

  constructor(records: readonly MaterialSourceRecord[], roots: readonly string[] = []) {
    this.#modules = new Map();
    for (const record of records) this.#modules.set(record.moduleId, record);
    this.roots = [...roots];
  }

  static build(input: MaterialSourceCatalogInput): Result<MaterialSourceCatalog, MaterialError> {
    const catalog = new MaterialSourceCatalog([], input.roots);
    let duplicates: Map<string, string[]> | undefined;
    for (const provenance of ['engine', 'project'] as const) {
      for (const source of input[provenance]) {
        const moduleId = shaderModuleId(source.source);
        if (moduleId === undefined) return err(moduleIdError('shader-module-id-missing', source));
        if (provenance === 'project' && moduleId.startsWith('forgeax_'))
          return err(moduleIdError('shader-module-namespace-reserved', source, moduleId));
        const previous = catalog.#modules.get(moduleId);
        if (previous === undefined) {
          catalog.#modules.set(moduleId, {
            ...source,
            moduleId,
            provenance,
            slots: slotsOf(source.source),
          });
        } else {
          duplicates ??= new Map();
          const paths = duplicates.get(moduleId);
          if (paths === undefined) duplicates.set(moduleId, [previous.path, source.path]);
          else paths.push(source.path);
        }
      }
    }
    // Report the first declared conflicting module, including every conflicting source.
    if (duplicates !== undefined) {
      for (const id of catalog.#modules.keys()) {
        const paths = duplicates.get(id);
        if (paths !== undefined) return err(duplicateModule(id, paths));
      }
    }
    return ok(catalog);
  }

  /** Add a generated module without copying its admitted source library on each cook. */
  withGeneratedSource(
    moduleId: string,
    generate: () => Omit<MaterialSourceRecord, 'moduleId'>,
  ): MaterialSourceCatalog | undefined {
    if (this.lookup(moduleId) !== undefined) return undefined;
    const result = new MaterialSourceCatalog([], this.roots);
    if (this.#additional === undefined) result.#modules = this.#modules;
    else result.#modules = new Map(this.#modules).set(...this.#additional);
    result.#additional = [moduleId, { ...generate(), moduleId }];
    return result;
  }

  private lookup(moduleId: string) {
    return this.#additional?.[0] === moduleId ? this.#additional[1] : this.#modules.get(moduleId);
  }

  get(moduleId: string): Result<MaterialSourceRecord, MaterialError> {
    return this.resolve(moduleId, moduleId);
  }

  resolve(moduleId: string, source: string): Result<MaterialSourceRecord, MaterialError> {
    const record = this.lookup(moduleId);
    if (record !== undefined) return ok(record);
    return missingModule(moduleId, source);
  }

  resolveSlot(
    sourceModuleId: string,
    slotName: string,
    moduleId: string,
  ): Result<MaterialSourceRecord, MaterialError> {
    const source = this.lookup(sourceModuleId);
    if (source === undefined) return missingModule(sourceModuleId, sourceModuleId);
    if (!source.slots.includes(slotName)) {
      return err(slotError(sourceModuleId, slotName, moduleId));
    }
    const selected = this.lookup(moduleId);
    if (selected === undefined) return missingModule(moduleId, sourceModuleId);
    if (!source.source.includes(`forgeax_material::slot::${slotName}`)) {
      return err(slotError(sourceModuleId, slotName, moduleId));
    }
    return ok(selected);
  }

  resolveSurfaceSlot(
    material: string,
    pass: string,
    sourceModuleId: string,
    moduleId: string | undefined,
  ): Result<MaterialSourceRecord, MaterialError> {
    const source = this.lookup(sourceModuleId);
    if (source === undefined || !source.slots.includes('surface')) {
      return err(
        createMaterialError('material-surface-slot-missing', {
          code: 'material-surface-slot-missing',
          material,
          pass,
          source: source?.path ?? sourceModuleId,
          slot: 'surface',
          action: 'add-surface-slot',
        }),
      );
    }
    const selectedId =
      moduleId ??
      (sourceModuleId === 'forgeax::default-shadow-caster'
        ? 'forgeax_material::opaque_surface'
        : sourceModuleId === 'forgeax::single-layer-medium'
          ? 'forgeax_material::default_single_layer_medium_surface'
          : sourceModuleId === 'forgeax::single-layer-water'
            ? 'forgeax_material::default_single_layer_water_surface'
            : 'forgeax_material::default_standard_surface');
    const selected = this.lookup(selectedId);
    if (selected === undefined) {
      return err(
        createMaterialError('material-surface-slot-missing', {
          code: 'material-surface-slot-missing',
          material,
          pass,
          source: selectedId,
          slot: 'surface',
          action: 'add-surface-slot',
        }),
      );
    }
    if (!source.source.includes('forgeax_material::slot::surface')) {
      return err(
        createMaterialError('material-surface-slot-missing', {
          code: 'material-surface-slot-missing',
          material,
          pass,
          source: source.path,
          slot: 'surface',
          action: 'add-surface-slot',
        }),
      );
    }
    return ok(selected);
  }

  entries(): readonly MaterialSourceRecord[] {
    const entries = [...this.#modules.values()];
    if (this.#additional !== undefined) entries.push(this.#additional[1]);
    return entries;
  }
}

export function buildMaterialSourceCatalog(
  input: MaterialSourceCatalogInput,
): Result<MaterialSourceCatalog, MaterialError> {
  return MaterialSourceCatalog.build(input);
}

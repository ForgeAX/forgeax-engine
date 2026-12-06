import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  validMaterialRasterSourceInputs,
  validMaterialRasterSourceSelection,
} from '@forgeax/engine-pack/material-cook';
import {
  type MaterialRuntimeArtifact,
  type MaterialShaderEntry,
  type MaterialShaderSourceEntry,
  materialArtifactConflict,
  ShaderRegistry,
} from '@forgeax/engine-shader';
import type { MaterialRasterSourceInputs } from '@forgeax/engine-types';
import type { MaterialSnapshot } from '../render-system-extract';
import { type RenderPublication, RenderPublicationError } from './contract';

/** The same complete program closure feeds scene publication and candidate preparation. */
export function publicationMaterialProgramKeys(material: MaterialSnapshot): ReadonlySet<string> {
  return new Set([
    ...Object.values(material.materialProgramKeys ?? {}),
    ...Object.values(material.materialSurfacePrograms ?? {}).map((program) => program.programKey),
    ...Object.values(material.materialSceneIndexProgramKeys ?? {}).map(
      (program) => program.specializationKey,
    ),
    ...(material.materialShaderId === undefined || material.materialShaderId.startsWith('forgeax::')
      ? []
      : [material.materialShaderId]),
  ]);
}

function sameSchemaValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  if (
    !Array.isArray(left) &&
    (Object.getPrototypeOf(left) !== Object.prototype ||
      Object.getPrototypeOf(right) !== Object.prototype)
  )
    return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      sameSchemaValue(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      ),
  );
}

/** Collect the immutable producer closure for candidate rows before sending them. */
export function captureLevelMaterialPrograms(
  assets: AssetRegistry,
  rows: readonly import('../render-system-extract').RenderableSnapshot[],
  acknowledged: (key: string) => boolean,
): RenderPublication['programs'] {
  const programs = new Map<string, RenderPublication['programs'][number]>();
  const materials = new Set<MaterialSnapshot>();
  const capture = (key: string): void => {
    if (programs.has(key) || acknowledged(key)) return;
    const program = capturePublicationProgram(assets, key);
    programs.set(key, program);
    for (const reference of program.shader.variantReferences ?? []) capture(reference.identifier);
  };
  for (const row of rows) {
    for (const resource of [...row.materials, ...(row.materialOverrides ?? [])]) {
      const material = resource?.snapshot;
      if (material === undefined || materials.has(material)) continue;
      materials.add(material);
      for (const key of publicationMaterialProgramKeys(material)) capture(key);
    }
  }
  return [...programs.values()];
}

/** Capture one immutable program from its native declaration; callers traverse its family closure. */
export function capturePublicationProgram(
  assets: AssetRegistry,
  key: string,
): RenderPublication['programs'][number] {
  const declaration = assets.shaderRegistry.materialArtifactDeclaration(key);
  const recipe = assets.shaderRegistry.materialArtifactSourceRecipe(key);
  if (recipe !== undefined && declaration?.kind === 'source') {
    const { kind: _kind, ...metadata } = declaration;
    return { key, shader: { sourceEncoding: 'raster-source', ...metadata }, recipe };
  }
  if (recipe !== undefined && declaration?.kind === 'ready') {
    const { paramSchema, receipt, variantReferences, program } = declaration.entry;
    return {
      key,
      shader: {
        sourceEncoding: 'raster-source',
        paramSchema,
        ...(receipt === undefined ? {} : { receipt }),
        ...(variantReferences === undefined ? {} : { variantReferences }),
        ...(program.entryPoints === undefined ? {} : { entryPoints: program.entryPoints }),
        ...(program.forwardFog === undefined ? {} : { forwardFog: program.forwardFog }),
      },
      recipe,
    };
  }
  const artifact = assets.getMaterialArtifact(key);
  if (declaration?.kind === 'bytes' && artifact?.digest !== undefined) {
    const { kind: _kind, ...metadata } = declaration;
    assets.shaderRegistry
      .validateMaterialArtifactBytes(key, {
        ...metadata,
        bytes: artifact.bytes,
        digest: artifact.digest,
      })
      .unwrap();
    return { key, shader: { sourceEncoding: 'utf8', ...metadata }, artifact };
  }
  const entry = assets.shaderRegistry.findMaterialArtifact(key).unwrap();
  return {
    key,
    shader: {
      // A local candidate can keep its source lazy until publication actually serializes it.
      get source() {
        return entry.source;
      },
      ...(entry.variantReferences === undefined
        ? {}
        : { variantReferences: entry.variantReferences }),
      ...(entry.program.entryPoints === undefined
        ? {}
        : { entryPoints: entry.program.entryPoints }),
      paramSchema: entry.paramSchema,
      ...(entry.receipt === undefined ? {} : { receipt: entry.receipt }),
    },
    ...(artifact === undefined ? {} : { artifact }),
  };
}

function shapeError(subject: string): never {
  throw new RenderPublicationError({ reason: 'shape', subject });
}

/** Validate direct-source publication without changing its eager admission route. */
function publicationSourceEntry(
  registry: ShaderRegistry,
  key: string,
  shader: MaterialShaderEntry,
): MaterialShaderEntry | undefined {
  const previous = registry.findMaterialArtifact(key);
  if (
    previous.ok &&
    (previous.value.source !== shader.source ||
      !sameSchemaValue(previous.value.paramSchema, shader.paramSchema) ||
      !sameSchemaValue(previous.value.variantReferences, shader.variantReferences) ||
      !sameSchemaValue(previous.value.receipt, shader.receipt) ||
      !sameSchemaValue(
        previous.value.program.entryPoints,
        shader.entryPoints ?? shader.receipt?.entryPoints,
      ))
  )
    shapeError(`conflicting immutable shader ${key}`);
  return previous.ok ? undefined : shader;
}

type PublishedSourceProgram = Extract<RenderPublication['programs'][number], { recipe: unknown }>;

function publicationRasterSourceEntry(
  assets: AssetRegistry,
  row: PublishedSourceProgram,
  sourceInputs: WeakMap<MaterialRasterSourceInputs, MaterialRasterSourceInputs>,
): MaterialShaderSourceEntry | undefined {
  if (row.shader.sourceEncoding !== 'raster-source' || row.artifact !== undefined)
    shapeError('invalid raster source backing');
  let inputs = sourceInputs.get(row.recipe?.inputs);
  if (inputs === undefined && validMaterialRasterSourceInputs(row.recipe?.inputs)) {
    inputs = structuredClone(row.recipe.inputs);
    sourceInputs.set(row.recipe.inputs, inputs);
  }
  if (inputs === undefined || !validMaterialRasterSourceSelection(row.recipe?.selection, inputs))
    shapeError(`invalid raster source for ${row.key}`);
  const recipe = { inputs, selection: structuredClone(row.recipe.selection) };
  const { sourceEncoding: _encoding, ...shader } = row.shader;
  const entry = {
    ...shader,
    recipe,
    digest: recipe.selection.artifactDigest,
    prepare: () => assets.prepareMaterialSourceProgram(recipe),
  };
  const accepted = assets.shaderRegistry.validateMaterialArtifactSource(row.key, entry);
  if (!accepted.ok) shapeError(`conflicting immutable shader ${row.key}`);
  return accepted.value ? undefined : entry;
}

/** Admit immutable producer artifacts before the full Renderer prepares their pipelines. */
export function installPublicationPrograms(
  assets: AssetRegistry,
  programs: RenderPublication['programs'],
): void {
  if (programs.length === 0) return;
  const added: MaterialRuntimeArtifact[] = [];
  let shaders: ShaderRegistry | undefined;
  const ensureShaders = () => (shaders ??= new ShaderRegistry({ manifestUrl: undefined }));
  const keys = new Set<string>();
  const sourceInputs = new WeakMap<MaterialRasterSourceInputs, MaterialRasterSourceInputs>();
  const stageShader = (row: RenderPublication['programs'][number]) => {
    if ('recipe' in row) {
      const source = publicationRasterSourceEntry(assets, row, sourceInputs);
      if (source !== undefined) ensureShaders().installMaterialArtifactSource(row.key, source);
    } else if ('sourceEncoding' in row.shader) {
      if (row.shader.sourceEncoding !== 'utf8' || row.artifact?.digest === undefined)
        shapeError('byte shader publication requires its complete artifact');
      const evidence = { ...row.shader, bytes: row.artifact.bytes, digest: row.artifact.digest };
      const accepted = assets.shaderRegistry.validateMaterialArtifactBytes(row.key, evidence);
      if (!accepted.ok) shapeError(`conflicting immutable shader ${row.key}`);
      if (!accepted.value) ensureShaders().installMaterialArtifactBytes(row.key, evidence);
    } else {
      const source = publicationSourceEntry(assets.shaderRegistry, row.key, row.shader);
      if (source !== undefined)
        ensureShaders().installMaterialArtifact(row.key, source, assets.shaderRegistry);
    }
  };
  for (const row of programs) {
    if (keys.has(row.key) || (row.artifact !== undefined && row.artifact.key !== row.key))
      shapeError('duplicate or mismatched program key');
    keys.add(row.key);
    if (row.artifact !== undefined) {
      const existing = assets.getMaterialArtifact(row.key);
      if (existing === undefined) added.push(row.artifact);
      else {
        const conflict = materialArtifactConflict(existing, row.artifact);
        if (conflict !== undefined) throw conflict;
      }
    }
    stageShader(row);
  }
  if (shaders !== undefined) assets.shaderRegistry.installMaterialArtifactsFrom(shaders);
  for (const artifact of added) assets.materialArtifactRegistry.register(artifact).unwrap();
  assets.adoptReceivedMaterialPrograms(keys);
}

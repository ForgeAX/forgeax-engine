// Custom Three.js PhysicalLightingModel / LightingModel stage compiler for DirectNodeSurface.

import type { Kernel4BglCustomVarying } from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import {
  type BufferGeometry,
  type Material,
  Mesh,
  type PerspectiveCamera,
  type Scene,
  Vector3,
} from 'three/src/Three.Core.js';
import {
  Fn,
  outputStruct,
  diffuseColor as tslDiffuseColor,
  metalness as tslMetalness,
  property as tslProperty,
  roughness as tslRoughness,
  uniform as tslUniform,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import {
  applyIdentRewrites,
  buildFragmentEvalFunction,
  buildUniformLoaders,
  type DirectNodeSurfaceTextureBinding,
  extractDeclarations,
  filterSurfaceUpdateNodes,
  LOADER_PLACEHOLDER,
  type MaterialUniformSource,
  mapDirectVertexInputExpr,
  type SharedVaryingResolver,
  SLOT_TEXTURE_IDENTS,
  type TrackedVaryingNodeInfo,
  trackBuilderVaryingNodes,
} from './direct-node-surface';
import { copyBaseMaterialProps, detectCustomMaterialHooks } from './direct-node-surface-slots';
import {
  createConcreteWgslNodeBuilder,
  type ThreeBindGroupLike,
  type ThreeBindingLike,
  type ThreeWgslBuilderHost,
} from './direct-tsl-wgsl-host';

export interface CompiledCustomLightingModel {
  readonly helperWgsl: string;
  readonly fsDirectLightingPreLoopWgsl?: string | undefined;
  readonly fsDirectLightingDeltaWgsl?: string | undefined;
  readonly fsIndirectLightingWgsl?: string | undefined;
  readonly fsFinishLightingWgsl?: string | undefined;
  readonly extraVec4Count: number;
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly updateNodes: readonly unknown[];
  readonly extraUsedNodes: ReadonlySet<object>;
  readonly usesCamera: boolean;
  readonly usesFrameTime: boolean;
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly needsViewDir: boolean;
  readonly hasDerivativeDiag: boolean;
}

function buildLightingStageTextureRewrites(
  stageFs: string,
  stageBindGroups: readonly ThreeBindGroupLike[],
  mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[],
  material: Material,
): readonly (readonly [string, string])[] {
  const rewrites: [string, string][] = [];
  const mainMatRec = material as unknown as Record<string, unknown>;
  const wgslIdentForSlot = (slot: number): string =>
    slot < 5 ? (SLOT_TEXTURE_IDENTS[slot] as string) : `t_tsl_${slot}`;
  const findExistingTexIdent = (tex: unknown): string | undefined => {
    if (tex == null || typeof tex !== 'object') return undefined;
    for (let i = 0; i < mainTextureBindings.length; i++) {
      const tb = mainTextureBindings[i] as DirectNodeSurfaceTextureBinding;
      if (tb.texture === tex || tb.textureNode?.value === tex) return wgslIdentForSlot(tb.slot);
    }
    if (tex === mainMatRec.map) return 't_albedo';
    if (tex === mainMatRec.normalMap) return 't_normal';
    if (tex === mainMatRec.roughnessMap || tex === mainMatRec.metalnessMap) {
      return 't_metallic_roughness';
    }
    if (tex === mainMatRec.emissiveMap) return 't_emissive';
    if (tex === mainMatRec.aoMap) return 't_occlusion';
    return undefined;
  };
  const declRe =
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const m of stageFs.matchAll(declRe)) {
    const raw = stageBindGroups[Number(m[2])]?.bindings[Number(m[1])];
    if (raw === undefined) continue;
    const varName = m[3] as string;
    const wgslDeclType = m[4] as string;
    if (wgslDeclType === 'sampler') {
      rewrites.push([varName, 's_albedo']);
    } else if (wgslDeclType === 'sampler_comparison') {
      rewrites.push([varName, 's_tsl_cmp']);
    } else if (wgslDeclType.startsWith('texture_')) {
      const texVal = raw.texture ?? (raw.textureNode as { value?: unknown } | undefined)?.value;
      const targetIdent = findExistingTexIdent(texVal);
      if (targetIdent === undefined) {
        throw new Error(`custom lightingModel references unbound texture (${varName})`);
      }
      rewrites.push([varName, targetIdent]);
    }
  }
  return rewrites;
}

function compileLightingModelStage(params: {
  readonly prefix: string;
  readonly fnName: string;
  readonly outStructName: string;
  readonly fragmentNode: unknown;
  readonly normalViewNode: unknown;
  readonly sentinelParams: readonly {
    readonly node: object;
    readonly paramName: string;
    readonly wgslType: string;
    readonly argExpr: string;
  }[];
  readonly material: Material;
  readonly host: ThreeWgslBuilderHost;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly compileGeo: BufferGeometry;
  readonly mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly mainExtraVaryings: Kernel4BglCustomVarying[];
  readonly mainDeclaredVaryings: ReadonlyMap<
    string,
    { readonly type: string; readonly rhs?: string | undefined }
  >;
  readonly mainVaryings: TrackedVaryingNodeInfo;
  readonly directVaryingExprs: Map<string, string>;
  readonly initialCursorVec4: number;
}): {
  readonly helperWgsl: string;
  readonly callExpr: string;
  readonly extraVec4Count: number;
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly updateNodes: readonly unknown[];
  readonly extraUsedNodes: ReadonlySet<object>;
  readonly usesCamera: boolean;
  readonly usesFrameTime: boolean;
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly needsViewDir: boolean;
  readonly hasDerivativeDiag: boolean;
} {
  const { prefix, fnName, outStructName, material, host, scene, camera, compileGeo } = params;
  const stageMat = new MeshBasicNodeMaterial();
  copyBaseMaterialProps(material, stageMat);
  (stageMat as unknown as { setupNormal: () => unknown }).setupNormal = () => params.normalViewNode;
  (stageMat as unknown as { fragmentNode: unknown }).fragmentNode = params.fragmentNode;
  const stageMesh = new Mesh(compileGeo, stageMat);
  const stageBuilder = createConcreteWgslNodeBuilder(stageMesh, host.renderer);
  const stageVaryings = trackBuilderVaryingNodes(stageBuilder);
  stageBuilder.scene = scene as never;
  stageBuilder.camera = camera as never;
  stageBuilder.build();
  const stageVs = stageBuilder.vertexShader;
  const stageFs = stageBuilder.fragmentShader;
  if (typeof stageFs !== 'string' || stageFs.length === 0) {
    throw new Error(`custom lightingModel stage ${prefix} produced empty fragmentShader`);
  }
  const stageBindGroups = stageBuilder.getBindings() as unknown as readonly ThreeBindGroupLike[];
  const stageDecls = extractDeclarations(stageVs, stageFs);
  const identRewrites: (readonly [string, string])[] = [
    ...buildLightingStageTextureRewrites(
      stageFs,
      stageBindGroups,
      params.mainTextureBindings,
      material,
    ),
    ['ForgeaxTslOut', outStructName],
  ];
  const renamedStructs = new Map<string, string>();
  for (const [sName, sDef] of stageDecls.structs) {
    const mappedName = sName === 'ForgeaxTslOut' ? outStructName : `${prefix}${sName}`;
    if (sName !== 'ForgeaxTslOut') identRewrites.push([sName, mappedName]);
    renamedStructs.set(mappedName, sDef);
  }
  for (const pvName of stageDecls.privVars.keys()) {
    identRewrites.push([pvName, `${prefix}${pvName}`]);
  }
  for (const fnKey of stageDecls.helperFns.keys()) {
    identRewrites.push([fnKey, `${prefix}${fnKey}`]);
  }
  for (let gi = 0; gi < stageBindGroups.length; gi++) {
    const bg = stageBindGroups[gi] as ThreeBindGroupLike;
    for (let bi = 0; bi < bg.bindings.length; bi++) {
      const raw = bg.bindings[bi] as ThreeBindingLike;
      if (raw.isUniformsGroup === true && typeof raw.name === 'string' && raw.name.length > 0) {
        identRewrites.push([raw.name, `${prefix}${raw.name}`]);
      }
    }
  }

  const ensureMainVarying = (
    name: string,
    type: string,
    interpRaw: string | undefined,
  ): string | undefined => {
    for (let i = 0; i < params.mainExtraVaryings.length; i++) {
      const existing = params.mainExtraVaryings[i] as Kernel4BglCustomVarying;
      if (existing.name === name) return existing.type === type ? `in.${name}` : undefined;
    }
    if (params.mainExtraVaryings.length >= 16) return undefined;
    const needsFlat =
      interpRaw !== undefined ||
      type === 'u32' ||
      type === 'i32' ||
      type.includes('<u32>') ||
      type.includes('<i32>');
    params.mainExtraVaryings.push({
      name,
      type,
      ...(needsFlat ? { interpolate: interpRaw ?? 'flat' } : {}),
    });
    return `in.${name}`;
  };
  const resolveVaryingByIdentity = (
    pName: string,
    pType: string,
    interpRaw: string | undefined,
  ): string | undefined => {
    const stageEntry = stageVaryings.byName.get(pName);
    if (stageEntry !== undefined) {
      const matchedName =
        params.mainVaryings.byNode.get(stageEntry.node) ??
        (stageEntry.innerNode !== undefined
          ? params.mainVaryings.byInnerNode.get(stageEntry.innerNode)
          : undefined);
      if (matchedName !== undefined) {
        const mainInfo = params.mainDeclaredVaryings.get(matchedName);
        if (mainInfo !== undefined && mainInfo.type === pType) {
          return ensureMainVarying(matchedName, mainInfo.type, interpRaw);
        }
      }
    }
    for (let i = 0; i < params.mainExtraVaryings.length; i++) {
      const v = params.mainExtraVaryings[i] as Kernel4BglCustomVarying;
      if (v.name === pName && v.type === pType) return `in.${v.name}`;
    }
    const declDirect = params.mainDeclaredVaryings.get(pName);
    if (declDirect !== undefined && declDirect.type === pType) {
      return ensureMainVarying(pName, pType, interpRaw);
    }
    return undefined;
  };
  const resolveVaryingByRhs = (
    stageRhs: string,
    pType: string,
    interpRaw: string | undefined,
  ): string | undefined => {
    for (const [mName, info] of params.mainDeclaredVaryings) {
      if (info.rhs === stageRhs && info.type === pType) {
        return ensureMainVarying(mName, info.type, interpRaw);
      }
    }
    const swzMatch = /^(\w+)\.([xyzwrgba]{1,4})$/.exec(stageRhs);
    if (swzMatch === null) return undefined;
    const baseExpr = swzMatch[1] as string;
    const swz = swzMatch[2] as string;
    for (const [mName, info] of params.mainDeclaredVaryings) {
      if (info.rhs === baseExpr && info.type.startsWith('vec')) {
        const ref = ensureMainVarying(mName, info.type, undefined);
        if (ref !== undefined) return `${ref}.${swz}`;
      }
    }
    return undefined;
  };
  const resolveDirectVertexVarying = (
    stageRhs: string,
    pType: string,
    interpRaw: string | undefined,
    sVs: string,
  ): string | undefined => {
    const directExpr = mapDirectVertexInputExpr(stageRhs, sVs);
    if (directExpr === undefined) return undefined;
    for (const [existingName, existingExpr] of params.directVaryingExprs) {
      if (existingExpr === directExpr) {
        const existingRef = ensureMainVarying(existingName, pType, interpRaw);
        if (existingRef !== undefined) return existingRef;
      }
    }
    const directName = `v_tsl_lm_${params.directVaryingExprs.size}`;
    const ref = ensureMainVarying(directName, pType, interpRaw);
    if (ref !== undefined) {
      params.directVaryingExprs.set(directName, directExpr);
      return ref;
    }
    return undefined;
  };
  const sharedVaryingResolver: SharedVaryingResolver = (pName, pType, interpRaw, sVs) => {
    const byId = resolveVaryingByIdentity(pName, pType, interpRaw);
    if (byId !== undefined) return byId;
    const stageRhs = new RegExp(`varyings\\.${pName}\\s*=\\s*([^;]+);`).exec(sVs)?.[1]?.trim();
    if (stageRhs === undefined) return undefined;
    return (
      resolveVaryingByRhs(stageRhs, pType, interpRaw) ??
      resolveDirectVertexVarying(stageRhs, pType, interpRaw, sVs)
    );
  };
  const fragEvalRaw = buildFragmentEvalFunction(
    stageFs,
    stageVs,
    LOADER_PLACEHOLDER,
    identRewrites,
    fnName,
    outStructName,
    sharedVaryingResolver,
  );
  if (fragEvalRaw.extraVaryings.length > 0) {
    throw new Error(
      `custom lightingModel stage ${prefix} requires unsupported varying (${fragEvalRaw.extraVaryings[0]?.name})`,
    );
  }

  const sentinelExprByNode = new Map<object, string>();
  for (const sp of params.sentinelParams) {
    sentinelExprByNode.set(sp.node, sp.paramName);
  }

  const prefixedFs = applyIdentRewrites(stageFs, identRewrites);
  const prefixedVs = applyIdentRewrites(stageVs, identRewrites);
  const rewrittenHelperFns = Array.from(stageDecls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, identRewrites),
  );
  const stageFsCode = [fragEvalRaw.fnWgsl, ...fragEvalRaw.callArgs, ...rewrittenHelperFns].join(
    '\n',
  );
  const stageUniforms = buildUniformLoaders(
    prefixedVs,
    prefixedFs,
    stageFsCode,
    stageFsCode,
    stageBindGroups,
    stageDecls.uniformBufferDecls,
    stageBuilder.updateNodes,
    params.initialCursorVec4,
    sentinelExprByNode,
    prefix,
  );

  // Append only sentinel parameters actually referenced by `stageUniforms.fsLoaderBody`.
  const usedSentinelFormals: string[] = [];
  const usedSentinelArgs: string[] = [];
  for (const sp of params.sentinelParams) {
    if (new RegExp(`\\b${sp.paramName}\\b`).test(stageUniforms.fsLoaderBody)) {
      usedSentinelFormals.push(`${sp.paramName}: ${sp.wgslType}`);
      usedSentinelArgs.push(sp.argExpr);
    }
  }
  const combinedCallArgs = [...fragEvalRaw.callArgs, ...usedSentinelArgs];
  let finalFnWgsl = fragEvalRaw.fnWgsl.replace(LOADER_PLACEHOLDER, stageUniforms.fsLoaderBody);
  if (usedSentinelFormals.length > 0) {
    finalFnWgsl = finalFnWgsl.replace(
      new RegExp(`fn ${fnName}\\(([^)]*)\\)`),
      (_m, existing: string) => {
        const trimmed = existing.trim();
        const joined =
          trimmed.length > 0
            ? `${trimmed}, ${usedSentinelFormals.join(', ')}`
            : usedSentinelFormals.join(', ');
        return `fn ${fnName}(${joined})`;
      },
    );
  }
  const helperParts: string[] = [];
  for (const sDef of renamedStructs.values()) {
    helperParts.push(applyIdentRewrites(sDef, identRewrites));
  }
  helperParts.push(
    ...stageUniforms.privateUniformDecls.map((d) => applyIdentRewrites(d, identRewrites)),
    ...Array.from(stageDecls.privVars.values()).map((v) => applyIdentRewrites(v, identRewrites)),
    ...rewrittenHelperFns,
    finalFnWgsl,
  );
  return {
    helperWgsl: helperParts.join('\n'),
    callExpr: `${fnName}(${combinedCallArgs.join(', ')})`,
    extraVec4Count: stageUniforms.extraVec4Count,
    uniformSources: stageUniforms.uniformSources,
    updateNodes: filterSurfaceUpdateNodes(stageBuilder.updateNodes, stageUniforms),
    extraUsedNodes: stageUniforms.extraUsedNodes,
    usesCamera: stageUniforms.usesCamera,
    usesFrameTime: stageUniforms.usesFrameTime,
    needsLocalPos: fragEvalRaw.needsLocalPos,
    needsDerivTb: fragEvalRaw.needsDerivTb,
    needsViewDir: fragEvalRaw.needsViewDir,
    hasDerivativeDiag: stageDecls.hasDerivativeDiag,
  };
}

export interface CustomLightingCompileContext {
  readonly material: Material;
  readonly host: ThreeWgslBuilderHost;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly compileGeo: BufferGeometry;
  readonly mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly mainExtraVaryings: Kernel4BglCustomVarying[];
  readonly mainDeclaredVaryings: ReadonlyMap<
    string,
    { readonly type: string; readonly rhs?: string | undefined }
  >;
  readonly mainVaryings: TrackedVaryingNodeInfo;
  readonly directVaryingExprs: Map<string, string>;
  readonly initialCursorVec4: number;
  readonly ledger?: DirectCompatibilityLedger | undefined;
}

function compileCustomDirectLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pLightDir = tslUniform(new Vector3(0, 1, 0), 'vec3');
  const pLightCol = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pBaseRgb = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pMetalness = tslUniform(0.5, 'float');
  const pRoughness = tslUniform(0.5, 'float');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pLightDir as unknown as object,
      paramName: '_p_l_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(l, 0.0)).xyz)',
    },
    {
      node: pLightCol as unknown as object,
      paramName: '_p_l_col',
      wgslType: 'vec3<f32>',
      argExpr: 'radiance',
    },
    {
      node: pBaseRgb as unknown as object,
      paramName: '_p_base',
      wgslType: 'vec3<f32>',
      argExpr: 'base',
    },
    {
      node: pMetalness as unknown as object,
      paramName: '_p_metalness',
      wgslType: 'f32',
      argExpr: 'metallic',
    },
    {
      node: pRoughness as unknown as object,
      paramName: '_p_roughness',
      wgslType: 'f32',
      argExpr: 'roughness',
    },
  ] as const;
  const origDirect = physProto.direct;
  const directDeltaNode = Fn(() => {
    tslDiffuseColor.assign(vec4(pBaseRgb, 1.0));
    tslMetalness.assign(pMetalness);
    tslRoughness.assign(pRoughness);
    const directDiffuse = vec3(0.0, 0.0, 0.0).toVar();
    const directSpecular = vec3(0.0, 0.0, 0.0).toVar();
    const input = {
      lightDirection: pLightDir,
      lightColor: pLightCol,
      // The kernel applies shadowing to radiance before invoking this hook.
      lightNode: { light: { userData: {} }, shadowNode: null },
      reflectedLight: { directDiffuse, directSpecular },
    };
    physProto.direct = () => {};
    try {
      (lm.direct as (inp: unknown, b: unknown) => void)(input, {
        material: params.material,
        context: {},
      });
    } finally {
      physProto.direct = origDirect;
    }
    return vec4(directDiffuse.add(directSpecular), 0.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmd_',
    fnName: 'forgeax_tsl_lm_direct',
    outStructName: 'ForgeaxLmDirectOut',
    fragmentNode: outputStruct(directDeltaNode as never),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    mainExtraVaryings: params.mainExtraVaryings,
    mainDeclaredVaryings: params.mainDeclaredVaryings,
    mainVaryings: params.mainVaryings,
    directVaryingExprs: params.directVaryingExprs,
    initialCursorVec4: cursorVec4,
  });
}

function compileCustomIndirectLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pIndDiff = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pIndSpec = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pIrr = tslUniform(new Vector3(0.5, 0.5, 0.5), 'vec3');
  const pIblIrr = tslUniform(new Vector3(0.5, 0.5, 0.5), 'vec3');
  const pAo = tslUniform(1.0, 'float');
  const pBaseRgb = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pMetalness = tslUniform(0.5, 'float');
  const pRoughness = tslUniform(0.5, 'float');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pIndDiff as unknown as object,
      paramName: '_p_ind_diff',
      wgslType: 'vec3<f32>',
      argExpr: 'indirect_diffuse',
    },
    {
      node: pIndSpec as unknown as object,
      paramName: '_p_ind_spec',
      wgslType: 'vec3<f32>',
      argExpr: 'indirect_specular',
    },
    {
      node: pIrr as unknown as object,
      paramName: '_p_irr',
      wgslType: 'vec3<f32>',
      argExpr: '(hemi * u_view.sky_color_intensity.w * PI)',
    },
    {
      node: pIblIrr as unknown as object,
      paramName: '_p_ibl_irr',
      wgslType: 'vec3<f32>',
      argExpr: 'select(vec3<f32>(0.0), env_irr_out * PI, has_env)',
    },
    {
      node: pAo as unknown as object,
      paramName: '_p_ao',
      wgslType: 'f32',
      argExpr: 'ao',
    },
    {
      node: pBaseRgb as unknown as object,
      paramName: '_p_base_diff',
      wgslType: 'vec3<f32>',
      argExpr: 'base_diff',
    },
    {
      node: pMetalness as unknown as object,
      paramName: '_p_metalness',
      wgslType: 'f32',
      argExpr: 'metallic',
    },
    {
      node: pRoughness as unknown as object,
      paramName: '_p_roughness',
      wgslType: 'f32',
      argExpr: 'roughness',
    },
  ] as const;
  const origIndirect = physProto.indirect;
  const indSpecOutProp = tslProperty('vec3', 'lmIndSpecOut');
  const indDiffRunNode = Fn(() => {
    tslDiffuseColor.assign(vec4(pBaseRgb, 1.0));
    tslMetalness.assign(pMetalness);
    tslRoughness.assign(pRoughness);
    const indirectDiffuse = pIndDiff.toVar();
    const indirectSpecular = pIndSpec.toVar();
    const fakeBuilder = {
      material: params.material,
      context: {
        ambientOcclusion: pAo,
        irradiance: pIrr,
        iblIrradiance: pIblIrr,
        reflectedLight: { indirectDiffuse, indirectSpecular },
      },
    };
    physProto.indirect = () => {};
    try {
      (lm.indirect as (b: unknown) => void)(fakeBuilder);
    } finally {
      physProto.indirect = origIndirect;
    }
    indSpecOutProp.assign(indirectSpecular);
    return vec4(indirectDiffuse, 1.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmi_',
    fnName: 'forgeax_tsl_lm_indirect',
    outStructName: 'ForgeaxLmIndirectOut',
    fragmentNode: outputStruct(indDiffRunNode as never, vec4(indSpecOutProp as never, 1.0)),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    mainExtraVaryings: params.mainExtraVaryings,
    mainDeclaredVaryings: params.mainDeclaredVaryings,
    mainVaryings: params.mainVaryings,
    directVaryingExprs: params.directVaryingExprs,
    initialCursorVec4: cursorVec4,
  });
}

function compileCustomFinishLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pSheenDir = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pSheenInd = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pOutgoing = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pSheenDir as unknown as object,
      paramName: '_p_sheen_dir',
      wgslType: 'vec3<f32>',
      argExpr: 'sheen_direct',
    },
    {
      node: pSheenInd as unknown as object,
      paramName: '_p_sheen_ind',
      wgslType: 'vec3<f32>',
      argExpr: 'sheen_indirect',
    },
    {
      node: pOutgoing as unknown as object,
      paramName: '_p_outgoing',
      wgslType: 'vec3<f32>',
      argExpr: 'outgoing_lit',
    },
  ] as const;
  const origFinish = physProto.finish;
  const origSheenDir = lm.sheenSpecularDirect;
  const origSheenInd = lm.sheenSpecularIndirect;
  const sheenIndOutProp = tslProperty('vec3', 'lmSheenIndOut');
  const outgoingOutProp = tslProperty('vec3', 'lmOutgoingOut');
  const sheenDirRunNode = Fn(() => {
    const sheenDir = pSheenDir.toVar();
    const sheenInd = pSheenInd.toVar();
    const outgoing = pOutgoing.toVar();
    lm.sheenSpecularDirect = sheenDir;
    lm.sheenSpecularIndirect = sheenInd;
    physProto.finish = () => {};
    try {
      (lm.finish as (b: unknown) => void)({
        material: params.material,
        context: { outgoingLight: outgoing },
      });
    } finally {
      physProto.finish = origFinish;
      lm.sheenSpecularDirect = origSheenDir;
      lm.sheenSpecularIndirect = origSheenInd;
    }
    sheenIndOutProp.assign(sheenInd);
    outgoingOutProp.assign(outgoing);
    return vec4(sheenDir, 1.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmf_',
    fnName: 'forgeax_tsl_lm_finish',
    outStructName: 'ForgeaxLmFinishOut',
    fragmentNode: outputStruct(
      sheenDirRunNode as never,
      vec4(sheenIndOutProp as never, 1.0),
      vec4(outgoingOutProp as never, 1.0),
    ),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    mainExtraVaryings: params.mainExtraVaryings,
    mainDeclaredVaryings: params.mainDeclaredVaryings,
    mainVaryings: params.mainVaryings,
    directVaryingExprs: params.directVaryingExprs,
    initialCursorVec4: cursorVec4,
  });
}

function resolveCustomLightingModelInstance(
  material: Material,
  ledger?: DirectCompatibilityLedger,
):
  | {
      readonly lm: Record<string, unknown>;
      readonly lmName: string;
      readonly physProto: Record<string, unknown>;
      readonly hasCustomDirect: boolean;
      readonly hasCustomIndirect: boolean;
      readonly hasCustomFinish: boolean;
    }
  | undefined {
  const hooks = detectCustomMaterialHooks(material);
  if (!hooks.hasCustomLightingModel) return undefined;
  const rec = material as unknown as Record<string, unknown>;
  let lm: Record<string, unknown> | null | undefined;
  try {
    lm = (rec.setupLightingModel as () => unknown).call(material) as
      | Record<string, unknown>
      | null
      | undefined;
  } catch (err: unknown) {
    ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-unsupported',
      detail: `setupLightingModel() threw: ${err instanceof Error ? err.message : String(err)}`,
      owner: describeThreeOwner(material),
    });
    return undefined;
  }
  if (lm == null || typeof lm !== 'object') return undefined;
  const lmName =
    (lm.constructor as { readonly name?: string } | undefined)?.name || 'CustomLightingModel';
  let physProto = PhysicalLightingModel.prototype as unknown as Record<string, unknown>;
  let curProto = Object.getPrototypeOf(lm) as Record<string, unknown> | null;
  while (curProto != null && curProto !== Object.prototype) {
    const ctorName = (curProto.constructor as { readonly name?: string } | undefined)?.name;
    if (
      curProto === (PhysicalLightingModel.prototype as unknown as Record<string, unknown>) ||
      ctorName === 'PhysicalLightingModel' ||
      ctorName === 'LightingModel'
    ) {
      physProto = curProto;
      break;
    }
    curProto = Object.getPrototypeOf(curProto) as Record<string, unknown> | null;
  }
  const hasCustomDirect = typeof lm.direct === 'function' && lm.direct !== physProto.direct;
  const hasCustomIndirect = typeof lm.indirect === 'function' && lm.indirect !== physProto.indirect;
  const hasCustomFinish = typeof lm.finish === 'function' && lm.finish !== physProto.finish;
  const hasUnsupportedLifecycle = typeof lm.start === 'function' && lm.start !== physProto.start;
  if (hasUnsupportedLifecycle) {
    ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-hook-unsupported',
      detail: `Custom lightingModel (${lmName}) overrides start hook which is not executed on direct-kernel`,
      owner: describeThreeOwner(material),
    });
  }
  if (!hasCustomDirect && !hasCustomIndirect && !hasCustomFinish) return undefined;
  return { lm, lmName, physProto, hasCustomDirect, hasCustomIndirect, hasCustomFinish };
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Hoists `dpdx` / `dpdy` / `fwidth` calls on the loop-invariant view-space normal out of
 * `forgeax_tsl_lm_direct` (which runs inside `for (i < light_count)`), preserving WebGPU
 * derivative uniformity and preventing FXC X3570/X3511 unroll failures on DX12 fallback.
 */
function hoistDirectLightingNormalDerivatives(
  helperWgsl: string,
  callExpr: string,
  fnName: string,
): {
  readonly helperWgsl: string;
  readonly callExpr: string;
  readonly preLoopWgsl?: string | undefined;
} {
  const nViewExprs = new Set<string>(['_p_n_view']);
  const fieldAssignRe = /\b(\w+\.\w+)\s*=\s*_p_n_view\s*;/g;
  for (const m of helperWgsl.matchAll(fieldAssignRe)) {
    const field = m[1];
    if (field !== undefined) nViewExprs.add(field);
  }
  // Follow single-hop local or var<private> aliases such as `_fxlmd_normalView = _fxlmd_object.nodeUniform5;`.
  const aliasSeeds = Array.from(nViewExprs);
  for (let i = 0; i < aliasSeeds.length; i++) {
    const seed = escapeRegExpLiteral(aliasSeeds[i] as string);
    const aliasRe = new RegExp(
      `(?:^|[;\\n])\\s*(?:(?:let|var)\\s+)?(\\w+)(?:\\s*:[^=]+)?\\s*=\\s*${seed}\\s*;`,
      'g',
    );
    for (const m of helperWgsl.matchAll(aliasRe)) {
      const alias = m[1];
      if (alias !== undefined) nViewExprs.add(alias);
    }
  }
  const alts = Array.from(nViewExprs)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExpLiteral)
    .join('|');
  const dpdxRe = new RegExp(`\\bdpdx(?:Coarse|Fine)?\\s*\\(\\s*(?:${alts})\\s*\\)`, 'g');
  const dpdyRe = new RegExp(`\\bdpdy(?:Coarse|Fine)?\\s*\\(\\s*(?:${alts})\\s*\\)`, 'g');
  const fwidthRe = new RegExp(`\\bfwidth(?:Coarse|Fine)?\\s*\\(\\s*(?:${alts})\\s*\\)`, 'g');

  let replaced = false;
  let nextHelper = helperWgsl.replace(dpdxRe, () => {
    replaced = true;
    return '_p_dnx_view';
  });
  nextHelper = nextHelper.replace(dpdyRe, () => {
    replaced = true;
    return '_p_dny_view';
  });
  nextHelper = nextHelper.replace(fwidthRe, () => {
    replaced = true;
    return '(abs(_p_dnx_view) + abs(_p_dny_view))';
  });
  if (!replaced) {
    return { helperWgsl, callExpr };
  }

  nextHelper = nextHelper.replace(
    new RegExp(`fn ${escapeRegExpLiteral(fnName)}\\(([^)]*)\\)`),
    (_m, existing: string) => {
      const trimmed = existing.trim();
      const extra = '_p_dnx_view: vec3<f32>, _p_dny_view: vec3<f32>';
      return `fn ${fnName}(${trimmed.length > 0 ? `${trimmed}, ${extra}` : extra})`;
    },
  );
  const nViewArg = 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)';
  const rewrittenCall = callExpr
    .replace(nViewArg, '_lm_n_view')
    .replace(/\)$/, ', _lm_dnx_view, _lm_dny_view)');
  const preLoopWgsl = [
    `  let _lm_n_view = ${nViewArg};`,
    '  let _lm_dnx_view = dpdx(_lm_n_view);',
    '  let _lm_dny_view = dpdy(_lm_n_view);',
  ].join('\n');
  return {
    helperWgsl: nextHelper,
    callExpr: rewrittenCall,
    preLoopWgsl,
  };
}

export function compileCustomLightingModel(
  params: CustomLightingCompileContext,
): CompiledCustomLightingModel | undefined {
  const resolved = resolveCustomLightingModelInstance(params.material, params.ledger);
  if (resolved === undefined) return undefined;
  const { lm, lmName, physProto, hasCustomDirect, hasCustomIndirect, hasCustomFinish } = resolved;

  const helperParts: string[] = [];
  const allUniformSources: MaterialUniformSource[] = [];
  const allUpdateNodes: unknown[] = [];
  const allExtraUsedNodes = new Set<object>();
  let cursorVec4 = params.initialCursorVec4;
  let usesCamera = false;
  let usesFrameTime = false;
  let needsLocalPos = false;
  let needsDerivTb = false;
  let needsViewDir = false;
  let hasDerivativeDiag = false;
  let fsDirectLightingPreLoopWgsl: string | undefined;
  let fsDirectLightingDeltaWgsl: string | undefined;
  let fsIndirectLightingWgsl: string | undefined;
  let fsFinishLightingWgsl: string | undefined;

  const mergeStage = (stage: ReturnType<typeof compileLightingModelStage>): void => {
    helperParts.push(stage.helperWgsl);
    cursorVec4 = Math.max(cursorVec4, stage.extraVec4Count);
    allUniformSources.push(...stage.uniformSources);
    allUpdateNodes.push(...stage.updateNodes);
    for (const n of stage.extraUsedNodes) allExtraUsedNodes.add(n);
    usesCamera = usesCamera || stage.usesCamera;
    usesFrameTime = usesFrameTime || stage.usesFrameTime;
    needsLocalPos = needsLocalPos || stage.needsLocalPos;
    needsDerivTb = needsDerivTb || stage.needsDerivTb;
    needsViewDir = needsViewDir || stage.needsViewDir;
    hasDerivativeDiag = hasDerivativeDiag || stage.hasDerivativeDiag;
  };

  try {
    if (hasCustomDirect) {
      const compiledDir = compileCustomDirectLightingStage(lm, physProto, params, cursorVec4);
      const hoisted = hoistDirectLightingNormalDerivatives(
        compiledDir.helperWgsl,
        compiledDir.callExpr,
        'forgeax_tsl_lm_direct',
      );
      mergeStage({ ...compiledDir, helperWgsl: hoisted.helperWgsl, callExpr: hoisted.callExpr });
      fsDirectLightingPreLoopWgsl = hoisted.preLoopWgsl;
      fsDirectLightingDeltaWgsl = `      direct = direct + ${hoisted.callExpr}.m0.rgb;`;
    }
    if (hasCustomIndirect) {
      const compiledInd = compileCustomIndirectLightingStage(lm, physProto, params, cursorVec4);
      mergeStage(compiledInd);
      fsIndirectLightingWgsl = [
        `    let _lm_ind_out = ${compiledInd.callExpr};`,
        '    indirect_diffuse = _lm_ind_out.m0.rgb;',
        '    indirect_specular = _lm_ind_out.m1.rgb;',
      ].join('\n');
    }
    if (hasCustomFinish) {
      const compiledFin = compileCustomFinishLightingStage(lm, physProto, params, cursorVec4);
      mergeStage(compiledFin);
      fsFinishLightingWgsl = [
        `  let _lm_fin_out = ${compiledFin.callExpr};`,
        '  sheen_direct = _lm_fin_out.m0.rgb;',
        '  sheen_indirect = _lm_fin_out.m1.rgb;',
        '  outgoing_lit = _lm_fin_out.m2.rgb;',
      ].join('\n');
    }
  } catch (err: unknown) {
    params.ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-unsupported',
      detail: `Custom lightingModel (${lmName}) fell back to standard PBR: ${err instanceof Error ? err.message : String(err)}`,
      owner: describeThreeOwner(params.material),
    });
    return undefined;
  }

  return {
    helperWgsl: helperParts.join('\n'),
    ...(fsDirectLightingPreLoopWgsl === undefined ? {} : { fsDirectLightingPreLoopWgsl }),
    ...(fsDirectLightingDeltaWgsl === undefined ? {} : { fsDirectLightingDeltaWgsl }),
    ...(fsIndirectLightingWgsl === undefined ? {} : { fsIndirectLightingWgsl }),
    ...(fsFinishLightingWgsl === undefined ? {} : { fsFinishLightingWgsl }),
    extraVec4Count: cursorVec4,
    uniformSources: allUniformSources,
    updateNodes: allUpdateNodes,
    extraUsedNodes: allExtraUsedNodes,
    usesCamera,
    usesFrameTime,
    needsLocalPos,
    needsDerivTb,
    needsViewDir,
    hasDerivativeDiag,
  };
}

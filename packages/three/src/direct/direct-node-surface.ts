// Compiles Three.js r187 TSL NodeMaterial graphs (normalized by the single canonical
// `normalizeThreeSurface` IR) directly into 4-BGL WGSL shaders for RenderKernel's
// `KernelStandardSceneRenderer`, with zero Rust/WASM ABI changes and O(1) live uniform updates.

import { buildKernel4BglCustomSurfaceWgsl } from '@forgeax/engine-render-kernel';
import type TextureNode from 'three/src/nodes/accessors/TextureNode.js';
import type { Material, Texture } from 'three/src/Three.Core.js';
import {
  type NormalizedSurface,
  normalizeThreeSurface,
  readNormalizedSurfaceInputs,
  SURFACE_ROOTS,
  type SurfaceExpression,
  surfaceDependencies,
} from '../node-surface';
import { materialXPerlinWgsl } from '../surface-noise';

export type DirectTextureSlotIndex = 0 | 1 | 2 | 3 | 4;

const SLOT_TEXTURE_IDENTS = [
  't_albedo',
  't_normal',
  't_metallic_roughness',
  't_emissive',
  't_occlusion',
] as const;

export interface DirectNodeSurfaceTextureBinding {
  readonly name: string;
  readonly slot: DirectTextureSlotIndex;
  readonly node: TextureNode;
}

export interface DirectNodeSurfacePlan {
  readonly graph: NormalizedSurface;
  readonly shaderKey: string;
  readonly wgsl: string;
  readonly extraVec4Count: number;
  readonly textureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly usesFrameTime: boolean;
  readonly rootsSnapshot: readonly unknown[];
}

const DIRECT_TBN_HELPER_WGSL = /* wgsl */ `
fn apply_direct_tbn(
  geom_n: vec3<f32>,
  world_t: vec4<f32>,
  dpos_dx: vec3<f32>,
  dpos_dy: vec3<f32>,
  duv_dx: vec2<f32>,
  duv_dy: vec2<f32>,
  map_rgb: vec3<f32>,
  scale_xy: vec2<f32>,
) -> vec3<f32> {
  let n_sample = map_rgb * 2.0 - vec3<f32>(1.0);
  let n_ts = vec3<f32>(n_sample.xy * scale_xy, max(n_sample.z, 1e-4));
  if (abs(world_t.w) > 0.5) {
    let raw_t = world_t.xyz - geom_n * dot(world_t.xyz, geom_n);
    let t_len = length(raw_t);
    if (t_len > 1e-5) {
      let t_vec = raw_t / t_len;
      let b_vec = cross(geom_n, t_vec) * world_t.w;
      return normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
    }
  }
  return perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts);
}
`;

export function hasAuthoredSurfaceNodes(material: Material): boolean {
  const rec = material as unknown as Record<string, unknown>;
  for (let i = 0; i < SURFACE_ROOTS.length; i++) {
    const val = rec[SURFACE_ROOTS[i] as string];
    if (val !== null && val !== undefined) return true;
  }
  return false;
}

export function snapshotSurfaceRoots(material: Material): readonly unknown[] {
  const rec = material as unknown as Record<string, unknown>;
  return SURFACE_ROOTS.map((r) => rec[r]);
}

export function surfaceRootsMatchSnapshot(
  material: Material,
  snapshot: readonly unknown[],
): boolean {
  const rec = material as unknown as Record<string, unknown>;
  for (let i = 0; i < SURFACE_ROOTS.length; i++) {
    if (rec[SURFACE_ROOTS[i] as string] !== snapshot[i]) return false;
  }
  return true;
}

function wgslType(type: SurfaceExpression['type']): string {
  if (type === 'float') return 'f32';
  if (type === 'bool') return 'bool';
  return `${type}<f32>`;
}

function typeWidth(type: SurfaceExpression['type']): number {
  return type.startsWith('vec') ? Number(type.slice(3)) : 1;
}

function formatFloat(value: number): string {
  if (Object.is(value, -0)) return '-0.0';
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function assignTextureSlots(
  graph: NormalizedSurface,
): readonly DirectNodeSurfaceTextureBinding[] | undefined {
  const occupied = new Set<number>();
  for (const mapName of graph.ordinaryMaps) {
    if (mapName === 'map') occupied.add(0);
    else if (mapName === 'normalMap' || mapName === 'bumpMap') occupied.add(1);
    else if (mapName === 'roughnessMap' || mapName === 'metalnessMap') occupied.add(2);
    else if (mapName === 'emissiveMap') occupied.add(3);
    else if (mapName === 'aoMap') occupied.add(4);
  }
  const bindings: DirectNodeSurfaceTextureBinding[] = [];
  for (const tex of graph.textures) {
    let chosen: DirectTextureSlotIndex | undefined;
    for (let s = 0; s < 5; s++) {
      if (!occupied.has(s)) {
        chosen = s as DirectTextureSlotIndex;
        occupied.add(s);
        break;
      }
    }
    if (chosen === undefined) return undefined;
    bindings.push({ name: tex.name, slot: chosen, node: tex.node });
  }
  return bindings;
}

function collectEvaluatedExpressions(
  graph: NormalizedSurface,
  roots: readonly (number | undefined)[],
): (SurfaceExpression & { readonly index: number })[] {
  const ordered = new Map<number, SurfaceExpression & { readonly index: number }>();
  const flat: (SurfaceExpression & { readonly index: number })[] = [];
  for (const root of roots) {
    if (root === undefined) continue;
    for (const expr of surfaceDependencies(graph.expressions, root)) {
      flat.push(expr);
    }
  }
  flat.sort((a, b) => a.index - b.index);
  for (const expr of flat) {
    ordered.set(expr.index, expr);
  }
  return [...ordered.values()];
}

function lowerConstructExpr(
  expr: SurfaceExpression,
  graph: NormalizedSurface,
  arg: (index: number, promote?: boolean) => string,
): string {
  const { args, type } = expr;
  const from = graph.expressions[args[0] ?? -1]?.type ?? 'float';
  if (args.length === 1 && typeWidth(from) > typeWidth(type)) {
    return typeWidth(type) === 1
      ? `${arg(0, false)}.x`
      : `${arg(0, false)}.${'xyzw'.slice(0, typeWidth(type))}`;
  }
  if (args.length === 1 && typeWidth(from) > 1 && typeWidth(from) < typeWidth(type)) {
    const pad = Array.from({ length: typeWidth(type) - typeWidth(from) }, (_, k) =>
      typeWidth(from) + k === 3 ? '1.0' : '0.0',
    ).join(', ');
    return `${wgslType(type)}(${arg(0, false)}, ${pad})`;
  }
  return `${wgslType(type)}(${args.map((_, i) => arg(i, false)).join(', ')})`;
}

function lowerOperatorExpr(
  expr: SurfaceExpression,
  operandType: string,
  arg: (index: number, promote?: boolean) => string,
): string {
  const { op, args } = expr;
  if (['+', '-', '*', '/', '<', '<=', '>', '>=', '==', '!='].includes(op)) {
    return `${arg(0)} ${op} ${arg(1)}`;
  }
  if (op === 'negate') return `-${arg(0)}`;
  if (op === 'oneMinus') return `${operandType}(1.0) - ${arg(0)}`;
  if (op === 'saturate') return `clamp(${arg(0)}, ${operandType}(0.0), ${operandType}(1.0))`;
  if (op === 'mod') return `${arg(0)} - ${arg(1)} * floor(${arg(0)} / ${arg(1)})`;
  return `${op}(${args.map((_, i) => arg(i)).join(', ')})`;
}

function lowerInputAccess(type: SurfaceExpression['type'], slotIdx: number): string {
  const vecSlot = `u_mat.extra[${slotIdx}]`;
  if (type === 'float') return `${vecSlot}.x`;
  if (type === 'bool') return `(${vecSlot}.x > 0.5)`;
  if (type === 'vec2') return `${vecSlot}.xy`;
  if (type === 'vec3') return `${vecSlot}.xyz`;
  return vecSlot;
}

function lowerSurfaceInput(data: string): string {
  if (data === 'positionWS') return 'in.world_pos';
  if (data === 'vertexNormalWS') return 'geom_n';
  if (data === 'frameTime') return 'u_mat.extra[0].x';
  return 'vec4<f32>(in.v_color, 1.0)';
}

interface LowerContext {
  readonly graph: NormalizedSurface;
  readonly inputSlotByName: ReadonlyMap<string, number>;
  readonly textureIdentByName: ReadonlyMap<string, string>;
  readonly vertex: boolean;
}

function lowerLeafRhs(expr: SurfaceExpression, ctx: LowerContext): string | undefined {
  const { op, type, data } = expr;
  if (op === 'const') {
    return type === 'bool'
      ? String(data)
      : `${wgslType(type)}(${(data as readonly number[]).map(formatFloat).join(', ')})`;
  }
  if (op === 'input') return lowerInputAccess(type, ctx.inputSlotByName.get(String(data)) ?? 1);
  if (op === 'uv') return ctx.vertex ? 'uv' : 'mat_uv';
  if (op === 'position') return 'pos';
  if (op === 'normal') return 'normal';
  if (op === 'surface-input') return lowerSurfaceInput(String(data));
  return undefined;
}

function lowerTextureRhs(
  expr: SurfaceExpression,
  ctx: LowerContext,
  arg: (index: number, promote?: boolean) => string,
): string {
  const ident = ctx.textureIdentByName.get(String(expr.data)) ?? 't_albedo';
  const uvExpr = expr.args.length === 0 ? (ctx.vertex ? 'uv' : 'mat_uv') : arg(0, false);
  return ctx.vertex
    ? `textureSampleLevel(${ident}, s_albedo, ${uvExpr}, 0.0)`
    : `textureSample(${ident}, s_albedo, ${uvExpr})`;
}

function lowerRhs(
  expr: SurfaceExpression,
  ctx: LowerContext,
  operandType: string,
  arg: (index: number, promote?: boolean) => string,
): string {
  const leaf = lowerLeafRhs(expr, ctx);
  if (leaf !== undefined) return leaf;
  const { op, args, data } = expr;
  if (op === 'normal-map') {
    const scale = args.length === 2 ? arg(1, false) : 'vec2<f32>(1.0)';
    return `apply_direct_tbn(geom_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy, ${arg(0, false)}.rgb, ${scale})`;
  }
  if (op === 'mx-noise') {
    return `threeSurfacePerlin${data === 'vec2' ? '2' : '3'}(${arg(0, false)})`;
  }
  if (op === 'texture') return lowerTextureRhs(expr, ctx, arg);
  if (op === 'split') return `${arg(0, false)}.${data}`;
  if (op === 'construct') return lowerConstructExpr(expr, ctx.graph, arg);
  if (op === 'select') return `select(${arg(2, false)}, ${arg(1, false)}, ${arg(0, false)})`;
  return lowerOperatorExpr(expr, operandType, arg);
}

function lowerExpressionLine(
  expr: SurfaceExpression & { readonly index: number },
  ctx: LowerContext,
): string {
  const { type, args, index } = expr;
  const operandWidth = Math.max(
    typeWidth(type),
    ...args.map((id) => typeWidth(ctx.graph.expressions[id]?.type ?? 'float')),
  );
  const operandType = operandWidth === 1 ? 'f32' : `vec${operandWidth}<f32>`;
  const arg = (i: number, promote = true): string => {
    const id = args[i] ?? 0;
    const inputType = ctx.graph.expressions[id]?.type ?? 'float';
    if (!promote || typeWidth(inputType) === operandWidth) return `n${id}`;
    if (typeWidth(inputType) === 1) return `${operandType}(n${id})`;
    const pad = Array.from({ length: operandWidth - typeWidth(inputType) }, (_, k) =>
      typeWidth(inputType) + k === 3 ? '1.0' : '0.0',
    ).join(', ');
    return `${operandType}(n${id}, ${pad})`;
  };
  const rhs = lowerRhs(expr, ctx, operandType, arg);
  return `  let n${index}: ${wgslType(type)} = ${rhs};`;
}

function emitFragmentRootOverrides(graph: NormalizedSurface, lines: string[]): void {
  const color = graph.roots.colorNode;
  const opacity = graph.roots.opacityNode;
  if (color !== undefined) {
    const isVec4 = graph.expressions[color]?.type === 'vec4';
    const rgb = isVec4 ? `n${color}.rgb` : `n${color}`;
    const tintMul =
      graph.explicitVertexColor === false ? ' * in.tint.rgb' : ' * in.tint.rgb * v_col';
    lines.push(`  base = ${rgb}${tintMul};`);
    lines.push(
      isVec4
        ? `  alpha = clamp(u_mat.albedo.a * in.tint.a * n${color}.a, 0.0, 1.0);`
        : `  alpha = clamp(u_mat.albedo.a * in.tint.a, 0.0, 1.0);`,
    );
  }
  if (opacity !== undefined) {
    lines.push(`  alpha = clamp(alpha * n${opacity}, 0.0, 1.0);`);
  }
  if (graph.roots.roughnessNode !== undefined) {
    lines.push(`  roughness = clamp(n${graph.roots.roughnessNode}, 0.045, 1.0);`);
  }
  if (graph.roots.metalnessNode !== undefined) {
    lines.push(`  metallic = clamp(n${graph.roots.metalnessNode}, 0.0, 1.0);`);
  }
  if (graph.roots.emissiveNode !== undefined) {
    lines.push(`  emissive = n${graph.roots.emissiveNode};`);
  }
  if (graph.roots.aoNode !== undefined) {
    lines.push(`  ao = clamp(n${graph.roots.aoNode}, 0.0, 1.0);`);
  }
  if (graph.roots.normalNode !== undefined) {
    lines.push(`  n = n${graph.roots.normalNode};`);
  }
  if (graph.roots.alphaTestNode !== undefined) {
    const id = graph.roots.alphaTestNode;
    lines.push(`  alpha_cutoff = n${id};`);
    lines.push(
      `  if ((alpha_cutoff <= 0.0 && alpha <= alpha_cutoff) || (alpha_cutoff > 0.0 && alpha < alpha_cutoff)) { discard; }`,
    );
  }
}

export function prepareDirectNodeSurface(
  material: Material,
  skinned: boolean,
): DirectNodeSurfacePlan | undefined {
  const normalized = normalizeThreeSurface(material);
  if (!normalized.ok) return undefined;
  const graph = normalized.value;
  const textureBindings = assignTextureSlots(graph);
  if (textureBindings === undefined) return undefined;

  const inputSlotByName = new Map<string, number>();
  for (let i = 0; i < graph.inputs.length; i++) {
    inputSlotByName.set(graph.inputs[i]?.name ?? '', 1 + i);
  }
  const textureIdentByName = new Map<string, string>();
  for (const b of textureBindings) {
    textureIdentByName.set(b.name, SLOT_TEXTURE_IDENTS[b.slot]);
  }

  const posRoot = graph.roots.positionNode;
  const vsLines: string[] = [];
  if (posRoot !== undefined) {
    const vsCtx: LowerContext = { graph, inputSlotByName, textureIdentByName, vertex: true };
    for (const expr of collectEvaluatedExpressions(graph, [posRoot])) {
      vsLines.push(lowerExpressionLine(expr, vsCtx));
    }
    vsLines.push(`  local_pos = n${posRoot};`);
  }

  const fsRoots = SURFACE_ROOTS.filter((r) => r !== 'positionNode').map((r) => graph.roots[r]);
  const fsCtx: LowerContext = { graph, inputSlotByName, textureIdentByName, vertex: false };
  const fsLines = collectEvaluatedExpressions(graph, fsRoots).map((e) =>
    lowerExpressionLine(e, fsCtx),
  );
  emitFragmentRootOverrides(graph, fsLines);

  const helperParts: string[] = [];
  if (graph.expressions.some((e) => e.op === 'mx-noise')) {
    helperParts.push(materialXPerlinWgsl);
  }
  if (graph.roots.normalNode !== undefined) {
    helperParts.push(DIRECT_TBN_HELPER_WGSL);
  }

  const extraVec4Count = 1 + graph.inputs.length;
  const wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count,
    ...(helperParts.length > 0 ? { helperWgsl: helperParts.join('\n') } : {}),
    ...(vsLines.length > 0 ? { vsDeformWgsl: vsLines.join('\n') } : {}),
    fsSurfaceWgsl: fsLines.join('\n'),
    unlit: graph.model === 'unlit',
  });

  const rec = material as unknown as Record<string, unknown>;
  const rootsSnapshot = SURFACE_ROOTS.map((r) => rec[r]);
  const usesFrameTime = graph.expressions.some(
    (e) => e.op === 'surface-input' && e.data === 'frameTime',
  );
  const slotKey = textureBindings.map((b) => `${b.slot}`).join('');
  return {
    graph,
    shaderKey: `direct-tsl:${graph.graphKey}:${skinned ? 'sk' : 'st'}:${slotKey}`,
    wgsl,
    extraVec4Count,
    textureBindings,
    usesFrameTime,
    rootsSnapshot,
  };
}

function writeLaneIfChanged(out: Float32Array, idx: number, value: number): boolean {
  const f32 = Math.fround(value);
  if (out[idx] === f32) return false;
  out[idx] = f32;
  return true;
}

/**
 * Packs live uniform values (and elapsed frame time when referenced) into `out`.
 * Returns `true` if any float changed so callers skip redundant GPU buffer uploads.
 */
export function packDirectNodeSurfaceExtraParams(
  material: Material,
  plan: DirectNodeSurfacePlan,
  elapsedSeconds: number,
  out: Float32Array,
): boolean {
  let dirty = false;
  if (plan.usesFrameTime) {
    if (writeLaneIfChanged(out, 0, elapsedSeconds)) dirty = true;
  }
  if (plan.graph.inputs.length === 0) return dirty;
  const values = readNormalizedSurfaceInputs(material, plan.graph);
  for (let i = 0; i < values.length; i++) {
    const base = 4 + i * 4;
    const v = values[i];
    if (typeof v === 'number') {
      if (writeLaneIfChanged(out, base, v)) dirty = true;
    } else if (v !== undefined) {
      for (let c = 0; c < Math.min(4, v.length); c++) {
        if (writeLaneIfChanged(out, base + c, v[c] ?? 0)) dirty = true;
      }
    }
  }
  return dirty;
}

export function readDirectNodeSurfaceTextures(
  plan: DirectNodeSurfacePlan,
): readonly (Texture | undefined)[] {
  const slots: (Texture | undefined)[] = [undefined, undefined, undefined, undefined, undefined];
  for (const b of plan.textureBindings) {
    slots[b.slot] = b.node.value;
  }
  return slots;
}

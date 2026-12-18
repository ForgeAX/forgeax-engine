import type { Material, Object3D, Texture } from 'three/src/Three.Core.js';
export type StaticAuditMode = 'off' | 'sample' | 'strict';
type Meta = {
  isStatic: boolean;
  dirty: boolean;
  version: number;
  auditSnapshot?: number | undefined;
};
export type StaticSubtreeAuditFingerprint = {
  rootH: number;
  count: number;
  tfH: number;
  visH: number;
  mats: readonly [Material, number][];
};
const bank = new WeakMap<object, Meta>();
const STATIC_ID_BITSET_MAX = 262144;
const staticIdBitset = new Uint8Array(STATIC_ID_BITSET_MAX >>> 3);
let anyStatic = false;
let auditMode: StaticAuditMode | undefined;
let contractAuditStrict: boolean | undefined;
let onAudit: ((d: string) => void) | undefined;
let throwAudit = false;
const seenContracts = new Set<string>();
function detect<T extends string>(flag: string, qk: string, ok: readonly T[], fb: T): T {
  const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv;
  const hit = argv?.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (hit && (ok as readonly string[]).includes(hit)) return hit as T;
  const q = (globalThis as { location?: { search?: string } }).location?.search;
  const v = q && q.length > 1 ? new URLSearchParams(q).get(qk) : null;
  return v && (ok as readonly string[]).includes(v) ? (v as T) : fb;
}
const DYN_K = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'alphaMap',
  'bumpMap',
  'clearcoatMap',
];
const isDyn = (t: unknown) =>
  Boolean(
    t &&
      ((t as { isVideoTexture?: boolean }).isVideoTexture ||
        (t as { isCanvasTexture?: boolean }).isCanvasTexture),
  );
export function setStatic(t: Object3D | Material, s = true): void {
  if ((t as { isMaterial?: boolean }).isMaterial && s) {
    const r = t as unknown as Record<string, unknown>;
    if (DYN_K.some((p) => isDyn(r[p]))) return;
  }
  const cur = bank.get(t);
  if (!cur) {
    if (s) bank.set(t, { isStatic: true, dirty: true, version: 1 });
  } else
    Object.assign(cur, {
      isStatic: s,
      dirty: s,
      version: cur.version + 1,
      auditSnapshot: undefined,
    });
  const numId = (t as { id?: number }).id;
  if (typeof numId === 'number' && numId >= 0 && numId < STATIC_ID_BITSET_MAX) {
    if (s) staticIdBitset[numId >>> 3] = (staticIdBitset[numId >>> 3] ?? 0) | (1 << (numId & 7));
    else staticIdBitset[numId >>> 3] = (staticIdBitset[numId >>> 3] ?? 0) & ~(1 << (numId & 7));
  }
  if (s) anyStatic = true;
}
export function markStaticDirty(t: Object3D | Material): void {
  const cur = bank.get(t);
  if (cur?.isStatic)
    Object.assign(cur, { dirty: true, version: cur.version + 1, auditSnapshot: undefined });
}
export const getStaticAuditMode = (): StaticAuditMode =>
  (auditMode ??= detect<StaticAuditMode>(
    '--static-audit',
    'staticAudit',
    ['off', 'sample', 'strict'],
    'off',
  ));
export const setStaticAuditMode = (m: StaticAuditMode): void => {
  auditMode = m;
};
const lookupStaticMeta = (t: Object3D | Material): Meta | undefined => {
  if (!anyStatic) return undefined;
  const { id } = t;
  const ok = id < 0 || id >= 262144 || ((staticIdBitset[id >>> 3] ?? 0) & (1 << (id & 7))) !== 0;
  return ok ? bank.get(t) : undefined;
};
export const getStaticObjectMeta = lookupStaticMeta as (o: Object3D) => Meta | undefined;
export const getStaticMaterialMeta = lookupStaticMeta as (m: Material) => Meta | undefined;
export const isStaticMaterial = (m: Material): boolean =>
  Boolean(getStaticMaterialMeta(m)?.isStatic);
export function configureStaticAuditTestHooks(o?: {
  sampleBudget?: number;
  onViolation?: (d: string) => void;
  throwOnViolation?: boolean;
}): void {
  onAudit = o?.onViolation;
  throwAudit = o?.throwOnViolation === true;
}
export function reportStaticAuditViolation(d: string): void {
  const msg = `[three-static-audit] ${d}`;
  onAudit?.(msg);
  if (throwAudit || getStaticAuditMode() === 'strict') throw new Error(msg);
  console.error(msg);
}
const f32S = new Float32Array(1);
const i32S = new Int32Array(f32S.buffer);
const fnv = (h: number, v: number) => Math.imul((h ^ (v | 0)) >>> 0, 0x01000193) >>> 0;
function fnvFs(h: number, vals: ArrayLike<number>): number {
  let x = h;
  for (let i = 0; i < vals.length; i++) {
    f32S[0] = vals[i] ?? 0;
    x = fnv(x, i32S[0] ?? 0);
  }
  return x;
}
export function captureStaticMaterialAuditSnapshot(mat: Material): number {
  const m = mat as unknown as Record<string, unknown>;
  const c = m.color as { r?: number; g?: number; b?: number } | undefined;
  const e = m.emissive as { r?: number; g?: number; b?: number } | undefined;
  const h0 = fnvFs(2166136261, [
    mat.version,
    mat.opacity,
    +mat.transparent,
    mat.alphaTest,
    +mat.visible,
  ]);
  const h1 = fnvFs(h0, [c?.r ?? 1, c?.g ?? 1, c?.b ?? 1, e?.r ?? 0, e?.g ?? 0, e?.b ?? 0]);
  return fnvFs(h1, [
    Number(m.roughness ?? 1),
    Number(m.metalness ?? 0),
    Number(m.emissiveIntensity ?? 1),
    (m.map as Texture | undefined)?.id ?? -1,
    (m.normalMap as Texture | undefined)?.id ?? -1,
  ]);
}
export const checkStaticMaterialAuditSnapshot = (mat: Material, snap: number) =>
  captureStaticMaterialAuditSnapshot(mat) !== snap
    ? `frozen material "${mat.name || mat.uuid}" mutated without markStaticDirty()`
    : undefined;
export function auditStaticMaterialFastPath(mat: Material): void {
  if (getStaticAuditMode() === 'off') return;
  const meta = getStaticMaterialMeta(mat);
  if (!meta?.isStatic || meta.dirty) return;
  if (meta.auditSnapshot === undefined) {
    meta.auditSnapshot = captureStaticMaterialAuditSnapshot(mat);
    return;
  }
  const violation = checkStaticMaterialAuditSnapshot(mat, meta.auditSnapshot);
  if (violation) reportStaticAuditViolation(violation);
}
export function clearStaticMaterialDirty(mat: Material): void {
  const meta = getStaticMaterialMeta(mat);
  if (!meta?.isStatic || !meta.dirty) return;
  meta.dirty = false;
  meta.auditSnapshot =
    getStaticAuditMode() !== 'off' ? captureStaticMaterialAuditSnapshot(mat) : undefined;
}
export function computeStaticSubtreeAuditFingerprint(
  root: Object3D,
): StaticSubtreeAuditFingerprint {
  let count = 0;
  let tfH = 2166136261;
  let visH = 2166136261;
  const seen = new Set<Material>();
  const mats: [Material, number][] = [];
  const walk = (o: Object3D, isRoot: boolean) => {
    count += 1;
    if (!isRoot) {
      const h0 = fnvFs(fnv(tfH, o.id), [
        o.position.x,
        o.position.y,
        o.position.z,
        o.quaternion.x,
        o.quaternion.y,
      ]);
      tfH = fnvFs(h0, [o.quaternion.z, o.quaternion.w, o.scale.x, o.scale.y, o.scale.z]);
      visH = fnv(fnv(visH, o.id), o.visible ? 1 : 0);
    }
    const rm = (o as { material?: Material | Material[] }).material;
    if (rm)
      for (const m of [rm].flat())
        if (m && !seen.has(m)) {
          seen.add(m);
          mats.push([m, captureStaticMaterialAuditSnapshot(m)]);
        }
    for (const ch of o.children) walk(ch, false);
  };
  walk(root, true);
  return { rootH: fnvFs(2166136261, root.matrixWorld.elements), count, tfH, visH, mats };
}
export function checkStaticSubtreeAuditFingerprint(
  root: Object3D,
  fp: StaticSubtreeAuditFingerprint,
): string | undefined {
  const cur = computeStaticSubtreeAuditFingerprint(root);
  const lb = root.name || `obj#${root.id}`;
  if (cur.count !== fp.count)
    return `frozen subtree "${lb}" changed child count without markStaticDirty()`;
  if (cur.visH !== fp.visH)
    return `frozen subtree "${lb}" mutated descendant visibility without markStaticDirty()`;
  if (cur.tfH !== fp.tfH || cur.rootH !== fp.rootH)
    return `frozen subtree "${lb}" mutated transform without markStaticDirty()`;
  for (const [m, s] of fp.mats) {
    const v = checkStaticMaterialAuditSnapshot(m, s);
    if (v) return v;
  }
  return undefined;
}
export const isMaterialContractAuditStrict = (): boolean =>
  (contractAuditStrict ??=
    detect('--contract-audit', 'contractAudit', ['off', 'strict'], 'off') === 'strict');
export function reportMaterialContractAuditViolation(k: string, d: string): void {
  if (!seenContracts.has(k)) {
    seenContracts.add(k);
    console.warn(`[three-contract-audit] ${d}`);
  }
}

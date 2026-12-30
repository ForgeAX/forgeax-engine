import * as T from '@forgeax/engine-types';
import { completeSourceMaterialPayload, createMaterialLoader } from './loader.js';

type MatDecInput = T.AssetDecoderInput<T.MaterialAsset>;
const invalid = (guid: string, expected: string, reason: string) =>
  T.err({
    code: 'asset-package-invalid' as const,
    expected,
    hint: 'recook the render asset and publish its complete cooked payload',
    detail: { guid, reason },
  });
const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const digestOf = (d: unknown): { readonly digest?: string } =>
  isRec(d) && isRec(d.integrity) && typeof d.integrity.digest === 'string'
    ? { digest: d.integrity.digest }
    : {};

function validMaterialDeclaration(v: Record<string, unknown>): boolean {
  if (v.parent !== undefined || v.domain !== undefined || v.lightFunction !== undefined) {
    try {
      const { cooked: _c, ...decl } = v;
      T.assertMaterialAsset(decl);
      return true;
    } catch {
      return false;
    }
  }
  return Array.isArray(v.passes) && v.passes.length > 0;
}

function validMaterial(v: unknown): v is T.MaterialAsset {
  if (!isRec(v) || v.kind !== 'material') return false;
  if (v.staticSwitches !== undefined && !T.isMaterialStaticSwitches(v.staticSwitches)) return false;
  if (!validMaterialDeclaration(v)) return false;
  if (v.passes !== undefined && !Array.isArray(v.passes)) return false;
  if (v.parameters !== undefined && !Array.isArray(v.parameters)) return false;
  return v.values === undefined || isRec(v.values);
}

const ID_XF_KEYS = new Set(['offset', 'scale', 'rotation', 'scroll']);
function isIdentityCoords(v: unknown): boolean {
  if (v === undefined) return true;
  if (!isRec(v) || Object.keys(v).some((k) => k !== 'set' && k !== 'transform')) return false;
  if (
    v.transform !== undefined &&
    (!isRec(v.transform) || Object.keys(v.transform).some((k) => !ID_XF_KEYS.has(k)))
  )
    return false;
  const { set, transform: xf } = T.resolveMaterialTextureCoordinates(
    v as T.MaterialTextureCoordinates,
  );
  const [su, sv] = xf.scroll ?? [0, 0];
  return (
    set === 0 &&
    xf.offset[0] === 0 &&
    xf.offset[1] === 0 &&
    xf.scale[0] === 1 &&
    xf.scale[1] === 1 &&
    xf.rotation === 0 &&
    su === 0 &&
    sv === 0
  );
}

type WireVal = NonNullable<T.MaterialAsset['values']>[string];
const resolveRef = (v: unknown, refs: readonly string[], field: string, guid: string) =>
  typeof v !== 'number'
    ? T.ok(v as string | number)
    : !Number.isSafeInteger(v) || v < 0 || refs[v] === undefined
      ? invalid(
          guid,
          `${field} to reference a GUID through the material Pack refs[] table`,
          `${field} refs[${v}] is out of bounds`,
        )
      : T.ok(refs[v] as string);

function resolveWireTex(raw: WireVal, refs: readonly string[], field: string, guid: string) {
  if (!isRec(raw)) return T.ok(raw);
  const rec = raw as unknown as Record<string, unknown>;
  let map: Map<string, unknown> | undefined;
  for (const k of ['texture', 'sampler'] as const) {
    if (!(k in rec)) continue;
    const cur = rec[k],
      res = resolveRef(cur, refs, `${field}.${k}`, guid);
    if (!res.ok) return res;
    if (res.value === cur) continue;
    if (!map) {
      map = new Map();
      for (const [ek, ev] of Object.entries(rec))
        if (ek !== '__proto__' && ek !== 'constructor' && ek !== 'prototype') map.set(ek, ev);
    }
    map.set(k, res.value);
  }
  if (!map) return T.ok(raw);
  const out = Object.fromEntries(map);
  if (isIdentityCoords(out.coordinates)) delete out.coordinates;
  return T.ok(out as WireVal);
}

function resolveWireValuesMap(
  vals: NonNullable<T.MaterialAsset['values']>,
  texParams: ReadonlySet<string>,
  refs: readonly string[],
  guid: string,
): T.AssetDecoderResult<NonNullable<T.MaterialAsset['values']>> {
  let mut: Map<string, WireVal> | undefined;
  for (const [f, raw] of Object.entries(vals)) {
    if (f === '__proto__' || f === 'constructor' || f === 'prototype') continue;
    const isNumTex = typeof raw === 'number' && texParams.has(f);
    const r = isNumTex ? resolveRef(raw, refs, f, guid) : resolveWireTex(raw, refs, f, guid);
    if (!r.ok) return r;
    const next = (isNumTex ? { texture: r.value } : r.value) as WireVal;
    if (next !== raw) {
      if (!mut) {
        mut = new Map(
          Object.entries(vals).filter(
            ([ek]) => ek !== '__proto__' && ek !== 'constructor' && ek !== 'prototype',
          ),
        );
      }
      mut.set(f, next);
    }
  }
  return T.ok(mut ? Object.fromEntries(mut) : vals);
}

function resolveWireParent(
  val: unknown,
  refs: readonly string[],
  guid: string,
): T.AssetDecoderResult<unknown> {
  if (!isRec(val) || !Object.hasOwn(val, 'parent') || typeof val.parent !== 'number') {
    return T.ok(val);
  }
  const resolved = resolveRef(val.parent, refs, 'parent', guid);
  if (!resolved.ok) return resolved;
  return T.ok({ ...val, parent: resolved.value });
}

function resolveWireRefs(
  val: T.MaterialAsset,
  refs: readonly string[],
  guid: string,
  resolvedParameters?: readonly T.MaterialParameter[],
): T.AssetDecoderResult<T.MaterialAsset> {
  if (refs.length === 0 || !val.values) return T.ok(val);
  const params = val.parameters ?? resolvedParameters;
  const texParams = new Set(
    params === undefined
      ? T.MATERIAL_TEXTURE_SLOTS
      : params.filter((p) => T.isMaterialTextureParameterType(p.type)).map((p) => p.name),
  );
  const vr = resolveWireValuesMap(val.values, texParams, refs, guid);
  if (!vr.ok) return vr;
  return T.ok(vr.value === val.values ? val : ({ ...val, values: vr.value } as T.MaterialAsset));
}

async function decodeTemplate(
  payload: Record<string, unknown>,
  { envelope, artifacts }: MatDecInput,
) {
  const cook = await import('@forgeax/engine-pack/material-cook');
  const src = cook.validateMaterialTemplatePublication(payload.template);
  const fail = (r: string) => invalid(envelope.guid, 'a verified material template publication', r);
  if (!src.ok) return fail(src.error);
  if (src.value.guid.toLowerCase() !== envelope.guid.toLowerCase() || payload.cooked !== undefined)
    return fail('template guid mismatch');
  const { path, digest } = src.value.sourceArtifact,
    desc = envelope.artifacts[path];
  if (
    !desc ||
    desc.mediaType !== cook.MATERIAL_TEMPLATE_SOURCES_MEDIA_TYPE ||
    desc.integrity?.digest !== digest
  )
    return fail('missing source descriptor');
  const bytes = await (artifacts.program ?? artifacts.read)(desc);
  if (!bytes.ok) return bytes;
  const mods = cook.readMaterialTemplateSources(bytes.value, digest);
  if (!mods.ok) return fail(mods.error);
  const { template: _t, ...rawAuthored } = payload;
  const resolvedAuthored = resolveWireParent(rawAuthored, envelope.refs, envelope.guid);
  if (!resolvedAuthored.ok) return resolvedAuthored;
  const authored = resolvedAuthored.value;
  if (!validMaterial(authored)) return fail('material owner validation failed');
  const res = resolveWireRefs(
    authored,
    envelope.refs,
    envelope.guid,
    src.value.resolved.parameters,
  );
  return res.ok
    ? T.ok({ ...res.value, materialTemplate: { publication: src.value, sources: mods.value } })
    : res;
}

async function decodeCookedV6(
  { envelope, artifacts }: Pick<MatDecInput, 'envelope' | 'artifacts'>,
  payload: T.MaterialAsset,
  cooked: Record<string, unknown>,
) {
  const cook = await import('@forgeax/engine-pack/material-cook');
  const cmp = cook.validateSourceCookedMaterialRecord(cooked);
  if (!cmp.ok) return invalid(envelope.guid, cmp.error.expected, cmp.error.detail.field);
  const desc = envelope.artifacts[cook.MATERIAL_RASTER_SOURCES_PATH];
  if (!desc || desc.integrity?.digest === undefined)
    return invalid(envelope.guid, 'verified raster source artifact', 'missing raster source');
  const bytes = await artifacts.read(desc);
  if (!bytes.ok) return bytes;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.value));
  } catch {
    return invalid(envelope.guid, 'valid raster JSON', 'invalid JSON');
  }
  const srcs = cook.validateMaterialRasterSourcePublication(raw, cmp.value);
  if (!srcs.ok) return invalid(envelope.guid, srcs.error.expected, srcs.error.detail.field);
  const sp = completeSourceMaterialPayload(envelope.guid, cmp.value, srcs.value);
  if ('status' in sp)
    return invalid(
      envelope.guid,
      sp.error.expected,
      sp.error.detail.field ?? 'invalid source material',
    );
  return resolveWireRefs(
    { ...payload, ...sp } as T.MaterialAsset,
    envelope.refs,
    envelope.guid,
    cmp.value.resolved.parameters,
  );
}

function collectHydrationRequests(
  programs: readonly unknown[],
  srcBacked: boolean,
  envelope: MatDecInput['envelope'],
  artifacts: MatDecInput['artifacts'],
) {
  const byPath = new Map<
    string,
    { descriptor: (typeof envelope.artifacts)[string]; indices: number[] }
  >();
  for (const [i, p] of programs.entries()) {
    if (!isRec(p) || !isRec(p.artifact)) continue;
    const art = p.artifact;
    if (srcBacked && art.backing === 'raster-source') continue;
    const path = art.path;
    const desc = typeof path === 'string' ? envelope.artifacts[path] : undefined;
    if (art.bytes !== undefined && desc === undefined) continue;
    const digestBad =
      srcBacked && desc?.integrity?.digest !== undefined && desc.integrity.digest !== art.digest;
    if (
      typeof path !== 'string' ||
      !desc ||
      digestBad ||
      (artifacts.locate !== undefined && artifacts.locate(desc) === undefined)
    ) {
      return invalid(envelope.guid, 'verified external artifact', 'program artifact mismatch');
    }
    const g = byPath.get(path);
    if (!g) byPath.set(path, { descriptor: desc, indices: [i] });
    else g.indices.push(i);
  }
  return T.ok([...byPath.values()]);
}

function inlineBytesMatch(inline: unknown, loaded: Uint8Array): boolean {
  if (inline === undefined) return true;
  if (!(Array.isArray(inline) || inline instanceof Uint8Array)) return false;
  return inline.length === loaded.length && !loaded.some((b: number, o: number) => b !== inline[o]);
}

async function hydratePrograms(
  envelope: MatDecInput['envelope'],
  artifacts: MatDecInput['artifacts'],
) {
  const payload: unknown = envelope.payload;
  const cooked = isRec(payload) && isRec(payload.cooked) ? payload.cooked : undefined;
  const ver = cooked?.schemaVersion;
  if (
    !isRec(payload) ||
    !cooked ||
    (ver !== 'material-cook/5' && ver !== 'material-cook/6') ||
    !Array.isArray(cooked.programs)
  ) {
    return T.ok(payload);
  }
  const programs = [...(cooked.programs as unknown[])];
  const reqRes = collectHydrationRequests(programs, ver === 'material-cook/6', envelope, artifacts);
  if (!reqRes.ok) return reqRes;
  const reqs = reqRes.value;
  const results = await Promise.all(
    reqs.map((r) => (artifacts.program ?? artifacts.read)(r.descriptor)),
  );
  for (const [i, req] of reqs.entries()) {
    const loaded = results[i];
    if (!loaded) throw new Error('material artifact read did not complete');
    if (!loaded.ok) return loaded;
    for (const idx of req.indices) {
      const prog = programs[idx] as Record<string, unknown>;
      const inline = (prog.artifact as Record<string, unknown>).bytes;
      if (!inlineBytesMatch(inline, loaded.value)) {
        return invalid(
          envelope.guid,
          'inline bytes matching external program',
          'inline program bytes mismatch',
        );
      }
      programs[idx] = { ...prog, artifact: { ...(prog.artifact as object), bytes: loaded.value } };
    }
  }
  return T.ok({ ...payload, cooked: { ...cooked, programs } } as unknown);
}

const materialAssetContribution: T.AssetDecoderContribution<T.MaterialAsset, 'material'> = {
  kind: { kind: 'material' } as T.AssetKind<T.MaterialAsset, 'material'>,
  consumer: 'Render MaterialScene',
  decoder: {
    async decode(input) {
      const { envelope, artifacts } = input;
      if (isRec(envelope.payload) && envelope.payload.template !== undefined)
        return decodeTemplate(envelope.payload, input);
      const hyd = await hydratePrograms(envelope, artifacts);
      if (!hyd.ok) return hyd;
      const resolvedParent = resolveWireParent(hyd.value, envelope.refs, envelope.guid);
      if (!resolvedParent.ok) return resolvedParent;
      let payload = resolvedParent.value;
      if (!validMaterial(payload))
        return invalid(envelope.guid, 'valid material payload', 'material owner validation failed');
      if (isRec(payload) && payload.cooked !== undefined) {
        const ck = payload.cooked;
        if (isRec(ck) && ck.schemaVersion === 'material-cook/6')
          return decodeCookedV6({ envelope, artifacts }, payload, ck);
        const progs = isRec(ck) && Array.isArray(ck.programs) ? ck.programs : [];
        const ready = await createMaterialLoader({
          loadPublication: async () => ({
            guid: envelope.guid,
            record: ck,
            artifacts: Object.fromEntries(
              progs.flatMap((p) =>
                isRec(p) && isRec(p.artifact) && typeof p.artifact.path === 'string'
                  ? [
                      [
                        p.artifact.path,
                        {
                          bytes: p.artifact.bytes as Uint8Array,
                          ...digestOf(envelope.artifacts[p.artifact.path]),
                        },
                      ],
                    ]
                  : [],
              ),
            ),
          }),
        }).load({
          guid: envelope.guid,
          specializationKey:
            isRec(ck) && typeof ck.specializationKey === 'string' ? ck.specializationKey : '',
        });
        if (ready.status === 'Error')
          return T.err({
            code: 'asset-decode-failed',
            expected: ready.error.expected,
            hint: ready.error.hint,
            detail: { guid: envelope.guid, kind: 'material', cause: ready.error },
          });
        payload = { ...payload, cooked: ready.record };
        return resolveWireRefs(
          payload as T.MaterialAsset,
          envelope.refs,
          envelope.guid,
          ready.record.resolved.parameters,
        );
      }
      return resolveWireRefs(payload as T.MaterialAsset, envelope.refs, envelope.guid);
    },
  },
};

export const createMaterialAssetContribution = () => materialAssetContribution;

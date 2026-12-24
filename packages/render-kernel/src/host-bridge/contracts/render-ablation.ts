import { err, ok, type Result } from '@forgeax/engine-types';
export type RenderAblation = {
  readonly [K in 'shadowRaster' | 'shadowSampling' | 'bloom' | 'fxaa']?: boolean;
} & { readonly [K in 'punctualLights' | 'renderScale']?: number };
export type RenderAblationInvalidDetail = Readonly<Record<'entry' | 'expected', string>>;
export class RenderAblationInvalidError extends Error {
  readonly code = 'render-ablation-invalid' as const;
  readonly expected: string;
  readonly hint =
    'use comma-separated shadow-raster=0, shadow-sampling=0, lights=<0..1>, bloom=0, fxaa=0, post=0, scale=<0.25..1>';
  readonly detail: RenderAblationInvalidDetail;
  constructor(detail: RenderAblationInvalidDetail) {
    super(`render ablation entry '${detail.entry}' is invalid`);
    this.name = 'RenderAblationInvalidError';
    this.expected = detail.expected;
    this.detail = detail;
  }
}
let active: RenderAblation | undefined;
export function renderAblation(): RenderAblation | undefined {
  return active;
}
function fraction(
  entry: string,
  value: number,
  min: number,
): Result<number, RenderAblationInvalidError> {
  return Number.isFinite(value) && value >= min && value <= 1
    ? ok(value)
    : err(new RenderAblationInvalidError({ entry, expected: `a number in [${min}, 1]` }));
}
export function setRenderAblation(
  ablation: RenderAblation | undefined,
): Result<RenderAblation | undefined, RenderAblationInvalidError> {
  if (ablation === undefined) {
    active = undefined;
    return ok(undefined);
  }
  const out: { -readonly [K in keyof RenderAblation]: RenderAblation[K] } = {};
  for (const key of ['shadowRaster', 'shadowSampling', 'bloom', 'fxaa'] as const) {
    const value = ablation[key];
    if (value === undefined || value === true) continue;
    if (value !== false) {
      return err(new RenderAblationInvalidError({ entry: key, expected: 'a boolean' }));
    }
    out[key] = false;
  }
  if (ablation.punctualLights !== undefined && ablation.punctualLights !== 1) {
    const value = fraction('punctualLights', ablation.punctualLights, 0);
    if (!value.ok) return value;
    out.punctualLights = value.value;
  }
  if (ablation.renderScale !== undefined && ablation.renderScale !== 1) {
    const value = fraction('renderScale', ablation.renderScale, 0.25);
    if (!value.ok) return value;
    out.renderScale = value.value;
  }
  active = Object.keys(out).length === 0 ? undefined : Object.freeze(out);
  return ok(active);
}
export function parseRenderAblation(
  text: string,
): Result<RenderAblation, RenderAblationInvalidError> {
  const out: { -readonly [K in keyof RenderAblation]: RenderAblation[K] } = {};
  for (const raw of text.split(',')) {
    const entry = raw.trim();
    if (entry === '') continue;
    const [name, value = ''] = entry.split('=', 2) as [string, string?];
    const off = value === '0' || value === 'off' || value === 'false';
    const on = value === '1' || value === 'on' || value === 'true';
    const flag = (key: 'shadowRaster' | 'shadowSampling' | 'bloom' | 'fxaa') => {
      if (!off && !on) return false;
      out[key] = on;
      return true;
    };
    let accepted: boolean;
    switch (name) {
      case 'shadow-raster':
        accepted = flag('shadowRaster');
        break;
      case 'shadow-sampling':
        accepted = flag('shadowSampling');
        break;
      case 'bloom':
        accepted = flag('bloom');
        break;
      case 'fxaa':
        accepted = flag('fxaa');
        break;
      case 'post':
        accepted = flag('bloom') && flag('fxaa');
        break;
      case 'lights': {
        const parsed = fraction(entry, value === '' ? Number.NaN : Number(value), 0);
        if (!parsed.ok) return parsed;
        out.punctualLights = parsed.value;
        accepted = true;
        break;
      }
      case 'scale': {
        const parsed = fraction(entry, value === '' ? Number.NaN : Number(value), 0.25);
        if (!parsed.ok) return parsed;
        out.renderScale = parsed.value;
        accepted = true;
        break;
      }
      default:
        accepted = false;
    }
    if (!accepted) {
      return err(new RenderAblationInvalidError({ entry, expected: 'a known ablation entry' }));
    }
  }
  return ok(Object.freeze(out));
}
export interface RenderAblationDevtools {
  get(): RenderAblation | undefined;
  set(
    ablation: RenderAblation | string | undefined,
  ): Result<RenderAblation | undefined, RenderAblationInvalidError>;
}
export function installRenderAblationDevtools(): RenderAblationDevtools {
  const devtools: RenderAblationDevtools = Object.freeze({
    get: renderAblation,
    set(ablation: RenderAblation | string | undefined) {
      if (typeof ablation !== 'string') return setRenderAblation(ablation);
      const parsed = parseRenderAblation(ablation);
      return parsed.ok ? setRenderAblation(parsed.value) : parsed;
    },
  });
  (globalThis as { __forgeaxRenderAblation?: RenderAblationDevtools }).__forgeaxRenderAblation =
    devtools;
  return devtools;
}

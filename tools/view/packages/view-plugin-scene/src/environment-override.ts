export const ENV_OVERRIDE_CHANNEL = 'forgeax:env-override:v1' as const;

export type EnvFieldValue = number | boolean | number[];

export interface EnvFieldDescriptor {
  readonly key: string;
  readonly type: string;
  readonly value: EnvFieldValue;
  readonly baseline: EnvFieldValue;
  readonly overridden: boolean;
  readonly isColor?: boolean;
  readonly enumLabels?: Readonly<Record<string, number>>;
}

export interface EnvComponentSnapshot {
  readonly name: string;
  readonly fields: readonly EnvFieldDescriptor[];
}

export interface EnvEntitySnapshot {
  readonly entity: number;
  readonly label: string;
  readonly components: readonly EnvComponentSnapshot[];
}

export interface EnvOverrideSnapshot {
  readonly channel: typeof ENV_OVERRIDE_CHANNEL;
  readonly kind: 'snapshot';
  readonly sceneGuid: string;
  readonly sceneName: string;
  readonly entities: readonly EnvEntitySnapshot[];
  readonly overrides: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, EnvFieldValue>>>>>>;
  readonly overrideCount: number;
}

export type EnvOverrideRequest =
  | { readonly channel: typeof ENV_OVERRIDE_CHANNEL; readonly kind: 'snapshot'; readonly sceneGuid?: string }
  | { readonly channel: typeof ENV_OVERRIDE_CHANNEL; readonly kind: 'patch'; readonly sceneGuid?: string; readonly entity: number; readonly component: string; readonly field: string; readonly value: EnvFieldValue }
  | { readonly channel: typeof ENV_OVERRIDE_CHANNEL; readonly kind: 'reset'; readonly sceneGuid?: string; readonly entity?: number; readonly component?: string; readonly field?: string };

export interface EnvFieldRange {
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly unit?: string;
}

export function isEnvOverrideSnapshot(data: unknown): data is EnvOverrideSnapshot {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  return record.channel === ENV_OVERRIDE_CHANNEL
    && record.kind === 'snapshot'
    && typeof record.sceneGuid === 'string'
    && Array.isArray(record.entities);
}

export function isEnvColorField(field: Pick<EnvFieldDescriptor, 'key' | 'isColor' | 'value'>): boolean {
  if (field.isColor) return true;
  return Array.isArray(field.value) && field.value.length === 3 && /(?:color|albedo|luminance|tint)$/i.test(field.key);
}

export function isEnvRadianAngleField(componentName: string, fieldKey: string): boolean {
  return (componentName === 'Camera' && fieldKey === 'fov') || fieldKey === 'sourceAngle';
}

export function envRadiansToDegrees(radians: number): number {
  return Number(((radians * 180) / Math.PI).toFixed(2));
}

export function envDegreesToRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function envAngleAndCameraRange(componentName: string, fieldKey: string): EnvFieldRange | undefined {
  if (componentName === 'Camera' && fieldKey === 'fov') return { min: 10, max: 120, step: 0.5, unit: 'deg' };
  if (fieldKey === 'sourceCubemapAngle') return { min: -180, max: 180, step: 1, unit: 'deg' };
  if (fieldKey === 'cubemapResolution') return { min: 64, max: 512, step: 64 };
  if (fieldKey === 'minBrightness' || fieldKey === 'maxBrightness') return { min: -16, max: 16, step: 0.1, unit: 'EV' };
  if (fieldKey === 'compensationEv') return { min: -8, max: 8, step: 0.1, unit: 'EV' };
  if (fieldKey === 'temperature') return { min: 1500, max: 15000, step: 50, unit: 'K' };
  if (fieldKey === 'exposure') return { min: 0, max: 16, step: 0.05 };
  return undefined;
}

function envMediumAndCloudRange(fieldKey: string): EnvFieldRange | undefined {
  if (fieldKey === 'density') return { min: 0, max: 0.1, step: 0.0005 };
  if (fieldKey === 'heightFalloff' || fieldKey === 'coverageBias') return { min: -2, max: 2, step: 0.01 };
  if (fieldKey === 'phaseG' || fieldKey === 'phaseG2') return { min: -0.95, max: 0.95, step: 0.01 };
  if (fieldKey === 'maxOpacity' || fieldKey === 'tint' || fieldKey === 'phaseBlend') {
    return { min: 0, max: 1, step: 0.01 };
  }
  if (fieldKey === 'msContribution' || fieldKey === 'msOcclusion' || fieldKey === 'shadowStrength') {
    return { min: 0, max: 1, step: 0.01 };
  }
  return undefined;
}

function envLightingAndDistanceRange(fieldKey: string): EnvFieldRange | undefined {
  if (fieldKey === 'intensity' || /Intensity$/.test(fieldKey)) return { min: 0, max: 20, step: 0.05 };
  if (fieldKey === 'startDistance' || fieldKey === 'cutoffDistance' || fieldKey === 'far') {
    return { min: 0, max: 5000, step: 1, unit: 'm' };
  }
  if (fieldKey === 'bottomMeters' || fieldKey === 'thicknessMeters') {
    return { min: 0, max: 20000, step: 50, unit: 'm' };
  }
  return undefined;
}

export function envFieldRange(componentName: string, fieldKey: string): EnvFieldRange {
  return (
    envAngleAndCameraRange(componentName, fieldKey) ??
    envMediumAndCloudRange(fieldKey) ??
    envLightingAndDistanceRange(fieldKey) ?? { min: -100, max: 100, step: 0.1 }
  );
}

export function formatEnvOverrideDiffJson(snapshot: EnvOverrideSnapshot | null | undefined): string {
  if (!snapshot) return '{}';
  return JSON.stringify({
    scene: snapshot.sceneName,
    sceneGuid: snapshot.sceneGuid,
    overrideCount: snapshot.overrideCount,
    overrides: snapshot.overrides,
  }, null, 2);
}

export function postEnvOverrideRequest(
  doc: Document | undefined,
  request: EnvOverrideRequest,
  targetId?: string,
): number {
  if (!doc) return 0;
  const origin = doc.defaultView?.location?.origin;
  const targetOrigin = origin && origin !== 'null' ? origin : '*';
  const selector = targetId
    ? `iframe[data-forgeax-document-preview="${targetId}"], iframe[data-forgeax-asset-preview="${targetId}"]`
    : 'iframe[data-forgeax-document-preview], iframe[data-forgeax-asset-preview], iframe[data-forgeax-project-document]';
  let frames = [...doc.querySelectorAll<HTMLIFrameElement>(selector)];
  if (frames.length === 0) frames = [...doc.querySelectorAll<HTMLIFrameElement>('iframe')];
  let posted = 0;
  for (const frame of frames) {
    try {
      frame.contentWindow?.postMessage(request, targetOrigin);
      posted += 1;
    } catch {
      // Ignore cross-origin or detached frames.
    }
  }
  return posted;
}

import {
  ANIMATION_CLIP_SAMPLES_ARTIFACT,
  decodeAnimationClipSamples,
} from '@forgeax/engine-pack/runtime';
import {
  type AnimationChannel,
  type AnimationClip,
  type AssetDecoderContribution,
  type AssetKind,
  err,
  ok,
} from '@forgeax/engine-types';
import { AnimationPlaybackError } from '../errors';
import { isAnimationTargetId } from '../target-id';
import { validateAnimationTimeline } from '../timeline';

const invalid = (guid: string, expected: string) =>
  err({
    code: 'asset-package-invalid' as const,
    expected,
    hint: 'recook the animation asset and publish its complete payload',
    detail: { guid, reason: 'animation owner validation failed' },
  });

function toFloat32(raw: unknown): Float32Array | undefined {
  if (raw instanceof Float32Array) return raw;
  if (Array.isArray(raw) && raw.every((value) => typeof value === 'number'))
    return new Float32Array(raw);
  return undefined;
}

const VALID_PROPERTIES = new Set(['translation', 'rotation', 'scale', 'weights', 'property']);
const VALID_INTERPOLATIONS = new Set(['LINEAR', 'STEP', 'CUBICSPLINE']);

function clipPayload(payload: Record<string, unknown>): AnimationClip | undefined {
  const duration = typeof payload.duration === 'number' ? payload.duration : 0;
  if (!Number.isFinite(duration) || duration < 0 || !Array.isArray(payload.channels))
    return undefined;
  const channels: AnimationChannel[] = [];
  for (const ch of payload.channels) {
    if (typeof ch !== 'object' || ch === null) return undefined;
    const chObj = ch as Record<string, unknown>;
    const { targetId, property } = chObj;
    const samplerObj = chObj.sampler as Record<string, unknown> | undefined;
    if (
      !isAnimationTargetId(targetId) ||
      typeof property !== 'string' ||
      !VALID_PROPERTIES.has(property) ||
      Object.keys(chObj).some(
        (key) =>
          key !== 'targetId' &&
          key !== 'property' &&
          key !== 'sampler' &&
          !(property === 'property' && key === 'binding'),
      ) ||
      samplerObj === null ||
      typeof samplerObj !== 'object' ||
      Array.isArray(samplerObj)
    )
      return undefined;
    const { input: inputRaw, output: outputRaw, interpolation } = samplerObj;
    const input = toFloat32(inputRaw);
    if (
      !input ||
      input.length === 0 ||
      input.some(
        (time, index) =>
          !Number.isFinite(time) || time < 0 || (index > 0 && time <= (input[index - 1] ?? NaN)),
      )
    )
      return undefined;
    const binding =
      property === 'property'
        ? typeof chObj.binding === 'string' && chObj.binding.length > 0
          ? chObj.binding
          : undefined
        : undefined;
    if (property === 'property' && binding === undefined) return undefined;
    if (
      property === 'property' &&
      Array.isArray(outputRaw) &&
      (outputRaw.every((value) => typeof value === 'string') ||
        outputRaw.every((value) => typeof value === 'boolean'))
    ) {
      if (interpolation !== 'STEP' || outputRaw.length !== input.length) return undefined;
      channels.push({
        targetId: targetId as AnimationChannel['targetId'],
        property,
        binding: binding as string,
        sampler: { input, output: outputRaw as string[] | boolean[], interpolation },
      });
      continue;
    }
    const output = toFloat32(outputRaw);
    if (!output || typeof interpolation !== 'string' || !VALID_INTERPOLATIONS.has(interpolation))
      return undefined;
    const factor = interpolation === 'CUBICSPLINE' ? 3 : 1;
    const width = output.length / input.length / factor;
    if (
      input.length < (factor === 3 ? 2 : 1) ||
      !Number.isInteger(width) ||
      width < 1 ||
      output.some((value) => !Number.isFinite(value)) ||
      ((property === 'translation' || property === 'scale') && width !== 3) ||
      (property === 'rotation' && width !== 4) ||
      (property === 'weights' && width > 8)
    )
      return undefined;
    channels.push({
      targetId: targetId as AnimationChannel['targetId'],
      property: property as AnimationChannel['property'],
      ...(binding === undefined ? {} : { binding }),
      sampler: { input, output, interpolation: interpolation as 'LINEAR' | 'STEP' | 'CUBICSPLINE' },
    } as AnimationChannel);
  }
  if (payload.events !== undefined && !Array.isArray(payload.events)) return undefined;
  return {
    kind: 'animation-clip',
    duration,
    channels,
    ...(payload.events === undefined ? {} : { events: payload.events }),
  };
}

export const animationClipContribution: AssetDecoderContribution<AnimationClip, 'animation-clip'> =
  {
    kind: { kind: 'animation-clip' } as AssetKind<AnimationClip, 'animation-clip'>,
    consumer: 'AnimationPlayer',
    decoder: {
      async decode({ envelope, artifacts }) {
        let value: unknown = envelope.payload;
        const samples = envelope.artifacts[ANIMATION_CLIP_SAMPLES_ARTIFACT];
        if (samples !== undefined && value !== null && typeof value === 'object') {
          const bytes = await artifacts.read(samples);
          if (!bytes.ok) return bytes;
          const resolved = decodeAnimationClipSamples(
            value as Record<string, unknown>,
            bytes.value,
          );
          if (!resolved.ok) return invalid(envelope.guid, resolved.error);
          value = resolved.value;
        }
        const clip =
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          (value as { kind?: unknown }).kind === 'animation-clip'
            ? clipPayload(value as Record<string, unknown>)
            : undefined;
        if (clip === undefined)
          return invalid(
            envelope.guid,
            'an animation clip with valid channels, sampler arrays and non-negative duration',
          );
        try {
          validateAnimationTimeline(clip);
        } catch (failure) {
          if (failure instanceof AnimationPlaybackError)
            return invalid(envelope.guid, failure.expected);
          throw failure;
        }
        return ok(clip);
      },
    },
  };

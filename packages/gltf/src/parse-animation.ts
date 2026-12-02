// parse-animation.ts - glTF animation parser (feat-20260523-skin-skeleton-animation M0).

import { deriveAnimationTargetId } from '@forgeax/engine-animation/target-id';
import type {
  AnimationClipPod,
  AnimationSampler,
  AnimationTargetIdValue,
  AnimationTransformChannel,
} from '@forgeax/engine-types';
import {
  type AccessorJson,
  type BufferViewJson,
  decodeF32Accessor,
} from './accessor/decode-accessor.js';
import { err, type GltfError, gltfFailure, ok, type Result } from './errors.js';
import { buildNodeParentMap, resolveNamedNodePath } from './node-path.js';

interface ChannelJson {
  readonly sampler: number;
  readonly target: { readonly node?: number; readonly path: string };
}

interface SamplerJson {
  readonly input: number;
  readonly output: number;
  readonly interpolation?: string;
}

interface AnimationJson {
  readonly name?: string;
  readonly channels: readonly ChannelJson[];
  readonly samplers: readonly SamplerJson[];
}

const ANIMATION_ACCESSOR_TYPES = ['SCALAR', 'VEC2', 'VEC3', 'VEC4'] as const;

interface GltfAnimationChannelRecord extends AnimationTransformChannel {
  readonly targetNodeIndex: number;
}

export interface GltfAnimationClipRecord extends Omit<AnimationClipPod, 'channels'> {
  readonly channels: readonly GltfAnimationChannelRecord[];
}

const oobFail = (accessor: number) =>
  gltfFailure('gltf-buffer-out-of-bounds', {
    accessor,
    byteOffset: 0,
    byteLength: 0,
    bufferIndex: 0,
  });

const samplerFail = (
  animationIndex: number,
  samplerIndex: number,
  reason: 'interpolation' | 'times' | 'values',
) => gltfFailure('gltf-animation-sampler-invalid', { animationIndex, samplerIndex, reason });

const targetFail = (
  animationIndex: number,
  channelIndex: number,
  nodeIndex: number,
  reason: 'name-missing' | 'path-invalid' | 'hierarchy-cycle' | 'path-duplicate' | 'id-collision',
) =>
  gltfFailure('gltf-animation-target-invalid', {
    reason,
    animationIndex,
    channelIndex,
    nodeIndex,
  });

function decodeAnimationSamplers(
  animIdx: number,
  samplers: readonly SamplerJson[],
  accessors: readonly AccessorJson[],
  bufferViews: readonly BufferViewJson[],
  buffers: readonly Uint8Array[],
): Result<AnimationSampler[], GltfError> {
  const decoded: AnimationSampler[] = [];
  for (let sampIdx = 0; sampIdx < samplers.length; sampIdx++) {
    const sampler = samplers[sampIdx];
    if (sampler === undefined) continue;
    const interpolation = (sampler.interpolation ?? 'LINEAR') as string;
    if (interpolation !== 'LINEAR' && interpolation !== 'STEP' && interpolation !== 'CUBICSPLINE') {
      return samplerFail(animIdx, sampIdx, 'interpolation');
    }
    const inputAcc = accessors[sampler.input];
    if (inputAcc === undefined) return oobFail(sampler.input);
    const inputRes = decodeF32Accessor(sampler.input, inputAcc, ['SCALAR'], bufferViews, buffers);
    if (!inputRes.ok) return err(inputRes.error);
    if (inputRes.value.length < (interpolation === 'CUBICSPLINE' ? 2 : 1)) {
      return samplerFail(animIdx, sampIdx, 'times');
    }
    const outputAcc = accessors[sampler.output];
    if (outputAcc === undefined) return oobFail(sampler.output);
    const outputRes = decodeF32Accessor(
      sampler.output,
      outputAcc,
      ANIMATION_ACCESSOR_TYPES,
      bufferViews,
      buffers,
      true,
    );
    if (!outputRes.ok) return err(outputRes.error);
    if (
      inputRes.value.length === 0 ||
      inputRes.value.some((v, i) => v < 0 || (i > 0 && v <= (inputRes.value[i - 1] ?? NaN)))
    ) {
      return samplerFail(animIdx, sampIdx, 'times');
    }
    decoded.push({ input: inputRes.value, output: outputRes.value, interpolation });
  }
  return ok(decoded);
}

const VALID_TARGET_PATHS = new Set(['weights', 'translation', 'rotation', 'scale']);

function validateChannelSamplerOutput(
  targetPath: string,
  samplerRecord: AnimationSampler,
  outputType: string | undefined,
): boolean {
  const mult = samplerRecord.interpolation === 'CUBICSPLINE' ? 3 : 1;
  const stride =
    targetPath === 'rotation'
      ? 4
      : targetPath === 'weights'
        ? samplerRecord.output.length / samplerRecord.input.length / mult
        : 3;
  const expectedType =
    targetPath === 'weights' ? 'SCALAR' : targetPath === 'rotation' ? 'VEC4' : 'VEC3';
  return (
    outputType === expectedType &&
    Number.isInteger(stride) &&
    stride >= 1 &&
    stride <= 8 &&
    samplerRecord.output.length === samplerRecord.input.length * stride * mult
  );
}

function decodeAnimationChannels(
  animIdx: number,
  anim: AnimationJson,
  decodedSamplers: readonly AnimationSampler[],
  nodesJson: readonly { readonly name?: string; readonly children?: readonly number[] }[],
  parentOf: ReadonlyMap<number, number>,
  accessors: readonly AccessorJson[],
  nodeByPath: Map<string, number>,
  pathById: Map<AnimationTargetIdValue, string>,
): Result<GltfAnimationChannelRecord[], GltfError> {
  const channels: GltfAnimationChannelRecord[] = [];
  for (let chIdx = 0; chIdx < anim.channels.length; chIdx++) {
    const ch = anim.channels[chIdx];
    if (ch === undefined) continue;
    const samplerRecord = decodedSamplers[ch.sampler];
    if (samplerRecord === undefined) return oobFail(ch.sampler);

    const targetNodeIdx = ch.target.node;
    const path =
      targetNodeIdx === undefined
        ? { ok: false as const, reason: 'name-missing' as const, nodeIndex: -1 }
        : resolveNamedNodePath(nodesJson, parentOf, targetNodeIdx);
    if (!path.ok) return targetFail(animIdx, chIdx, path.nodeIndex, path.reason);

    const targetPath = ch.target.path;
    if (!VALID_TARGET_PATHS.has(targetPath)) {
      return gltfFailure('gltf-morph-unsupported', {
        animationIndex: animIdx,
        channelIndex: chIdx,
        nodeIndex: targetNodeIdx ?? -1,
      });
    }
    const outputType = accessors[anim.samplers[ch.sampler]?.output ?? -1]?.type;
    if (!validateChannelSamplerOutput(targetPath, samplerRecord, outputType)) {
      return samplerFail(animIdx, ch.sampler, 'values');
    }

    const pathKey = JSON.stringify(path.value);
    const prevNode = nodeByPath.get(pathKey);
    if (prevNode !== undefined && prevNode !== targetNodeIdx) {
      return targetFail(animIdx, chIdx, targetNodeIdx as number, 'path-duplicate');
    }
    nodeByPath.set(pathKey, targetNodeIdx as number);
    const targetId = deriveAnimationTargetId(path.value);
    const prevPath = pathById.get(targetId);
    if (prevPath !== undefined && prevPath !== pathKey) {
      return targetFail(animIdx, chIdx, targetNodeIdx as number, 'id-collision');
    }
    pathById.set(targetId, pathKey);
    channels.push({
      targetId,
      targetNodeIndex: targetNodeIdx as number,
      property: targetPath as GltfAnimationChannelRecord['property'],
      sampler: samplerRecord,
    });
  }
  return ok(channels);
}

/**
 * Parse glTF animations[] array into GltfAnimationClipRecord[].
 * LINEAR, STEP and CUBICSPLINE retain the shared sampler layout.
 */
export function parseAnimation(
  animationsJson: readonly AnimationJson[] | undefined,
  nodesJson: readonly { readonly name?: string; readonly children?: readonly number[] }[],
  accessors: readonly AccessorJson[],
  bufferViews: readonly BufferViewJson[],
  buffers: readonly Uint8Array[],
): Result<readonly GltfAnimationClipRecord[], GltfError> {
  if (!animationsJson || animationsJson.length === 0) return ok([]);
  const clips: GltfAnimationClipRecord[] = [];
  const parentOf = buildNodeParentMap(nodesJson);
  const nodeByPath = new Map<string, number>();
  const pathById = new Map<AnimationTargetIdValue, string>();

  for (let animIdx = 0; animIdx < animationsJson.length; animIdx++) {
    const anim = animationsJson[animIdx];
    if (anim === undefined) continue;
    const samplers = decodeAnimationSamplers(
      animIdx,
      anim.samplers,
      accessors,
      bufferViews,
      buffers,
    );
    if (!samplers.ok) return samplers;
    const channels = decodeAnimationChannels(
      animIdx,
      anim,
      samplers.value,
      nodesJson,
      parentOf,
      accessors,
      nodeByPath,
      pathById,
    );
    if (!channels.ok) return channels;
    let duration = 0;
    for (const ch of channels.value) {
      const last = ch.sampler.input[ch.sampler.input.length - 1];
      if (last !== undefined && last > duration) duration = last;
    }
    const name = anim.name?.trim();
    clips.push({ ...(name ? { name } : {}), duration, channels: channels.value });
  }
  return ok(clips);
}

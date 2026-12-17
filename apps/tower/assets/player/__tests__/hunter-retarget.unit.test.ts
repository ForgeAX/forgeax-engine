import { deriveAnimationTargetId } from '@forgeax/engine/animation/target-id';
import type { MeshAsset } from '@forgeax/engine/types';
import { describe, expect, it } from 'vitest';
import {
  HUNTER_BIND,
  HUNTER_INDEX as I,
  HUNTER_PARENT,
  HUNTER_PATHS,
  HUNTER_SWORD,
  HUNTER_WEAPON_PATH,
} from '../contracts/hunter-bind.ts';
import { PLAYER_ACTION_CLIPS, sampleActionClip } from '../rig/anim-clips.ts';
import { evaluateSkeletonWorldPoses } from '../rig/anim-blender.ts';
import { HUNTER_ACTIONS, bakeHunterClip } from '../rig/hunter-clips.ts';
import { retargetHunter, transformPoint, hunterPalmPoint } from '../rig/hunter-pose.ts';
import { vec3Distance, quatRotateVec3, quatMultiply } from '../rig/two-bone-ik.ts';
import motionPack from '../ashen-hunter/hunter-motion.pack.ts';
import { publish } from '../ashen-hunter/publish.mjs';
import type { PlayerActionState } from '../contracts/combat-contract.ts';

describe('Ashen Hunter skin and action retarget', () => {
  it('publishes the palette actually indexed by all four deforming meshes, plus one rigid blade', () => {
    const p = publish();
    expect(p.names).toEqual(HUNTER_BIND.map((b) => b[0]));
    expect(Object.keys(p.meshes).sort()).toEqual(['Body', 'Coat', 'Greatsword', 'Hat', 'Scarf']);
    let tris = 0,
      batches = 0;
    for (const [name, { mesh: author }] of Object.entries(p.meshes)) {
      const mesh = p.assets['mesh/' + name.toLowerCase()] as MeshAsset;
      expect(mesh.indices!.length).toBe(author.indices!.length);
      batches += mesh.submeshes.length;
      tris += mesh.indices!.length / 3;
      if (name === 'Greatsword') {
        expect(mesh.attributes.skinIndex).toBeUndefined();
        continue;
      }
      const j = mesh.attributes.skinIndex as Uint16Array,
        w = mesh.attributes.skinWeight as Float32Array;
      expect(j.length).toBe(w.length);
      expect(j.some((n) => n >= p.names.length)).toBe(false);
      let maxDelta = 0;
      for (let i = 0; i < w.length; i += 4)
        maxDelta = Math.max(maxDelta, Math.abs(w[i] + w[i + 1] + w[i + 2] + w[i + 3] - 1));
      expect(maxDelta).toBeLessThan(1e-6);
    }
    expect(tris).toBe(44313);
    expect(batches).toBeLessThanOrEqual(20);
  });
  it('keeps real arm lengths and both palms on one rigid blade through every fully engaged frame, after world translation and yaw', () => {
    let locked = 0,
      open = 0,
      maxError = 0;
    for (const state of HUNTER_ACTIONS)
      for (let i = 0; i <= 60; i++) {
        const phase = i / 60,
          control = evaluateSkeletonWorldPoses(sampleActionClip(state, phase), {
            rootPos: [2, 0.7, -3],
            rootYawRad: 1.23,
          });
        const p = retargetHunter(control, state, phase);
        for (const side of ['L', 'R'] as const) {
          for (const [a, b] of [
            [I[`upperarm.${side}`], I[`forearm.${side}`]],
            [I[`forearm.${side}`], I[`hand.${side}`]],
          ] as const) {
            maxError = Math.max(
              maxError,
              Math.abs(
                vec3Distance(p.world[a].pos, p.world[b].pos) -
                  vec3Distance(HUNTER_BIND[a][2], HUNTER_BIND[b][2]),
              ),
            );
          }
        }
        // Reconstruct from the attachment/ECS transform, independently of retarget's reported errors.
        const r = p.world[I['hand.R']],
          sword = {
            pos: transformPoint(r, p.swordInHand.pos),
            rot: quatMultiply(r.rot, p.swordInHand.rot),
          };
        maxError = Math.max(
          maxError,
          vec3Distance(hunterPalmPoint(p, -1), transformPoint(sword, HUNTER_SWORD.main)),
          vec3Distance(p.bladeTip, transformPoint(sword, HUNTER_SWORD.tip)),
          vec3Distance(p.bladeBase, transformPoint(sword, HUNTER_SWORD.bladeBase)),
        );
        if (p.supportWeight >= 0.99999) {
          locked++;
          maxError = Math.max(
            maxError,
            vec3Distance(hunterPalmPoint(p, 1), transformPoint(sword, HUNTER_SWORD.support)),
          );
        }
        if (state === 'estus_drink' && p.supportWeight === 0 && p.supportError > 0.075) open++;
        if (
          p.local.length !== HUNTER_BIND.length ||
          p.local.some((t) => !t.rot.every(Number.isFinite) || !t.pos.every(Number.isFinite))
        )
          throw Error('invalid pose ' + state + '@' + phase);
      }
    expect(locked).toBeGreaterThan(700);
    expect(open).toBeGreaterThan(15);
    expect(maxError).toBeLessThan(0.002);
  });
  it('drives the actual cloth panels, sash and fingers, and keeps the authored character hierarchy reconstructable during a tumble', () => {
    const evalAt = (state: PlayerActionState, phase: number) =>
      retargetHunter(evaluateSkeletonWorldPoses(sampleActionClip(state, phase)), state, phase);
    const idle = evalAt('idle', 0.2),
      roll = evalAt('roll', 0.42),
      drink = evalAt('estus_drink', 0.51);
    for (const n of ['tail.0.upper', 'tail.5.lower', 'sash.0.top'] as const)
      expect(
        vec3Distance(
          quatRotateVec3(idle.local[I[n]].rot, [0, -1, 0]),
          quatRotateVec3(roll.local[I[n]].rot, [0, -1, 0]),
        ),
      ).toBeGreaterThan(0.07);
    expect(
      vec3Distance(
        quatRotateVec3(idle.local[I['finger1.L']].rot, [0, -1, 0]),
        quatRotateVec3(drink.local[I['finger1.L']].rot, [0, -1, 0]),
      ),
    ).toBeGreaterThan(0.1);
    expect(vec3Distance(drink.world[I.flask].pos, hunterPalmPoint(drink, 1))).toBeLessThan(0.002);
    expect(vec3Distance(drink.world[I.flask].pos, drink.world[I.head].pos)).toBeLessThan(0.22);
    const end = evalAt('death', 1);
    expect(end.bladeTip[1]).toBeGreaterThan(-0.025);
    for (let i = 1; i < HUNTER_BIND.length; i++)
      expect(
        vec3Distance(
          transformPoint(roll.world[HUNTER_PARENT[i]], roll.local[i].pos),
          roll.world[i].pos,
        ),
      ).toBeLessThan(1e-5);
  });
  it('cooks one finite, time-ordered, independently playable take for every controller clip', async () => {
    const built = await motionPack.build({
      packageId: motionPack.packageId,
      readByGuid: () => undefined as never,
    });
    const clips = built.unwrap();
    const ids = [...HUNTER_PATHS, HUNTER_WEAPON_PATH].map(deriveAnimationTargetId);
    const key = (state: PlayerActionState) => 'animation-clip/' + state.replaceAll('_', '-');
    const asBytes = (array: Float32Array) =>
      Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    expect(Object.keys(clips)).toHaveLength(25);
    expect(Object.keys(clips)).toEqual(HUNTER_ACTIONS.map(key));
    for (const s of HUNTER_ACTIONS) {
      const c = bakeHunterClip(s);
      const published = clips[key(s)];
      if (published?.kind !== 'animation-clip' || !('channels' in published)) {
        throw Error('Missing native take: ' + s);
      }
      expect(published.duration).toBe(PLAYER_ACTION_CLIPS[s].durationSec);
      expect(published.channels).toHaveLength((HUNTER_BIND.length + 1) * 2);
      for (const [i, t] of c.tracks.entries()) {
        const channel = published.channels[i];
        const { input, output, interpolation } = channel.sampler;
        if (
          channel.targetId !== ids[t.node] ||
          channel.property !== t.property ||
          interpolation !== 'LINEAR' ||
          !(input instanceof Float32Array) ||
          !(output instanceof Float32Array) ||
          !asBytes(input).equals(asBytes(t.times)) ||
          !asBytes(output).equals(asBytes(t.values))
        )
          throw Error('Native take differs from the action solver: ' + s);
        if (
          !t.values.every(Number.isFinite) ||
          !t.times.every((v, i, a) => (i === 0 ? v === 0 : v > a[i - 1])) ||
          t.values.length !== t.times.length * (t.property === 'rotation' ? 4 : 3)
        )
          throw Error(s + ': bad track ' + t.node);
      }
    }
  });
});

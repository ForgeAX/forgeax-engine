import { describe, expect, it, vi } from 'vitest';
import { Fxp1CharacterController } from '../fxp1/entities.js';
import { encodeUpsertKcc } from '../fxp1/wire-codec.js';
import { FXP1_OP, Fxp1StreamEncoder } from '../fxp1-binary.js';
import * as physicsExports from '../index.js';
import { DEFAULT_CHARACTER_UP, RapierCharacterControllers } from '../rapier.js';

describe('character up direction contract', () => {
  it('forwards custom up and restores default Y-up on reused cached controllers', () => {
    interface MockController {
      up: { x: number; y: number; z: number };
      setOffset(offset: number): void;
      setUp(up: { x: number; y: number; z: number }): void;
      setMaxSlopeClimbAngle(angle: number): void;
      setMinSlopeSlideAngle(angle: number): void;
      setSlideEnabled(value: boolean): void;
      setApplyImpulsesToDynamicBodies(value: boolean): void;
      disableAutostep(): void;
      enableAutostep(height: number, width: number, dynamic: boolean): void;
      disableSnapToGround(): void;
      enableSnapToGround(distance: number): void;
    }

    const controllers = new RapierCharacterControllers<MockController>();

    const created: MockController[] = [];
    const mockWorld = {
      createCharacterController: vi.fn((): MockController => {
        const ctrl: MockController = {
          up: { x: 0, y: 1, z: 0 },
          setOffset: vi.fn(),
          setUp: vi.fn((v: { x: number; y: number; z: number }) => {
            ctrl.up = { ...v };
          }),
          setMaxSlopeClimbAngle: vi.fn(),
          setMinSlopeSlideAngle: vi.fn(),
          setSlideEnabled: vi.fn(),
          setApplyImpulsesToDynamicBodies: vi.fn(),
          disableAutostep: vi.fn(),
          enableAutostep: vi.fn(),
          disableSnapToGround: vi.fn(),
          enableSnapToGround: vi.fn(),
        };
        created.push(ctrl);
        return ctrl;
      }),
      removeCharacterController: vi.fn(),
    };

    const cc = {
      offset: 0.01,
      maxSlopeClimbDeg: 45,
      minSlopeSlideDeg: 30,
      autoStepMaxHeight: 0.3,
      autoStepMinWidth: 0.2,
      snapToGroundDist: 0.2,
      grounded: false,
    };

    const ctrl = controllers.configure(mockWorld, 1, cc, true, { x: 1, y: 0, z: 0 });
    expect(ctrl.up).toEqual({ x: 1, y: 0, z: 0 });
    expect(mockWorld.createCharacterController).toHaveBeenCalledTimes(1);

    // Reusing the cached controller with omitted up restores DEFAULT_CHARACTER_UP.
    const same = controllers.configure(mockWorld, 1, cc, true);
    expect(same).toBe(ctrl);
    expect(same.up).toEqual(DEFAULT_CHARACTER_UP);
    expect(mockWorld.createCharacterController).toHaveBeenCalledTimes(1);
  });

  it('normalizes valid up on Fxp1CharacterController, skips duplicate dirtying, and encodes kccUp', () => {
    let dirtyCount = 0;
    const host = {
      markKccConfigDirty() {
        dirtyCount += 1;
      },
    } as unknown as ConstructorParameters<typeof Fxp1CharacterController>[0];

    const kcc = new Fxp1CharacterController(host, 1, 0.01);
    expect(kcc.up()).toEqual({ x: 0, y: 1, z: 0 });

    // Setting identical default Y-up does not mark config dirty.
    kcc.setUp({ x: 0, y: 1, z: 0 });
    expect(dirtyCount).toBe(0);

    // Setting an unnormalized finite vector normalizes it and marks dirty once.
    kcc.setUp({ x: 3, y: 4, z: 0 });
    expect(dirtyCount).toBe(1);
    expect(kcc.up().x).toBeCloseTo(0.6, 6);
    expect(kcc.up().y).toBeCloseTo(0.8, 6);
    expect(kcc.up().z).toBeCloseTo(0, 6);

    // Setting the same direction again does not dirty.
    kcc.setUp({ x: 6, y: 8, z: 0 });
    expect(dirtyCount).toBe(1);

    // Verify FXP1 wire encoding writes the trailing up vector.
    const enc = new Fxp1StreamEncoder();
    enc.reset(0);
    encodeUpsertKcc(enc, 7, kcc.config);
    const bytes = enc.finish();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Header is 16 bytes; record header is 8 bytes (u16 op, u16 flags, u32 len).
    expect(view.getUint16(16, true)).toBe(FXP1_OP.UPSERT_KCC);
    const payloadLen = view.getUint32(20, true);
    expect(payloadLen).toBe(48);
    // Trailing 12 bytes are up.x, up.y, up.z (offset 24 + 36 = 60).
    expect(view.getFloat32(60, true)).toBeCloseTo(0.6, 5);
    expect(view.getFloat32(64, true)).toBeCloseTo(0.8, 5);
    expect(view.getFloat32(68, true)).toBeCloseTo(0, 5);
  });

  it('preserves v5 CharacterMotor retirement (D24)', () => {
    expect('CharacterMotor' in physicsExports).toBe(false);
    expect('stepCharacterMotor' in physicsExports).toBe(false);
  });
});

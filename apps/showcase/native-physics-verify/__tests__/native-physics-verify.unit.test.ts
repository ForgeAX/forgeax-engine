import { describe, expect, it } from 'vitest';
import {
  decodeFxp1ExecResponse,
  decodeFxp1QueryResponseHeader,
  FXP1_CMD_MAGIC,
  FXP1_QUERY_MAGIC,
  FXP1_QUERY_RESP_MAGIC,
  FXP1_RESP_MAGIC,
  Fxp1CmdFlags,
  Fxp1CommandEncoder,
  Fxp1Opcode,
  Fxp1QueryEncoder,
  Fxp1SectionBit,
  resolveNativePhysicsCAbi,
} from '../src/backend/fxp1-codec.ts';
import { runAblationSuite } from '../src/bench/ablation-runner.ts';
import { runVerificationSuite } from '../src/cases/index.ts';
import { generateOfflineSingleFileHtml } from '../src/html-dashboard/render-html.ts';
import { generateMergedOfflineSingleFileHtml } from '../src/html-dashboard/render-merged-html.ts';

describe('FXP1 binary wire contract & C-ABI host resolution', () => {
  it('encodes 4-byte aligned FXP1 commands and decodes FXPR poses + counters sections', () => {
    const enc = new Fxp1CommandEncoder();
    enc.pushRecord(Fxp1Opcode.UPSERT_RIGID_BODY, new Uint8Array([1, 2, 3]));
    enc.pushStep(1 / 60);
    const cmdBytes = enc.finish(Fxp1CmdFlags.emitCounters | Fxp1CmdFlags.emitContactEvents);

    const cmdDv = new DataView(cmdBytes.buffer, cmdBytes.byteOffset, cmdBytes.byteLength);
    expect(cmdDv.getUint32(0, true)).toBe(FXP1_CMD_MAGIC);
    expect(cmdDv.getUint16(4, true)).toBe(1);
    expect(cmdDv.getUint32(8, true)).toBe(2);
    expect(cmdBytes.byteLength % 4).toBe(0);

    // Construct synthetic FXPR response: 1 active pose (32 B) + counters section (32 B)
    const resp = new Uint8Array(32 + 32 + 32);
    const rdv = new DataView(resp.buffer);
    rdv.setUint32(0, FXP1_RESP_MAGIC, true);
    rdv.setUint16(4, 1, true);
    rdv.setUint16(6, 0, true);
    rdv.setUint32(8, 1, true); // activePoseCount
    rdv.setUint32(24, Fxp1SectionBit.poses | Fxp1SectionBit.counters, true);
    rdv.setUint32(28, 1, true); // awakeDynamicBodyCount

    // Pose 0: entityKey=42, pos=(1.5, 2.5, -3.5), quat=(0,0,0,1)
    rdv.setUint32(32, 42, true);
    rdv.setFloat32(36, 1.5, true);
    rdv.setFloat32(40, 2.5, true);
    rdv.setFloat32(44, -3.5, true);
    rdv.setFloat32(60, 1.0, true);

    // Counters (8 x f32) at offset 64
    rdv.setFloat32(64, 1.85, true); // stepTotalMs
    rdv.setFloat32(68, 0.2, true); // broadPhaseMs
    rdv.setFloat32(72, 0.35, true); // narrowPhaseMs
    rdv.setFloat32(76, 0.1, true); // islandMs
    rdv.setFloat32(80, 0.95, true); // solverMs
    rdv.setFloat32(84, 0.15, true); // ccdMs
    rdv.setFloat32(88, 0.1, true); // userSyncMs
    rdv.setFloat32(92, 1.0, true); // usedParallelFlag

    const decoded = decodeFxp1ExecResponse(resp);
    expect(decoded.errorCode).toBe(0);
    expect(decoded.activePoseCount).toBe(1);
    expect(decoded.poseEntityKeys[0]).toBe(42);
    expect(decoded.posesF32[0]).toBeCloseTo(1.5, 5);
    expect(decoded.posesF32[6]).toBeCloseTo(1.0, 5);
    expect(decoded.counters?.solverMs).toBeCloseTo(0.95, 5);
    expect(decoded.counters?.usedParallelFlag).toBe(true);
  });

  it('encodes FXPQ batch raycast queries and resolves snake_case C-ABI hosts', () => {
    const qEnc = new Fxp1QueryEncoder();
    qEnc.pushRaycast3D([0, 5, 0], [0, -1, 0], 10);
    const qBytes = qEnc.finish();
    const qDv = new DataView(qBytes.buffer, qBytes.byteOffset, qBytes.byteLength);
    expect(qDv.getUint32(0, true)).toBe(FXP1_QUERY_MAGIC);
    expect(qDv.getUint32(8, true)).toBe(1);

    const qr = new Uint8Array(16);
    const qrDv = new DataView(qr.buffer);
    qrDv.setUint32(0, FXP1_QUERY_RESP_MAGIC, true);
    qrDv.setUint16(4, 1, true);
    qrDv.setUint16(6, 0, true);
    qrDv.setUint32(8, 1, true);
    qrDv.setUint32(12, 16, true);
    expect(decodeFxp1QueryResponseHeader(qr).resultCount).toBe(1);

    const mockHost = {
      physics_create_world: () => 77n,
      physics_dispose_world: () => undefined,
      physics_exec_batch_fxp1: () => new Uint8Array(32),
      physics_query_fxp1: () => qr,
      physics_snapshot: () => new Uint8Array([9, 8, 7]),
      physics_restore: () => true,
      physics_capabilities_json: () =>
        JSON.stringify({
          backend: 'native-rust',
          dim: 3,
          arch: 'aarch64',
          os: 'macos',
          simdEnabled: true,
          simdIsa: 'neon',
          simdWidth: 4,
          softSimdQuads: true,
          parallelCompiled: true,
          parallelEnabled: true,
          poolThreads: 4,
          parallelThreshold: 96,
        }),
    };
    const binding = resolveNativePhysicsCAbi(mockHost);
    expect(binding).not.toBeNull();
    const h = binding!.createWorld(3, {
      gravity: [0, -9.81, 0],
      dt: 1 / 60,
      solverIterations: 4,
      deterministic: false,
      simdMode: 'auto',
      softSimdQuads: true,
      parallelThreads: 4,
      parallelBodyThreshold: 96,
    });
    expect(h).toBe(77n);
    const cap = binding!.capabilities(h);
    expect(cap.backend).toBe('native-rust');
    expect(cap.simdIsa).toBe('neon');
    expect(cap.simdWidth).toBe(4);
    expect(cap.wasmArtifactsLoaded).toBe(0);
  });
});

describe('V1-V6 automated verification & offline single-file HTML report generator', () => {
  it(
    'passes all V1-V6 physics assertions and generates an offline single-file SVG/Canvas dashboard',
    async () => {
      const verification = await runVerificationSuite({
        platformTag: 'vitest-unit',
      });
      for (const c of verification.cases) {
        expect(c.passed, `${c.id} failed: ${JSON.stringify(c.checks)}`).toBe(true);
        expect(c.nanCount).toBe(0);
        expect(c.tunnelingCount).toBe(0);
      }
      expect(verification.allCasesPassed).toBe(true);

      const benchmark = await runAblationSuite({
        platformTag: 'vitest-unit',
        scenarios: ['S1-64'],
        warmupFrames: 4,
        sampledFrames: 8,
      });
      const html = generateOfflineSingleFileHtml(verification, benchmark);
      expect(html).toContain('<svg');
      expect(html).toContain('<canvas id="thermal-canvas"');
      expect(html).toContain('Stage Bottleneck Breakdown');
      expect(html).toContain('L0 → L4 Progressive Optimization Waterfall');
      expect(html).toContain('S1 Body-Count Scaling');
      expect(html).toContain('V1–V6 Real Rendered Keyframe Captures');
      expect(html).not.toMatch(/src="https?:/i);
      expect(html).not.toMatch(/href="https?:/i);

      const mergedHtml = generateMergedOfflineSingleFileHtml([
        { verification, benchmark },
        {
          verification: { ...verification, platformTag: 'vitest-unit-mobile' },
          benchmark: { ...benchmark, platformTag: 'vitest-unit-mobile' },
        },
      ]);
      expect(mergedHtml).toContain('data-platform-tab="vitest-unit"');
      expect(mergedHtml).toContain('data-platform-tab="vitest-unit-mobile"');
      expect(mergedHtml).toContain('id="master-thermal-canvas"');
    },
    60_000,
  );
});

import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { createDefaultVerification3DSession } from './backend/backend-adapter.ts';
import type { ActiveVerificationCase } from './cases/case-contract.ts';
import { getVerificationCase, runVerificationSuite } from './cases/index.ts';
import type { VerificationCaseId } from './types.ts';

async function bootstrapInteractiveShowcase(): Promise<void> {
  if (typeof document === 'undefined') return;
  const canvas = document.getElementById('physics-canvas') as HTMLCanvasElement | null;
  const hud = document.getElementById('status-hud');
  if (!canvas) return;

  const setHud = (msg: string) => {
    if (hud) hud.textContent = msg;
  };

  const hostRes = await createKernelCompatRenderer(canvas);
  if (!hostRes.ok) {
    setHud(`Renderer init failed: ${hostRes.error.message}`);
    return;
  }
  const { renderer, assets } = hostRes.value;

  let activeSession = await createDefaultVerification3DSession();
  let activeCase: ActiveVerificationCase | null = null;
  let activeLease: unknown = null;
  let tick = 0;
  let animHandle = 0;

  const mountCase = async (id: VerificationCaseId) => {
    cancelAnimationFrame(animHandle);
    activeCase?.dispose();
    activeSession.dispose();

    activeSession = await createDefaultVerification3DSession();
    const def = getVerificationCase(id);
    activeCase = await def.create(activeSession, assets);
    const attached = renderer.attach(activeCase.world);
    if (!attached.ok) {
      setHud(`Attach failed: ${String(attached.error.code)}`);
      return;
    }
    activeLease = attached.value;
    tick = 0;
    const cap = activeSession.capabilities();
    setHud(
      `Case ${id}: ${def.title}\nBackend: ${cap.backend} (${cap.simdIsa}, width=${cap.simdWidth}, threads=${cap.poolThreads})`,
    );

    const loop = async () => {
      if (!activeCase || !activeLease) return;
      if (tick < activeCase.totalFrames) {
        activeCase.stepFrame(tick);
        tick += 1;
      } else if (tick === activeCase.totalFrames) {
        tick += 1;
        const result = await activeCase.finish(tick * 16.67);
        const summary = result.checks
          .map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}`)
          .join('\n');
        setHud(
          `${id} ${result.passed ? 'ALL CHECKS PASSED' : 'FAILED'} (NaN=${result.nanCount}, DebugFloats=${result.debugLineFloatCount})\n${summary}`,
        );
      }
      const submitted = renderer.draw({ source: activeLease as never });
      if (submitted.ok) {
        await submitted.value.completed;
      }
      animHandle = requestAnimationFrame(() => {
        void loop();
      });
    };
    void loop();
  };

  const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-case]');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      buttons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const cid = (btn.dataset.case ?? 'V1') as VerificationCaseId;
      void mountCase(cid);
    });
  });

  const runAllBtn = document.getElementById('btn-run-all');
  runAllBtn?.addEventListener('click', () => {
    void (async () => {
      setHud('Running automated V1-V6 + deterministic parity suite...');
      const report = await runVerificationSuite({
        platformTag: 'browser-interactive',
      });
      const lines = report.cases.map(
        (c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.id}: ${c.checks.length} assertions (NaN=${c.nanCount})`,
      );
      setHud(
        `Suite Complete (${report.allCasesPassed ? 'ALL PASS' : 'FAIL'}):\n${lines.join('\n')}`,
      );
    })();
  });

  await mountCase('V1');
}

void bootstrapInteractiveShowcase();

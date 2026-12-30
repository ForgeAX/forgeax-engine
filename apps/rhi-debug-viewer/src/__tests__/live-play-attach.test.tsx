import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import zhLocale from '../locales/zh.json';

if (typeof globalThis.ResizeObserver === 'undefined') {
  class TestResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: TestResizeObserver });
}

afterEach(() => {
  cleanup();
});

describe('RHI Debug viewer View Play attach actions', () => {
  it('renders 1-click Start/Restart Play with RHI Capture actions in EN and ZH with stage transitions', async () => {
    const onLiveCapture = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        code: 'play-rhi-capture-disabled',
        hint: 'Restart Play with RHI Capture enabled.',
        canArmPlayRhi: true,
        playRunning: true,
        startCommand: 'pnpm exec forgeax dev start --root "/tmp/game" --rhi-capture true',
      })
      .mockResolvedValueOnce({
        ok: false as const,
        code: 'live-not-running',
        hint: 'Start View Play or live dev.',
        canArmPlayRhi: true,
        startCommand: 'pnpm exec forgeax dev start --root "/tmp/game" --rhi-capture true',
      });
    const observedStages: string[] = [];
    let releaseArm!: () => void;
    const onArmPlayRhiAndCapture = vi.fn(
      async (onStage?: (stage: 'starting-play' | 'restarting-play' | 'capturing') => void) => {
        onStage?.('restarting-play');
        observedStages.push('restarting-play');
        await new Promise<void>((resolve) => {
          releaseArm = resolve;
        });
        onStage?.('capturing');
        observedStages.push('capturing');
        return {
          ok: false as const,
          code: 'capture-unavailable',
          hint: 'Synthetic completion.',
        };
      },
    );

    const { container, rerender } = render(
      <App
        locale="en"
        onLiveCapture={onLiveCapture}
        onArmPlayRhiAndCapture={onArmPlayRhiAndCapture}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /capture live frame/i }));
    const restartBtn = await screen.findByRole('button', {
      name: /restart play with rhi capture/i,
    });
    expect(restartBtn.getAttribute('data-forgeax-arm-play-rhi')).toBe('true');

    rerender(
      <App
        locale="zh"
        onLiveCapture={onLiveCapture}
        onArmPlayRhiAndCapture={onArmPlayRhiAndCapture}
      />,
    );
    expect(screen.getByRole('button', { name: zhLocale.restartPlayWithRhi })).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: zhLocale.restartPlayWithRhi }));
    await waitFor(() => {
      expect(
        container.querySelector('[data-forgeax-live-capture-stage="restarting-play"]'),
      ).not.toBeNull();
    });
    releaseArm();
    await waitFor(() => {
      expect(observedStages).toEqual(['restarting-play', 'capturing']);
    });

    fireEvent.click(screen.getByRole('button', { name: zhLocale.captureLive }));
    expect(await screen.findByRole('button', { name: zhLocale.startPlayWithRhi })).not.toBeNull();
  });

  it('omits arm button and dev-start command when busy', async () => {
    const onLiveCapture = vi.fn(async () => ({
      ok: false as const,
      code: 'capture-busy',
      hint: 'Live CPU profile capture is currently running; wait for it to finish and retry.',
      busy: true,
      canArmPlayRhi: true,
      playRunning: true,
    }));
    const onArmPlayRhiAndCapture = vi.fn();
    const { container } = render(
      <App
        locale="en"
        onLiveCapture={onLiveCapture}
        onArmPlayRhiAndCapture={onArmPlayRhiAndCapture}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /capture live frame/i }));
    await waitFor(() => {
      const banner = container.querySelector('[data-forgeax-live-guidance="rhi"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('capture-busy');
      expect(banner?.querySelector('[data-forgeax-arm-play-rhi]')).toBeNull();
      expect(banner?.querySelector('.forgeax-inline-command')).toBeNull();
    });
  });
});

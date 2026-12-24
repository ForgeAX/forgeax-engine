import { encodePng } from '@forgeax/engine-image/png';
import { describe, expect, it } from 'vitest';
import { hostStartupDocument } from '../host/startup-source.js';
import {
  LOOK_HIDDEN_UI_SELECTORS,
  LookRequestError,
  parseLookRequest,
  pngExtent,
} from '../live-look.js';

describe('pngExtent', () => {
  it('reads the pixel size from the PNG header and rejects other bytes', () => {
    const png = encodePng(3, 2, new Uint8Array(3 * 2 * 4));
    expect(pngExtent(png)).toEqual({ width: 3, height: 2 });
    expect(() => pngExtent(png.subarray(0, 16))).toThrow('live-look-invalid-capture');
    expect(() => pngExtent(new Uint8Array(64))).toThrow('live-look-invalid-capture');
  });
});

describe('parseLookRequest', () => {
  it('hides every host overlay the startup document mounts over the canvas', () => {
    // A scene-only capture with the status strip burned in is not scene-only.
    const page = hostStartupDocument('Game', undefined, undefined, undefined);
    for (const selector of LOOK_HIDDEN_UI_SELECTORS.filter((id) => id.startsWith('#forgeax-')))
      expect(page).toContain(`id="${selector.slice(1)}"`);
    expect(LOOK_HIDDEN_UI_SELECTORS).toContain('#forgeax-status');
    expect(LOOK_HIDDEN_UI_SELECTORS).toContain('#game-ui');
  });

  it('accepts play-style viewports, dev-camera-style cameras and hideUi', () => {
    expect(
      parseLookRequest({
        viewports: '390x844,1280x720',
        cameras: [{ name: 'top', position: [0, 30, 0.1], target: [0, 0, 0] }],
        hideUi: true,
      }),
    ).toEqual({
      viewports: [
        { width: 390, height: 844 },
        { width: 1280, height: 720 },
      ],
      cameras: [{ name: 'top', position: [0, 30, 0.1], target: [0, 0, 0] }],
      hideUi: true,
    });
    expect(parseLookRequest({})).toEqual({});
  });

  it('accepts samples as pixel pairs of the view PNG', () => {
    expect(
      parseLookRequest({
        samples: [
          [640, 360],
          [0, 0],
        ],
      }),
    ).toEqual({
      samples: [
        { x: 640, y: 360 },
        { x: 0, y: 0 },
      ],
    });
  });

  it.each([
    [{ viewports: '390' }, 'live-look-invalid-viewports'],
    [{ cameras: [] }, 'live-look-invalid-cameras'],
    [{ cameras: [{ position: [0, 1, 2] }] }, 'live-look-invalid-camera'],
    [
      { cameras: [{ position: [0, 1, 2], target: [0, 0, 0], lens: null }] },
      'live-look-invalid-camera',
    ],
    [
      { cameras: [{ position: [0, 1, 2], target: [0, 0, 0], lens: { fov: 44 } }] },
      'live-look-invalid-camera',
    ],
    [
      { cameras: [{ position: [0, 1, 2], target: [0, 0, 0], lens: { fov: 0 } }] },
      'live-look-invalid-camera',
    ],
    [
      { cameras: [{ position: [0, 1, 2], target: [0, 0, 0], lens: { near: 10, far: 5 } }] },
      'live-look-invalid-camera',
    ],
    [
      { cameras: [{ position: [0, 1, 2], target: [0, 0, 0], lens: { projection: 'fisheye' } }] },
      'live-look-invalid-camera',
    ],
    [{ hideUi: 'yes' }, 'live-look-invalid-hide-ui'],
    [{ samples: [] }, 'live-look-invalid-samples'],
    [{ samples: [[1]] }, 'live-look-invalid-samples'],
    [{ samples: [[1.5, 2]] }, 'live-look-invalid-samples'],
    [{ samples: [[-1, 2]] }, 'live-look-invalid-samples'],
    [{ samples: [{ x: 1, y: 2 }] }, 'live-look-invalid-samples'],
    [{ samples: Array.from({ length: 33 }, () => [1, 1]) }, 'live-look-too-many-samples'],
    [
      {
        viewports: '400x400,500x500,600x600',
        cameras: [1, 2, 3].map((x) => ({ position: [x, 1, 1], target: [0, 0, 0] })),
      },
      'live-look-too-many-views',
    ],
  ])('rejects %j before touching the live instance', (input, code) => {
    expect(() => parseLookRequest(input)).toThrow(LookRequestError);
    try {
      parseLookRequest(input);
    } catch (error) {
      expect((error as LookRequestError).code).toBe(code);
    }
  });
});

describe('dev look --view', () => {
  it('accepts final and luminance and rejects other views', () => {
    expect(parseLookRequest({ view: 'final' })).toEqual({});
    expect(parseLookRequest({ view: 'luminance' })).toEqual({ view: 'luminance' });
    expect(() => parseLookRequest({ view: 'depth' })).toThrow(LookRequestError);
  });
});

describe('dev look camera.file, --flat-names, and --settle-frames', () => {
  it('accepts valid relative camera.file paths and auto-appends .png', () => {
    expect(
      parseLookRequest({
        cameras: [
          { name: 'hero', file: 'hero', position: [0, 2, 5], target: [0, 1, 0] },
          { name: 'detail', file: 'angles/closeup.png', position: [1, 1, 2], target: [0, 1, 0] },
        ],
        flatNames: true,
        settleFrames: 4,
      }),
    ).toEqual({
      cameras: [
        { name: 'hero', file: 'hero.png', position: [0, 2, 5], target: [0, 1, 0] },
        { name: 'detail', file: 'angles/closeup.png', position: [1, 1, 2], target: [0, 1, 0] },
      ],
      flatNames: true,
      settleFrames: 4,
    });
    expect(parseLookRequest({ settleFrames: 0 })).toEqual({ settleFrames: 0 });
  });

  it.each([
    [
      { cameras: [{ file: '../escape.png', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      { cameras: [{ file: 'sub/../../escape', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      { cameras: [{ file: '/abs/hero.png', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      { cameras: [{ file: 'C:\\temp\\hero.png', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      { cameras: [{ file: 'shots/', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      { cameras: [{ file: '   ', position: [0, 1, 2], target: [0, 0, 0] }] },
      'live-look-invalid-file',
    ],
    [
      {
        cameras: [
          { file: 'hero', position: [0, 1, 2], target: [0, 0, 0] },
          { file: 'Hero.png', position: [1, 1, 2], target: [0, 0, 0] },
        ],
      },
      'live-look-file-collision',
    ],
    [
      {
        viewports: '1280x720,640x360',
        cameras: [{ file: 'hero.png', position: [0, 1, 2], target: [0, 0, 0] }],
      },
      'live-look-file-collision',
    ],
    [{ flatNames: 'yes' }, 'live-look-invalid-flat-names'],
    [{ settleFrames: -1 }, 'live-look-invalid-settle-frames'],
    [{ settleFrames: 1.5 }, 'live-look-invalid-settle-frames'],
    [{ settleFrames: 121 }, 'live-look-invalid-settle-frames'],
    [{ settleFrames: '4' }, 'live-look-invalid-settle-frames'],
  ])('rejects invalid file / flatNames / settleFrames input %j', (input, code) => {
    expect(() => parseLookRequest(input)).toThrow(LookRequestError);
    try {
      parseLookRequest(input);
    } catch (error) {
      expect((error as LookRequestError).code).toBe(code);
    }
  });
});

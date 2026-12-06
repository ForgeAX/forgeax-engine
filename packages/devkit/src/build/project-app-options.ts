import { resolveEngineStartup } from '@forgeax/engine-app/configuration';
import { validateAssetBudgetBytes } from '@forgeax/engine-assets-runtime';
import { copyPackData } from '@forgeax/engine-pack/runtime';
import { validateDynamicGeometryMeshBudget, validateRenderProfile } from '@forgeax/engine-render';
import { assertTextureMipSkip } from '@forgeax/engine-render/internal';
import { DEFAULT_LOAD_PROGRESS_LABELS } from '@forgeax/engine-types';
import { executionWorkers } from '../execution-workers.js';
import { validateRenderFeatureContributions } from '../host/render-feature-contributions.js';
import { validateStartupUi } from '../host/startup-ui.js';
import type { DevKitAppOptions } from '../plugin-build.js';

const LOADING_LABEL_KEYS = new Set(Object.keys(DEFAULT_LOAD_PROGRESS_LABELS));
const HOST_LABEL_KEYS = new Set(Object.keys(DEFAULT_LOAD_PROGRESS_LABELS.host));

function validateRenderTaskYield(value: unknown): void {
  if (value !== undefined && value !== 'none' && value !== 'features')
    throw new TypeError("devkitAppOptions.renderTaskYield must be 'none' or 'features'");
}

/** Background requests in flight: an integer 1..4, matching the RHI bound; no clamping. */
function validateBackgroundPipelineLibraryConcurrency(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 4)
    throw new TypeError(
      'devkitAppOptions.backgroundPipelineLibraryConcurrency must be an integer in 1..4',
    );
}

/** Host text is closed; apps may add phase ids to the progress-label map. */
function validateLoadingLabels(value: unknown): void {
  if (value === undefined) return;
  const record = (candidate: unknown): candidate is Record<string, unknown> =>
    typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
  const valid =
    record(value) &&
    Object.entries(value).every(([key, label]) =>
      key === 'phases'
        ? record(label) && Object.values(label).every((name) => typeof name === 'string')
        : key === 'host'
          ? record(label) &&
            Object.entries(label).every(
              ([name, text]) => HOST_LABEL_KEYS.has(name) && typeof text === 'string',
            )
          : LOADING_LABEL_KEYS.has(key) && typeof label === 'string',
    );
  if (!valid)
    throw new TypeError(
      'devkitAppOptions.loadingLabels must contain known text strings, a phases string map, and optional known host text strings',
    );
}

const DESKTOP_PRESENT_MODES = new Set([
  'fifo',
  'fifo-relaxed',
  'mailbox',
  'immediate',
  'auto-vsync',
  'auto-no-vsync',
]);

function validateDesktopOptions(desktop: DevKitAppOptions['desktop']): void {
  if (desktop === undefined) return;
  if (
    typeof desktop !== 'object' ||
    desktop === null ||
    Array.isArray(desktop) ||
    Object.keys(desktop).some(
      (key) => key !== 'width' && key !== 'height' && key !== 'fullscreen' && key !== 'presentMode',
    ) ||
    (desktop.width !== undefined &&
      (!Number.isInteger(desktop.width) || desktop.width <= 0 || desktop.width > 0xffff_ffff)) ||
    (desktop.height !== undefined &&
      (!Number.isInteger(desktop.height) || desktop.height <= 0 || desktop.height > 0xffff_ffff)) ||
    (desktop.fullscreen !== undefined && typeof desktop.fullscreen !== 'boolean') ||
    (desktop.presentMode !== undefined && !DESKTOP_PRESENT_MODES.has(desktop.presentMode))
  )
    throw new TypeError(
      'devkitAppOptions.desktop must contain only positive integer width/height, boolean fullscreen, and valid presentMode',
    );
}

function validateWechatOptions(wechat: DevKitAppOptions['wechat']): void {
  if (wechat !== undefined) {
    if (
      typeof wechat !== 'object' ||
      wechat === null ||
      Array.isArray(wechat) ||
      Object.keys(wechat).some((key) => key !== 'maxRenderShortSide') ||
      (wechat.maxRenderShortSide !== undefined &&
        (!Number.isInteger(wechat.maxRenderShortSide) ||
          wechat.maxRenderShortSide < 0 ||
          wechat.maxRenderShortSide > 0xffff_ffff))
    )
      throw new TypeError(
        'devkitAppOptions.wechat must contain only an unsigned maxRenderShortSide pixel budget',
      );
  }
}

function validateExecutionOptions(value: DevKitAppOptions['execution']): void {
  if (value === undefined) return;
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== 'workers')
  )
    throw new TypeError('devkitAppOptions.execution must contain only the public workers policy');
  if (value.workers !== undefined) executionWorkers(value.workers);
}

function validateTimeOptions(time: DevKitAppOptions['time']): void {
  if (time !== undefined) {
    if (
      typeof time !== 'object' ||
      time === null ||
      Array.isArray(time) ||
      Object.entries(time).some(
        ([key, value]) =>
          (key === 'fixedCatchUp' ? value !== 'substeps' && value !== 'merged' : false) ||
          (key !== 'fixedCatchUp' &&
            (!['fixedDeltaSeconds', 'maxStepsPerUpdate', 'maxDeltaSeconds'].includes(key) ||
              typeof value !== 'number' ||
              !Number.isFinite(value) ||
              value <= 0 ||
              (key === 'maxStepsPerUpdate' && !Number.isSafeInteger(value)))),
      )
    )
      throw new TypeError('devkitAppOptions.time must contain positive finite World time options');
  }
}

function validateEngineConfigurationOption(options: DevKitAppOptions): void {
  if (options.configuration !== undefined) {
    for (const key of [
      'standardProfile',
      'textureMipSkip',
      'assetBudgetBytes',
      'dynamicGeometryMeshBudgetBytes',
      'time',
      'canvasPixelRatio',
      'renderPipelineCapacity',
      'wechat',
    ] as const) {
      if (options[key] !== undefined)
        throw new TypeError(
          `devkitAppOptions.${key} conflicts with configuration; declare that policy in its configuration domain`,
        );
    }
    const checked = resolveEngineStartup(options.configuration, { platform: 'unknown' });
    if (!checked.ok) throw checked.error;
  }
}

type OptionChecks<T> = { [K in keyof T]-?: ((value: T[K]) => void) | null };

/** Keys without a DevKit check still have to pass the data-only projection. */
const appOptionChecks: OptionChecks<Required<DevKitAppOptions>> = {
  configuration: null, // Resolved first so its cross-option conflicts take precedence.
  canvasPixelRatio: validateCanvasPixelRatio,
  execution: validateExecutionOptions,
  renderPipelineCapacity(value) {
    if (value !== 2 && value !== 3 && value !== 4)
      throw new TypeError('devkitAppOptions.renderPipelineCapacity must be 2, 3 or 4');
  },
  renderTaskYield: validateRenderTaskYield,
  renderFeatures: validateRenderFeatureContributions,
  vfxDependencies(value) {
    if (
      !Array.isArray(value) ||
      value.some((id) => typeof id !== 'string' || !id) ||
      new Set(value).size !== value.length
    )
      throw new TypeError(
        'devkitAppOptions.vfxDependencies requires unique selected feature identities',
      );
  },
  backgroundPipelineLibraryConcurrency: validateBackgroundPipelineLibraryConcurrency,
  wechat: validateWechatOptions,
  desktop: validateDesktopOptions,
  time: validateTimeOptions,
  loadingLabels: validateLoadingLabels,
  startupUi: validateStartupUi,
  dynamicGeometryMeshBudgetBytes: validateDynamicGeometryMeshBudget,
  textureMipSkip: assertTextureMipSkip,
  assetBudgetBytes: validateAssetBudgetBytes,
  standardProfile(value) {
    const invalid = validateRenderProfile(value);
    if (invalid !== undefined) throw new TypeError(invalid);
  },
  pipelineLibrary: null,
  backgroundPipelineLibrary: null,
};

function checkOptions<T>(options: Partial<T>, checks: OptionChecks<T>) {
  for (const key of Object.keys(checks) as (keyof T)[]) {
    const value = options[key];
    if (value !== undefined) checks[key]?.(value);
  }
}

export function projectAppOptions(value: unknown): DevKitAppOptions {
  if (value === undefined) return {};
  if (
    typeof value !== 'object' ||
    value === null ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
    Reflect.ownKeys(value).some((key) => !Object.hasOwn(appOptionChecks, key))
  )
    throw new TypeError('devkitAppOptions must contain only public project App options');
  const options = copyPackData(value) as DevKitAppOptions;
  validateEngineConfigurationOption(options);
  checkOptions(options, appOptionChecks);
  return options;
}

function validateCanvasPixelRatio(pixelRatio: DevKitAppOptions['canvasPixelRatio']): void {
  if (
    pixelRatio !== undefined &&
    pixelRatio !== 'device' &&
    !(typeof pixelRatio === 'number' && Number.isFinite(pixelRatio) && pixelRatio > 0) &&
    !(
      typeof pixelRatio === 'object' &&
      pixelRatio !== null &&
      pixelRatio.mode === 'device' &&
      typeof pixelRatio.max === 'number' &&
      Number.isFinite(pixelRatio.max) &&
      pixelRatio.max > 0 &&
      Reflect.ownKeys(pixelRatio).every((key) => key === 'mode' || key === 'max')
    )
  )
    throw new TypeError('devkitAppOptions.canvasPixelRatio must be positive and finite or device');
}

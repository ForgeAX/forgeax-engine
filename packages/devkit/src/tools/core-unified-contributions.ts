import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PluginRealmSchema } from '@forgeax/engine-devkit/project';
import {
  type ArtifactRef,
  defineCommand,
  isPreviewArtifactRole,
  type JsonValue,
  operationCommandPath,
  type PreviewArtifactManifest,
  type PreviewArtifactRole,
  type ToolContribution,
  type ToolExecutionContext,
  type ToolJsonSchema,
  type ToolRealm,
  type ToolTerminal,
  toolJsonSchema,
  validatePreviewArtifactManifest,
} from '@forgeax/engine-tool-runtime';
import { animationPlaybackSchema } from '../animation-playback.js';
import type { PluginSourceInventory } from '../build/plugin-assets.js';
import { executionWorkersSchema } from '../execution-workers.js';
import { createOperationHistoryTools } from '../operation-history.js';
import type { PlayContext } from '../play.js';
import { readProjectStartupTimeoutMs } from '../project.js';
import {
  discoverRhiDebugOperations,
  type RhiDebugOperationDescriptor,
} from '../rhi-debug/manifest.js';
import { type AssetAddOptions, type BuildOptions, completeCommand, failCommand } from '../types.js';
import { createWorkspaceLiveTools, liveExecutionOptions } from '../workspace-live-tools.js';
import { enhanceHistoryArtifactReadTools } from './history-artifact-tool.js';

export const PLAY_CONTEXT_REFERENCE: Readonly<Record<keyof PlayContext, string>> = {
  page: 'page: playwright Page (native DOM queries the helpers do not cover)',
  signal: 'signal: AbortSignal (aborted on timeout or cancel; stop raw page loops on it)',
  release:
    'release: boolean (true under --release, the built static release; state and waitFor read the registered projection on both builds, advance needs the development host, so guard it with this flag)',
  step: "step<T>(name: string, run: () => T | Promise<T>, options?: { setup?: (play) => unknown /* reaches this step's starting state when --from or --steps starts here */ }): Promise<T> (outside a step range: not run, resolves undefined)",
  state: 'state<T>(read?: string): Promise<T> (game read projection; defaults to the only read)',
  waitFor:
    'waitFor<T>(predicate: (state: T) => boolean, options?: { read?: string; timeoutMs?: number /* 10000 */ }): Promise<T>',
  advance:
    'advance<T>(seconds: number /* <= 600 */, options?: { stepSeconds?: number /* (0, 0.1], 1/60 */; render?: boolean; read?: string }): Promise<T>',
  keyboard:
    "keyboard.press(key: string /* 'KeyW', 'Space', 'Shift+KeyA' */): Promise<void>; keyboard.hold<T>(keys: string | string[], until: number /* ms */ | ((state: T) => boolean), options?: { read?: string; timeoutMs?: number }): Promise<T | undefined>",
  mouse:
    "mouse.click(at: Point, options?: { button?: 'left' | 'right' | 'middle' }); mouse.move(to: Point); mouse.look(dx: number, dy: number); mouse.drag(from: Point, to: Point, options?: { button?: 'left' | 'right' | 'middle' }); all Promise<void>; Point is [x, y] or { x, y } normalized to the canvas, [0, 0] top-left, [1, 1] bottom-right",
  wait: 'wait(ms: number /* game time; under --time-scale the game advances only inside waits, holds, presses and clicks */): Promise<void>',
  screenshot:
    'screenshot(name: string): Promise<{ name: string; path: string; rendered: boolean; digest: string }>',
  reload: 'reload(): Promise<void> (waits until input is open again)',
};

const PLAY_CONTEXT_HELP = [
  "The playthrough module's default export receives `play: PlayContext`; type it with `/** @param {import('@forgeax/engine/devkit').PlayContext} play */`.",
  ...Object.values(PLAY_CONTEXT_REFERENCE).map((line) => `play.${line}`),
].join('\n');

type CommandValue =
  | { readonly ok: true; readonly value: unknown; readonly artifacts?: readonly ArtifactRef[] }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly expected?: string;
        readonly hint?: string;
        readonly detail?: unknown;
      };
      readonly artifacts?: readonly ArtifactRef[];
    };

type LiveControlOperation = Parameters<typeof import('../live-dev.js').liveDevControl>[1];

const string: ToolJsonSchema = { type: 'string' };
const boolean: ToolJsonSchema = { type: 'boolean' };
const number: ToolJsonSchema = { type: 'number' };
const integer: ToolJsonSchema = { type: 'integer' };
const positiveInteger = { ...integer, minimum: 1 } as const;
const port: ToolJsonSchema = { type: 'integer', minimum: 0, maximum: 65_535 };
const captureBackend: ToolJsonSchema = { type: 'string', enum: ['auto', 'hardware', 'software'] };
const enumStr = (values: readonly string[]): ToolJsonSchema => ({ type: 'string', enum: values });
const described = (base: ToolJsonSchema, description: string): ToolJsonSchema => ({
  ...base,
  description,
});
const props = (type: ToolJsonSchema, names: string): Record<string, ToolJsonSchema> =>
  Object.fromEntries(names.split(' ').map((name) => [name, type]));
const schema = (
  properties: Readonly<Record<string, ToolJsonSchema>>,
  required: readonly string[] = [],
): ToolJsonSchema => ({ type: 'object', properties, required, additionalProperties: false });

const root = { root: string };
const rootOnly = schema(root);
const rootJson = schema({ ...root, json: boolean });
const liveIdentity = { revision: string };
const liveReady: Readonly<Record<string, ToolJsonSchema>> = {
  readyTimeoutMs: {
    type: 'integer',
    minimum: 0,
    description:
      'Wait up to this many milliseconds for a reloading, replaced, or busy live runtime before running; 0 fails immediately. Default 120000.',
  },
};
const readyLive = { ...root, ...liveIdentity, ...liveReady };
const readyLiveOnly = schema(readyLive);
const cameraVector = { type: 'array', items: number, minItems: 3 } as const;
const rootPathJson = schema({ ...root, path: string, json: boolean });
const rootArtifactJson = schema({ ...root, artifact: string, json: boolean });

const commandSchemas: Readonly<Record<string, ToolJsonSchema>> = {
  api: schema({
    ...root,
    query: described(
      string,
      'Exact public symbol, dotted member, or comma-separated batch (e.g. Materials.standard,mat4.lookAt,WaterZoneInput); falls back to WGSL contracts when no TS symbol matches.',
    ),
    facade: described(
      string,
      'Filter or list one @forgeax/engine/<facade> subpath (e.g. render, water, devkit/plugin-build).',
    ),
    search: described(
      string,
      'Case-insensitive substring search across public @forgeax/engine exports, interface members, and module augmentations.',
    ),
    wgsl: described(
      { type: ['string', 'boolean'] },
      'Inspect or search public Engine WGSL struct/function contracts (e.g. --wgsl SurfaceInput,SurfaceData, --wgsl list, or --search Surface --wgsl).',
    ),
    limit: described(
      integer,
      'Maximum symbols returned for list/search/wgsl queries (default 40, max 200).',
    ),
    values: described(
      boolean,
      'Also inspect runtime values/keys/defaults for exported constants and parameter tables.',
    ),
    docs: described(
      boolean,
      'Include full JSDoc comments in returned declarations (omitted by default for compact output).',
    ),
    expand: described(
      boolean,
      'Expand deeply nested/transitive related types in comma-separated batch queries (omitted by default to keep batch output compact).',
    ),
    json: boolean,
  }),
  'backend.start': schema({ ...root, hostPack: string }),
  'backend.status': rootOnly,
  'backend.stop': rootOnly,
  'project.view': rootOnly,
  'project.new': schema({
    ...root,
    ...props(string, 'template id name packageName'),
    dryRun: boolean,
  }),
  'project.list': rootJson,
  'project.import': schema({ ...root, path: string, json: boolean }, ['path']),
  'project.browse': rootPathJson,
  'project.init': schema({ ...root, ...props(boolean, 'install dryRun') }),
  'project.build': schema({
    ...root,
    ...props(string, 'base outDir'),
    target: enumStr(['browser', 'wechat', 'native']),
    player: described(
      boolean,
      'With --target native: build the OS-independent game directory for the ForgeaX Player.',
    ),
    platform: enumStr(['windows', 'macos', 'linux']),
    arch: enumStr(['x64', 'arm64']),
    appid: described(string, 'WeChat Mini Game AppID; omitted uses tourist mode.'),
    materialProfile: described(
      enumStr(['webgpu-storage']),
      'Validation-only storage-capable WebGPU raster build; omits portable fallback and ray programs.',
    ),
    htmlHead: described(
      { ...string, minLength: 1 },
      'Project-relative HTML head fragment applied before dist is sealed. Use inline content or absolute platform URLs.',
    ),
    sourcemap: described(
      enumStr(['hidden']),
      'Emit hidden source maps for the actual production bundles.',
    ),
    viewportDebugView: described(
      boolean,
      'Opt in to bundling the viewport debug output visualizer into the built game (default false; tree-shaken out when omitted).',
    ),
    json: boolean,
    animation: animationPlaybackSchema,
  }),
  'asset.plugin.create': schema(
    {
      path: described(
        string,
        'New .pack.ts (same-file behavior by default) or .pack.json (requires module).',
      ),
      module: described(
        string,
        'Optional existing implementation module, relative to the Pack or an npm specifier.',
      ),
      export: described(
        string,
        'Named runtime export; defaults to plugin for same-file authoring, default for an existing module.',
      ),
      ...props(string, 'packageId sourceKey'),
      config: {},
      dryRun: boolean,
      ...root,
    },
    ['path'],
  ),
  'asset.plugin.inspect': schema({ guid: string, ...root }),
  'project.root.set': schema(
    {
      realm: { enum: PluginRealmSchema.options },
      guid: { type: ['string', 'null'] },
      ...root,
    },
    ['realm', 'guid'],
  ),
  'project.analyze': schema({
    ...root,
    ...props(string, 'base outDir html'),
    target: enumStr(['browser', 'wechat', 'native']),
    runtime: described(
      boolean,
      'Serve the built browser output over loopback HTTP and capture boot wire bytes and errors in headless Chromium.',
    ),
    keepOutDir: described(
      boolean,
      'Retain the generated analysis build directory when outDir is omitted.',
    ),
    json: boolean,
  }),
  'project.check': rootJson,
  'project.test': rootJson,
  'project.package': schema({
    ...root,
    ...props(
      string,
      'output publisher version channel nodeDist v8HostBinary vcRuntime signThumbprint timestampUrl bundleId signIdentity notaryKeychainProfile icon',
    ),
    ...props(boolean, 'compress json portable'),
    format: enumStr(['web-zip', 'single-html', 'native']),
    platform: enumStr(['windows', 'macos', 'linux', 'android', 'ios']),
    arch: enumStr(['x64', 'arm64']),
    signStore: enumStr(['user', 'machine']),
  }),
  'project.preview': schema({ ...root, dist: string, port, json: boolean }),
  'project.capture': schema({
    ...root,
    output: string,
    backend: captureBackend,
    port,
    ...props(integer, 'width height waitMs'),
    ...props(boolean, 'headless requireUi deterministic'),
  }),
  'project.play': {
    ...schema(
      {
        ...root,
        script: described(
          string,
          'Playthrough module whose default export receives the play helper (`PlayContext` from `@forgeax/engine/devkit`; signatures in the schema description).',
        ),
        backend: captureBackend,
        headless: boolean,
        port,
        viewports: described(
          string,
          'WxH[,WxH...] (default 1280x720,1280x600); the script runs in the first, later ones get a screenshot under the final-frame gate.',
        ),
        requireUi: boolean,
        timeoutMs: positiveInteger,
        from: described(
          string,
          'Start at this top-level step (name or 1-based position); earlier steps are skipped without input and the step runs its setup first. Not final acceptance.',
        ),
        steps: described(
          string,
          'a..b, a.. or a: run only these top-level steps (names or 1-based positions). Not final acceptance.',
        ),
        timeScale: {
          type: 'number',
          minimum: 0.0625,
          maximum: 16,
          description:
            'Speed cap in game seconds per wall second (default 1, real time). Other values run the game in lockstep with the script: the App stays paused and steps fixed 1/60 s frames (physics and input included) only while a helper waits, waitFor and predicate holds check every 3 frames, and waits, holds and wait timeouts count game time. Not final acceptance.',
        },
        session: described(
          boolean,
          "Run in the page of the project's running `forgeax dev start` owner: it reloads that page (warm browser and dev server) and the script runs there; the owner keeps running. Fails with play-not-ready (session-unavailable) when no owner runs; never starts one.",
        ),
        release: described(
          boolean,
          "Run the same playthrough against the built static release (run `forgeax project build` first) on play's own loopback server; this real-time run is the final acceptance. Requests to non-local hosts are blocked, listed in externalRequests and fail the run (play-runtime-failed, external-request). state, waitFor and hold predicates read the game's registered read projection as in development; advance needs the development host, so guard it with play.release. Refuses --time-scale and --session.",
        ),
        dist: described(
          string,
          '--release distribution directory relative to the root (default dist).',
        ),
        headers: described(
          enumStr(['isolated', 'none']),
          "--release response headers. isolated (default) sends COOP/COEP/CORP like `project preview`; none sends none, like a plain static host (crossOriginIsolated false, the App's non-isolated path). The result names the headers used.",
        ),
        detail: described(
          boolean,
          'Return the complete play report instead of the compact summary.',
        ),
        progress: described(
          boolean,
          'Progress lines on stderr (one at start, then at most one per 30 s). Default true.',
        ),
        json: boolean,
      },
      ['script'],
    ),
    description: PLAY_CONTEXT_HELP,
  },
  'project.engine.status': rootJson,
  'project.engine.use-local': rootPathJson,
  'project.engine.unlink': rootJson,
  'project.engine.check': rootJson,
  'project.skill.install': rootJson,
  'project.skill.verify': rootJson,
  'asset.import': schema({ ...root, path: string, dryRun: boolean, json: boolean }, ['path']),
  'asset.guid': schema({ ...props(string, 'packageId key'), json: boolean }, ['packageId', 'key']),
  'asset.shader.check': rootPathJson,
  'asset.preview': schema(
    {
      ...root,
      ...props(string, 'kind guid output'),
      backend: captureBackend,
      ...props(boolean, 'headless json'),
      ...props(integer, 'width height'),
    },
    ['kind', 'guid'],
  ),
  'preview.analyze': rootArtifactJson,
  'profile.capture': schema({
    ...root,
    ...liveReady,
    ...props(string, 'output revision'),
    ...props(integer, 'frameLimit eventLimit'),
    json: boolean,
  }),
  'profile.summary': rootArtifactJson,
  'profile.frame': schema({ ...root, artifact: string, frameId: integer, json: boolean }),
  'profile.phase': schema({ ...root, ...props(string, 'artifact source phase'), json: boolean }),
  'profile.compare': schema({ ...root, ...props(string, 'leftFile rightFile'), json: boolean }, [
    'leftFile',
    'rightFile',
  ]),
  'dev.start': schema({
    ...root,
    ...props(boolean, 'headless rhiCapture'),
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    backend: captureBackend,
    workers: executionWorkersSchema,
    animation: animationPlaybackSchema,
  }),
  'dev.status': rootOnly,
  'dev.verify': schema({
    ...readyLive,
    ...props(string, 'output checkpoint'),
    requireUi: boolean,
    timeoutMs: positiveInteger,
  }),
  'dev.reload': schema({
    ...root,
    force: described(
      boolean,
      'Force a browser page reload (reuses the running backend when current inputs are already built cleanly; pass --rebuild for a cold backend rebuild).',
    ),
    rebuild: described(
      boolean,
      'Force a full cold backend/pack rebuild and browser page reload even when current inputs are already built cleanly.',
    ),
  }),
  'dev.stop': rootOnly,
  'dev.eval': schema({ ...readyLive, code: string, timeoutMs: integer, lease: boolean }, [
    'code',
    'revision',
  ]),
  'dev.find': schema({
    ...readyLive,
    name: string,
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }),
  'dev.camera.release': readyLiveOnly,
  'dev.camera.get': readyLiveOnly,
  'dev.camera.set': schema({
    ...readyLive,
    ...props(cameraVector, 'position target up'),
    lens: described(
      { type: 'object' },
      "Optional lens patch ({ projection?: 'perspective'|'orthographic', fov?: radians in (0, pi), aspect?, near?, far?, left?, right?, bottom?, top? }).",
    ),
    exposure: { type: 'object' },
  }),
  'dev.focus': schema({
    ...readyLive,
    ...props(string, 'name ref'),
    distance: number,
    ...props(cameraVector, 'target position up'),
  }),
  'dev.capture': schema({
    ...readyLive,
    output: string,
    checkpoint: described(
      string,
      'Wait for a game-published forgeaxCaptureReady value. Omit for an immediate snapshot; this is not an image name.',
    ),
  }),
  'dev.look': schema({
    ...readyLive,
    output: described(string, 'Directory for the view PNGs.'),
    cameras: {
      type: 'array',
      maxItems: 8,
      description:
        'Fixed observation cameras, each {name?, file?, position, target, up?, lens?} as for dev camera set (lens.fov is vertical FOV in radians within (0, pi); file is an optional relative output path inside --output); omit for the game camera.',
      items: { type: 'object' },
    },
    viewports: described(
      string,
      'WxH[,WxH...] CSS viewports, as for project play (headless dev page only); omit for the current size.',
    ),
    hideUi: described(boolean, 'Hide #game-ui while capturing so the image shows the scene alone.'),
    flatNames: described(
      boolean,
      'When capturing at most one viewport, write <lens>.png instead of 01-1280x720-<lens>.png (deduplicating collisions with -2).',
    ),
    settleFrames: described(
      { type: 'integer', minimum: 0, maximum: 120 },
      'Explicit extra temporal settle frames after each camera/viewport cut (0..120). Omit to use full temporalSettleFrames() on fast GPUs with an automatic wall-time cap on severely slow software GPUs.',
    ),
    view: described(
      enumStr(['final', 'luminance']),
      'luminance also writes a pre-tonemap HDR luminance heat map banded in stops around the bloom threshold.',
    ),
    regions: {
      type: 'array',
      minItems: 1,
      maxItems: 32,
      description:
        'Final PNG rectangles [x0,y0,x1,y1], top-left origin, right and bottom exclusive. Per rectangle: mean linear RGB, luminance mean and percentiles, contrast, mean OKLab chroma, and four-neighbour luma residual.',
      items: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 4, maxItems: 4 },
    },
    samples: {
      type: 'array',
      maxItems: 32,
      description:
        "Pixels [x, y] of each returned view PNG (0,0 = top left). Each view returns the HDR value and the frontmost surface (entity, mesh, material, world hit; transparent surfaces included) under every pixel, read through that view's camera.",
      items: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 2, maxItems: 2 },
    },
  }),
};

function commandResult(value: CommandValue) {
  const artifacts = value.artifacts === undefined ? {} : { artifacts: value.artifacts };
  if (value.ok) return { ok: true, value: value.value, ...artifacts };
  const { code, expected, hint, detail } = value.error;
  return {
    ok: false as const,
    error: { code, expected, hint, detail: detail as JsonValue },
    ...artifacts,
  };
}

function commandTerminal(terminal: ToolTerminal<unknown>): CommandValue {
  return terminal.outcome === 'succeeded'
    ? { ok: true, value: terminal.result, artifacts: terminal.artifacts }
    : { ok: false, error: terminal.failure, artifacts: terminal.artifacts };
}

export function command<TArgs extends Record<string, unknown>>(
  id: string,
  title: string,
  summary: string,
  execute: (args: TArgs, context: ToolExecutionContext) => Promise<CommandValue>,
  realm: ToolRealm = 'build',
  options: {
    readonly schema?: ToolJsonSchema | undefined;
    readonly capabilities?: readonly string[];
    readonly errors?: readonly string[];
    readonly example?: JsonValue;
  } = {},
): ToolContribution<TArgs, unknown> {
  const argsSchema = options.schema ?? commandSchemas[id] ?? rootOnly;
  return defineCommand(
    {
      id,
      path: operationCommandPath(id),
      title,
      summary,
      realm,
      argsSchema: toolJsonSchema<TArgs>(argsSchema),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: [],
      capabilities: options.capabilities ?? [],
      errors: options.errors ?? ['tool-invalid-args', 'tool-capability-unavailable'],
      ...(options.example === undefined ? {} : { example: options.example }),
      inputSchema: argsSchema as unknown as JsonValue,
    },
    async (args, context) => commandResult(await execute(args, context)),
  );
}

function rootArgs<T extends Record<string, unknown>>(
  rootDir: string,
  args: T,
): T & { root: string } {
  return { ...args, root: typeof args.root === 'string' ? args.root : rootDir };
}

type CommandExports = typeof import('../commands.js');
type ProjectCommand = {
  [Method in keyof CommandExports]: CommandExports[Method] extends (
    options: Record<string, unknown> & { root: string },
  ) => Promise<CommandValue>
    ? Method
    : never;
}[keyof CommandExports];

const PROJECT_COMMANDS: readonly (readonly [string, string, string, ProjectCommand])[] = [
  ['project.new', 'Create project', 'Creates a project from an Engine template.', 'newCommand'],
  [
    'project.init',
    'Initialize project',
    'Initializes the local project and its dependencies.',
    'initCommand',
  ],
  [
    'project.analyze',
    'Analyze project',
    'Builds the project with a read-only modularity observer and emits a modularity MRI report (plus optional offline HTML and runtime Chromium probe).',
    'analyzeCommand',
  ],
  [
    'project.check',
    'Check project',
    'Runs project diagnostics, dry-cooks authored material and particle-effect packs offline, and reports the supported HTML/CSS authoring profile without starting a live instance.',
    'doctorCommand',
  ],
  ['project.test', 'Test project', 'Runs the project test gate.', 'testCommand'],
  [
    'project.package',
    'Package project',
    'Packages the built project for delivery.',
    'packageCommand',
  ],
  [
    'project.preview',
    'Preview project',
    'Serves the built project for inspection.',
    'previewCommand',
  ],
  [
    'project.capture',
    'Capture project',
    'Starts a temporary project and captures evidence.',
    'browserCaptureCommand',
  ],
  [
    'project.engine.status',
    'Engine status',
    'Reports the project Engine binding.',
    'engineStatusCommand',
  ],
  [
    'project.engine.use-local',
    'Use local Engine',
    'Binds the project to a local Engine source.',
    'engineUseLocalCommand',
  ],
  [
    'project.engine.unlink',
    'Unlink Engine',
    'Removes the local Engine binding.',
    'engineUnlinkCommand',
  ],
  [
    'project.engine.check',
    'Check Engine',
    'Checks the project Engine binding.',
    'engineDoctorCommand',
  ],
  [
    'project.skill.install',
    'Install skills',
    'Installs the project skill surface.',
    'skillInstallCommand',
  ],
  [
    'project.skill.verify',
    'Verify skills',
    'Verifies the project skill surface.',
    'skillVerifyCommand',
  ],
  [
    'asset.guid',
    'Derive asset guid',
    'Prints the stable AssetGuid a Pack package id and sourceKey derive (UUIDv5), for example for material refs and effect renderer fields.',
    'assetGuidCommand',
  ],
  ['asset.shader-check', 'Check shader', 'Checks authored shader sources.', 'shaderCheckCommand'],
];

const PROFILE_COMMANDS: readonly (readonly [
  'capture' | 'summary' | 'frame' | 'phase' | 'compare',
  string,
])[] = [
  ['capture', 'Captures one bounded CPU profile from a live App host.'],
  ['summary', 'Projects a profile ArtifactRef into an offline summary.'],
  ['frame', 'Selects one frame from a profile ArtifactRef.'],
  ['phase', 'Selects one phase from a profile ArtifactRef.'],
  ['compare', 'Compares two profile ArtifactRefs without starting a browser.'],
];

const LIVE_COMMANDS: readonly (readonly [LiveControlOperation | 'status', string, string])[] = [
  [
    'status',
    'Live status',
    'Reports the current project phase, revision, frame, and unfinished evaluation.',
  ],
  [
    'reload',
    'Reload live project',
    'Ensures the live project matches current disk inputs; reuses an already-ready fault-free session (pass --force to refresh the page or --rebuild for a cold backend rebuild).',
  ],
  ['stop', 'Stop live project', 'Destroys the persistent page and project execution environment.'],
  ['eval', 'Evaluate live project', 'Evaluates through the project live inspection capability.'],
  [
    'camera/get',
    'Get observation camera',
    'Reads transient observation camera state from the actual App realm.',
  ],
  [
    'camera/set',
    'Set observation camera',
    'Updates transient observation camera state in the actual App realm.',
  ],
  [
    'find',
    'Find scene entities',
    'Finds names and revision-bound references in the current World.',
  ],
  ['camera/release', 'Release observation camera', 'Returns control to the game camera.'],
  [
    'focus',
    'Focus observation camera',
    'Focuses an exact name or revision-bound reference; ambiguous names fail without moving.',
  ],
  [
    'verify',
    'Verify live runtime',
    'Validates the exact live execution and publishes strict runtime evidence; blocked checks fail.',
  ],
  ['capture', 'Capture live project', 'Captures the held Page after a confirmed submitted frame.'],
  [
    'look',
    'Look at live project',
    'Waits for the edited revision and captures fresh frames of the requested views, with optional HDR pixel samples and final PNG region data.',
  ],
];

const LIVE_EXAMPLES: Partial<Record<LiveControlOperation, JsonValue>> = {
  focus: { name: 'Player' },
  look: { hideUi: true, samples: [[640, 360]] },
  eval: { revision: '<from dev status>', code: 'return simulation.execution.report()' },
};

function isPreviewManifest(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, 'schemaVersion') === 'string' &&
    Reflect.get(value, 'identity') !== undefined &&
    Array.isArray(Reflect.get(value, 'artifacts'))
  );
}

function buildOptionsError(options: BuildOptions): string | undefined {
  if ((options.platform !== undefined || options.arch !== undefined) && options.target !== 'native')
    return 'platform and arch belong to the native build target';
  if (options.player === true && options.target !== 'native')
    return 'player belongs to the native build target';
  if (options.player === true && (options.platform !== undefined || options.arch !== undefined))
    return 'a Player game directory is the same for every platform and arch';
  if (options.appid !== undefined && !/^wx[0-9a-f]{16}$/.test(options.appid))
    return 'appid must be wx followed by 16 hexadecimal characters';
  if (options.appid !== undefined && options.target !== 'wechat')
    return 'appid belongs to the wechat target';
  if (options.materialProfile !== undefined && options.target === 'wechat')
    return 'webgpu-storage materialProfile requires a desktop WebGPU target';
  if (options.htmlHead !== undefined && options.htmlHead.trim().length === 0)
    return 'htmlHead must be a non-empty project-relative file path';
  return undefined;
}

function analyzePreviewManifest(
  manifest: PreviewArtifactManifest,
  required: readonly PreviewArtifactRole[] = [],
): CommandValue {
  if (!required.every(isPreviewArtifactRole))
    return failCommand(
      'tool-artifact-manifest-invalid',
      'requested artifact roles to belong to the v2 preview artifact manifest',
      'Request valid preview artifact roles (report, rhi-tape, capture, fresh-replay, profile-capture, contact-sheet).',
      { reason: 'unsupported required artifact role' },
    );
  const validated = validatePreviewArtifactManifest(manifest, required);
  if (!validated.ok) return { ok: false, error: validated.error };
  const { identity, artifacts } = validated.value;
  return completeCommand({
    runId: identity.runId,
    captureId: identity.captureId,
    artifacts: artifacts.map(({ kind, digest }) => ({ kind, digest })),
  });
}

async function runOfflinePreviewAnalysis(
  projectRoot: string,
  args: Record<string, unknown>,
): Promise<CommandValue> {
  const artifact =
    typeof args.artifact === 'string' ? resolve(projectRoot, args.artifact) : undefined;
  if (artifact === undefined)
    return failCommand(
      'tool-invalid-args',
      '--artifact to point to a preview manifest or report',
      'Pass the retained .forgeax/tool-runs/.../manifest.json or report.json path.',
      {},
    );
  const failRead = (code: string, expected: string, hint: string, cause: unknown): CommandValue =>
    failCommand(code, expected, hint, {
      path: artifact,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
  let raw: string;
  try {
    raw = await readFile(artifact, 'utf8');
  } catch (cause) {
    return failRead(
      'preview-artifact-read-failed',
      'the preview artifact file to be readable',
      'Pass a retained preview manifest or report path, then retry.',
      cause,
    );
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw) as unknown;
  } catch (cause) {
    return failRead(
      'preview-artifact-invalid',
      'the preview artifact file to contain JSON',
      'Regenerate the preview artifacts and pass manifest.json or report.json.',
      cause,
    );
  }
  if (!isPreviewManifest(manifest)) {
    const sibling = resolve(dirname(artifact), 'manifest.json');
    try {
      manifest = JSON.parse(await readFile(sibling, 'utf8')) as unknown;
    } catch {
      return failCommand(
        'preview-artifact-manifest-missing',
        'the artifact or its sibling manifest.json to contain a preview manifest',
        'Pass the retained manifest.json from the same ToolRun directory.',
        { artifact, manifest: sibling },
      );
    }
  }
  return analyzePreviewManifest(manifest as PreviewArtifactManifest);
}

async function runAssetPreview(
  projectRoot: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<CommandValue> {
  const kind = typeof args.kind === 'string' ? args.kind : 'mesh';
  if (kind === 'scene') {
    const { runScenePreviewTool } = await import('./scene-preview.js');
    return commandTerminal(await runScenePreviewTool(args, projectRoot));
  }
  const [nativePreview, catalog] = await Promise.all([
    import('./native-preview.js'),
    import('./preview-catalog.js'),
  ]);
  const owner = catalog.nativePreviewOwner(`asset.${kind}.preview`);
  if (owner === undefined)
    return failCommand(
      'asset-preview-kind-unavailable',
      'kind to select scene, material, mesh, texture, or vfx',
      'Pass { kind, guid } and retry with one of the admitted preview owners.',
      { kind },
    );
  return commandTerminal(
    await nativePreview.runNativePreviewTool(
      owner.tool,
      { guid: args.guid },
      {
        signal: context.signal,
        ...(context.snapshot === undefined ? {} : { snapshot: context.snapshot }),
      },
      projectRoot,
      {
        ...(args.backend === 'auto' || args.backend === 'hardware' || args.backend === 'software'
          ? { backend: args.backend }
          : {}),
        ...(typeof args.headless === 'boolean' ? { headless: args.headless } : {}),
        ...(typeof args.width === 'number' ? { width: args.width } : {}),
        ...(typeof args.height === 'number' ? { height: args.height } : {}),
        ...(typeof args.output === 'string' ? { output: args.output } : {}),
      },
    ),
  );
}

export function createCoreUnifiedCommandContributions(
  projectRoot = process.cwd(),
  takeInitialSources?: () => PluginSourceInventory | undefined,
): readonly ToolContribution[] {
  const live = ([operation, title, summary]: readonly [
    LiveControlOperation | 'status',
    string,
    string,
  ]) =>
    command(
      `dev.${operation.replaceAll('/', '.')}`,
      title,
      summary,
      async (args) => {
        const liveDev = await import('../live-dev.js');
        return (
          operation === 'status'
            ? await liveDev.liveDevStatus(projectRoot)
            : await liveDev.liveDevControl(projectRoot, operation, args)
        ) as CommandValue;
      },
      'host',
      {
        capabilities: ['live-instance', ...(operation === 'status' ? [] : ['world-observation'])],
        errors: [
          ...(operation === 'status' || operation === 'stop' ? [] : ['live-not-running']),
          'live-not-ready',
          'live-revision-required',
          'live-revision-stale',
          'live-world-stale',
          'live-instance-changed',
        ],
        ...(operation === 'status' ? {} : { example: LIVE_EXAMPLES[operation] ?? {} }),
      },
    );

  const rhi = ({ name, summary, inputSchema }: RhiDebugOperationDescriptor) =>
    command(
      name,
      name,
      summary,
      async (args) => {
        if (name === 'rhi.capture') {
          const liveDev = await import('../live-dev.js');
          return (await liveDev.liveDevControl(projectRoot, 'rhi/capture', args)) as CommandValue;
        }
        const { runCliRhiDebugOperation } = await import('../rhi-debug/cli-context.js');
        const outcome = await runCliRhiDebugOperation(name, args as never);
        if (!outcome.ok) return { ok: false, error: outcome.error };
        const { safeJsonValue } = await import('../safe-json.js');
        return { ok: true, value: safeJsonValue(outcome.value) };
      },
      'host',
      {
        schema:
          name === 'rhi.capture'
            ? schema({ ...root, ...liveReady, output: string, json: boolean })
            : schema(
                {
                  ...inputSchema.properties,
                  ...root,
                  artifact: string,
                  digest: string,
                  ...('compare' in (inputSchema.properties ?? {}) ? { compare: string } : {}),
                  json: boolean,
                },
                inputSchema.required,
              ),
      },
    );

  return [
    command(
      'api',
      'Inspect Engine API',
      'Resolves exact TypeScript declarations from installed @forgeax/engine facade .d.ts files without scanning project sources.',
      async (args) =>
        (await import('../api-inspect.js')).apiInspectCommand(rootArgs(projectRoot, args) as never),
      'host',
      { schema: commandSchemas.api },
    ),
    ...enhanceHistoryArtifactReadTools(createOperationHistoryTools(projectRoot), projectRoot),
    ...(['list', 'import', 'browse'] as const).map((operation) =>
      command(
        `project.${operation}`,
        `Project ${operation}`,
        'Read or register Node-visible project metadata without preparing a runtime.',
        async (args) =>
          (await import('../known-projects.js')).projectCatalogueOperations[
            operation === 'import' ? 'register' : operation
          ](args.path),
        'host',
        { schema: commandSchemas[`project.${operation}`] },
      ),
    ),
    ...(['start', 'status', 'stop'] as const).map((operation) =>
      command(
        `backend.${operation}`,
        `Engine backend ${operation}`,
        `${operation} the Engine workspace backend independently of browsers and runs.`,
        async (args) => {
          const backend = await import('../backend-process.js');
          const selectedRoot = rootArgs(projectRoot, args).root;
          if (operation === 'start') {
            const startup = await readProjectStartupTimeoutMs(selectedRoot);
            if (!startup.ok) return startup;
            const hostPack = Reflect.get(args, 'hostPack');
            return completeCommand(
              await backend.startDevKitBackend(selectedRoot, {
                ...(typeof hostPack === 'string' ? { hostPack } : {}),
                ...(startup.value === undefined ? {} : { startupTimeoutMs: startup.value }),
              }),
            );
          }
          return completeCommand(
            operation === 'status'
              ? await backend.devKitBackendStatus(selectedRoot)
              : await backend.stopDevKitBackend(selectedRoot),
          );
        },
      ),
    ),
    ...createWorkspaceLiveTools(projectRoot),
    command(
      'project.build',
      'Build project',
      'Builds the project through the existing Vite and Pack authorities.',
      async (args) => {
        const options = rootArgs(projectRoot, args) as BuildOptions & { root: string };
        const error = buildOptionsError(options);
        if (error !== undefined)
          return failCommand(
            'tool-invalid-args',
            error,
            'Pass valid project build options and retry.',
            {},
          );
        const { buildCommand } = await import('../commands.js');
        const initialSources =
          resolve(options.root) === resolve(projectRoot) ? takeInitialSources?.() : undefined;
        return buildCommand(options, initialSources);
      },
    ),
    command(
      'asset.plugin.create',
      'Create plugin asset',
      'Creates a same-file .pack.ts behavior, or a Pack referencing an existing module.',
      async (args) =>
        (await import('../plugin-authoring.js')).pluginCreateCommand(
          rootArgs(projectRoot, args) as never,
        ),
    ),
    command(
      'project.root.set',
      'Set project root',
      'References a plugin asset in one realm; null removes the root reference.',
      async (args) =>
        (await import('../plugin-authoring.js')).pluginRootCommand(
          rootArgs(projectRoot, args) as never,
        ),
    ),
    command(
      'asset.plugin.inspect',
      'Inspect project plugins',
      'Inspects source plugin definitions and project root references.',
      async (args) =>
        (await import('../plugin-authoring.js')).pluginInspectCommand(
          rootArgs(projectRoot, args) as never,
        ),
    ),
    ...PROJECT_COMMANDS.map(([id, title, summary, method]) =>
      command(id, title, summary, async (args) =>
        (await import('../commands.js'))[method](rootArgs(projectRoot, args)),
      ),
    ),
    command(
      'project.view',
      'Open project in View',
      'Starts the installed Engine View and opens the selected project.',
      async (args, context) => {
        const hostPack = await (await import('../engine-authoring.js')).findBundledViewHost();
        if (hostPack === undefined)
          return failCommand(
            'tool-capability-unavailable',
            'an Engine installation containing View',
            'Install the complete Engine package and rerun forgeax project view.',
            {},
          );
        const selectedRoot = rootArgs(projectRoot, args).root;
        const startup = await readProjectStartupTimeoutMs(selectedRoot);
        if (!startup.ok) return startup;
        return (await import('../backend-process.js')).ensureDevKitView(selectedRoot, {
          hostPack,
          project: selectedRoot,
          signal: context.signal,
          ...(startup.value === undefined ? {} : { startupTimeoutMs: startup.value }),
        });
      },
    ),
    command(
      'project.play',
      'Play project',
      'Starts a temporary project (or serves its built release with --release), runs a playthrough module with real input, and verifies the final frame.',
      async (args, context) =>
        (await import('../play.js')).playCommand(rootArgs(projectRoot, args), {
          signal: context.signal,
        }),
      'build',
      {
        errors: [
          'tool-invalid-args',
          'tool-capability-unavailable',
          'play-script-invalid',
          'play-not-ready',
          'play-step-failed',
          'play-timeout',
          'play-runtime-failed',
          'tool-run-cancelled',
        ],
      },
    ),
    command<AssetAddOptions & Record<string, unknown>>(
      'asset.import',
      'Import asset',
      'Imports a source asset through the project asset authority.',
      async (args) => (await import('../assets.js')).assetAddCommand(rootArgs(projectRoot, args)),
    ),
    command(
      'asset.preview',
      'Preview an asset',
      'Produces canonical GUID-based resource evidence through the owning preview plugin; --kind scene renders a SceneAsset through its authored camera without running the game.',
      (args, context) => runAssetPreview(projectRoot, args, context),
      'host',
      { example: { kind: 'scene', guid: '<scene guid from asset list --type scene>' } },
    ),
    command(
      'preview.analyze',
      'Analyze preview artifacts',
      'Validates artifact identity and required evidence without starting a browser.',
      (args) => runOfflinePreviewAnalysis(projectRoot, args),
    ),
    ...discoverRhiDebugOperations().map(rhi),
    command(
      'rhi.temporal-upscaler',
      'TemporalUpscaler motion & pixel provenance',
      'Headless 4-step TemporalUpscaler diagnostic query: run summary without coordinates or View, surface-reprojected pixel trace, final-blend weight attribution (measured/derived/missing), and same-data diagnostic visualization.',
      async (args) => {
        const { runCliTemporalUpscalerCommand } = await import(
          '../rhi-debug/temporal-upscaler-cli.js'
        );
        const resolvedRoot = typeof args.root === 'string' ? args.root : projectRoot;
        return (await runCliTemporalUpscalerCommand(resolvedRoot, args as never)) as CommandValue;
      },
      'host',
      {
        schema: schema({
          ...root,
          run: string,
          artifact: string,
          view: string,
          frame: { ...integer, minimum: 0 },
          x: { ...integer, minimum: 0 },
          y: { ...integer, minimum: 0 },
          patch: { ...integer, minimum: 0, maximum: 4 },
          track: { ...integer, minimum: 0, maximum: 16 },
          visualizeDir: string,
          json: boolean,
        }),
      },
    ),
    ...PROFILE_COMMANDS.map(([operation, summary]) =>
      command(
        `profile.${operation}`,
        `Profile ${operation}`,
        summary,
        async (args) => {
          if (operation === 'capture') {
            const liveDev = await import('../live-dev.js');
            return (await liveDev.liveDevControl(
              projectRoot,
              'profile/capture',
              args,
            )) as CommandValue;
          }
          const [{ runProfilerToolQuery }, { safeJsonValue }] = await Promise.all([
            import('@forgeax/engine-profiler/cli'),
            import('../safe-json.js'),
          ]);
          return safeJsonValue(runProfilerToolQuery(operation, args)) as CommandValue;
        },
        operation === 'capture' ? 'host' : 'build',
      ),
    ),
    command(
      'dev.start',
      'Start live project',
      'Starts one persistent DevKit owner and its controlled browser Page.',
      async (args) =>
        (await (
          await import('../live-dev.js')
        ).startLiveDev(projectRoot, {
          ...(typeof args.headless === 'boolean' ? { headless: args.headless } : {}),
          ...liveExecutionOptions(args),
          ...(typeof args.rhiCapture === 'boolean' ? { rhiCapture: args.rhiCapture } : {}),
          ...(typeof args.port === 'number' ? { port: args.port } : {}),
        })) as CommandValue,
      'host',
    ),
    ...LIVE_COMMANDS.map(live),
    command(
      'native.doctor',
      'Inspect native runtime toolchain',
      'Reports local V8 13.6 SDK cache, built Layer 1/2 V8 Host artifacts, mobile host templates, and Android SDK availability.',
      async (args) => {
        const { inspectNativeToolchainDoctor } = await import('../native-host-scaffold.js');
        return inspectNativeToolchainDoctor(rootArgs(projectRoot, args).root);
      },
      'host',
      { schema: schema({ ...root, json: boolean }) },
    ),
    command(
      'native.scan-node',
      'Scan native bundle for node:* imports',
      'Enforces the zero-node:* redline on a built JS bundle file or directory before packaging for V8 Host.',
      async (args) => {
        const targetPath = typeof args.path === 'string' ? args.path : undefined;
        if (!targetPath)
          return failCommand(
            'tool-invalid-args',
            '--path <bundle file or directory>',
            'Pass --path <bundle> to scan for forbidden node:* imports.',
          );
        const { scanBundleForNodeImports } = await import('../native-host-scaffold.js');
        return scanBundleForNodeImports(resolve(rootArgs(projectRoot, args).root, targetPath));
      },
      'host',
      { schema: schema({ ...root, path: string, json: boolean }, ['path']) },
    ),
    command(
      'native.scaffold-host',
      'Scaffold mobile commercial host project',
      'Generates a committable Android Gradle or iOS XcodeGen commercial host shell backed by forgeax-runtime.aar or ForgeaxRuntime.xcframework.',
      async (args) => {
        const platform =
          args.platform === 'android' || args.platform === 'ios' ? args.platform : undefined;
        const outputDir = typeof args.output === 'string' ? args.output : undefined;
        const bundleId = typeof args.bundleId === 'string' ? args.bundleId : undefined;
        const appName = typeof args.appName === 'string' ? args.appName : undefined;
        if (!platform || !outputDir || !bundleId || !appName)
          return failCommand(
            'tool-invalid-args',
            '--platform <android|ios> --output <dir> --bundle-id <com.studio.game> --app-name <Name>',
            'Pass platform, output, bundleId, and appName to scaffold a mobile commercial host.',
          );
        const selectedRoot = rootArgs(projectRoot, args).root;
        const { scaffoldMobileCommercialHost } = await import('../native-host-scaffold.js');
        return scaffoldMobileCommercialHost({
          platform,
          outputDir: resolve(selectedRoot, outputDir),
          bundleId,
          appName,
          ...(typeof args.version === 'string' ? { version: args.version } : {}),
          ...(typeof args.runtimeArtifact === 'string'
            ? { runtimeArtifactPath: resolve(selectedRoot, args.runtimeArtifact) }
            : {}),
          ...(typeof args.gameBundleDir === 'string'
            ? { gameBundleDir: resolve(selectedRoot, args.gameBundleDir) }
            : {}),
        });
      },
      'host',
      {
        schema: schema(
          {
            ...root,
            platform: enumStr(['android', 'ios']),
            output: string,
            bundleId: string,
            appName: string,
            version: string,
            runtimeArtifact: string,
            gameBundleDir: string,
            json: boolean,
          },
          ['platform', 'output', 'bundleId', 'appName'],
        ),
      },
    ),
    command(
      'xr.doctor',
      'Inspect OpenXR toolchain and devices',
      'Reports Android SDK/NDK/JDK, Rust aarch64-linux-android target, OpenXR flavor manifests, build/verify scripts, and online ADB emulators/headsets.',
      async (args) => {
        const { inspectXrToolchainDoctor } = await import('../xr-commands.js');
        return inspectXrToolchainDoctor(rootArgs(projectRoot, args).root);
      },
      'host',
      { schema: schema({ ...root, json: boolean }) },
    ),
    command(
      'xr.build-apk',
      'Build signed OpenXR Android APK',
      'Cross-compiles libforgeax_native_runtime.so (aarch64-linux-android, openxr-vulkan) and builds a signed vendor-neutral OpenXR 1.1 APK.',
      async (args) => {
        const { buildXrAndroidApk } = await import('../xr-commands.js');
        return buildXrAndroidApk({
          root: rootArgs(projectRoot, args).root,
          ...(args.flavor === 'openxr-generic' || args.flavor === 'openxr-pico'
            ? { flavor: args.flavor }
            : {}),
          ...(typeof args.out === 'string' ? { out: args.out } : {}),
          ...(typeof args.workDir === 'string' ? { workDir: args.workDir } : {}),
          ...(typeof args.release === 'boolean' ? { release: args.release } : {}),
          ...(typeof args.device === 'string' ? { device: args.device } : {}),
          ...(typeof args.launch === 'boolean' ? { launch: args.launch } : {}),
          ...(typeof args.packageId === 'string' ? { packageId: args.packageId } : {}),
        });
      },
      'host',
      {
        schema: schema({
          ...root,
          flavor: enumStr(['openxr-generic', 'openxr-pico']),
          out: string,
          workDir: string,
          release: boolean,
          device: string,
          launch: boolean,
          packageId: string,
          json: boolean,
        }),
      },
    ),
    command(
      'xr.verify',
      'Verify OpenXR runtime on emulator or headset',
      'Installs/launches the OpenXR APK on an explicit ADB target or emulator, collects structured FORGEAX_XR_TELEMETRY, enforces Tier 2/3 acceptance gates, and writes JSON + HTML reports.',
      async (args) => {
        const { verifyXrDevice } = await import('../xr-commands.js');
        return verifyXrDevice({
          root: rootArgs(projectRoot, args).root,
          ...(typeof args.device === 'string' ? { device: args.device } : {}),
          ...(typeof args.autoEmulator === 'boolean' ? { autoEmulator: args.autoEmulator } : {}),
          ...(typeof args.apk === 'string' ? { apk: args.apk } : {}),
          ...(typeof args.build === 'boolean' ? { build: args.build } : {}),
          ...(args.flavor === 'openxr-generic' || args.flavor === 'openxr-pico'
            ? { flavor: args.flavor }
            : {}),
          ...(args.tier === 'auto' || args.tier === 'tier2' || args.tier === 'tier3'
            ? { tier: args.tier }
            : {}),
          ...(args.scene === 'smoke' || args.scene === 'kernel' ? { scene: args.scene } : {}),
          ...(typeof args.passthrough === 'boolean' ? { passthrough: args.passthrough } : {}),
          ...(typeof args.duration === 'number' ? { duration: args.duration } : {}),
          ...(typeof args.minFrames === 'number' ? { minFrames: args.minFrames } : {}),
          ...(typeof args.outDir === 'string' ? { outDir: args.outDir } : {}),
          ...(typeof args.keepRunning === 'boolean' ? { keepRunning: args.keepRunning } : {}),
        });
      },
      'host',
      {
        schema: schema({
          ...root,
          device: string,
          autoEmulator: boolean,
          apk: string,
          build: boolean,
          flavor: enumStr(['openxr-generic', 'openxr-pico']),
          tier: enumStr(['auto', 'tier2', 'tier3']),
          scene: enumStr(['smoke', 'kernel']),
          passthrough: boolean,
          duration: integer,
          minFrames: integer,
          outDir: string,
          keepRunning: boolean,
          json: boolean,
        }),
      },
    ),
  ] as readonly ToolContribution[];
}

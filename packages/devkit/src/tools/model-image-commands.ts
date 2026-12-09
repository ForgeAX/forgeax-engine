import { OVERLAY_KINDS } from '@forgeax/engine-modeling';
import {
  CAPTURE_HEAP_ARG,
  CAPTURE_TIMEOUT_ARG,
  POSE_ARGS,
  STEP_ARG,
} from '@forgeax/engine-modeling/tools';
import {
  defineCommand,
  type JsonValue,
  operationCommandPath,
  type ToolContribution,
  type ToolExecutor,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';

const ANALYSIS_MODES = ['zebra', 'curvature-gaussian', 'curvature-mean'] as const;
const MATERIALS_MODES = ['auto', 'palette'] as const;

export type AnalysisMode = (typeof ANALYSIS_MODES)[number];
export type MaterialsMode = (typeof MATERIALS_MODES)[number];

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } as const;

const commonArgs = {
  source: {
    type: 'string',
    description: 'Project-relative .pack.ts path whose build() uses model()',
  },
  values: {
    type: 'object',
    description: 'Parameter overrides; defaults come from the Pack declaration',
  },
  session: {
    type: 'integer',
    minimum: 0,
    description:
      'Captured session; default is the only session, else the one whose finish() produced the output',
  },
  timeoutMs: CAPTURE_TIMEOUT_ARG,
  heapMb: CAPTURE_HEAP_ARG,
  projection: {
    enum: ['orthographic', 'perspective'],
    description:
      'Camera lens (default orthographic: every view on one pixels-per-meter scale, true front/side/top drawings)',
  },
  scale: {
    type: 'number',
    exclusiveMinimum: 0,
    description:
      'Orthographic pixels per meter; default fits the subject (or --frame) into every view',
  },
  width: {
    type: 'integer',
    minimum: 64,
    maximum: 2048,
    description: 'Width of each view',
  },
  height: {
    type: 'integer',
    minimum: 64,
    maximum: 2048,
    description: 'Height of each view',
  },
  output: {
    type: 'string',
    description: 'Also copy the contact sheet PNG to this project-relative path',
  },
  frame: {
    type: 'array',
    items: { type: 'number' },
    minItems: 6,
    maxItems: 6,
    description:
      'Frame these bounds [minX, minY, minZ, maxX, maxY, maxZ] instead of the subject, so renders of different states or parameters share one camera',
  },
} as const;

const argsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source'],
  properties: {
    ...commonArgs,
    checkpoint: {
      type: 'string',
      description: 'Name passed to m.checkpoint(); default is the final state',
    },
    step: STEP_ARG,
    ...POSE_ARGS,
    selector: {
      type: 'string',
      description:
        'sel.* expression whose faces (edges: adjacent faces) render in the magenta highlight slot',
    },
    views: {
      type: 'array',
      items: { type: ['string', 'object'] },
      minItems: 1,
      uniqueItems: true,
      description:
        'Camera set, in sheet order (default front, right, top, iso): named views (front, back, left, right, top, bottom, iso) or free cameras { name?, yaw, pitch } (degrees: yaw about +Y from front, 90 = right; pitch = eye above the horizon, 90 = top) or { name?, direction: [x, y, z] } (subject to eye); orthographic cameras share the one pixels-per-meter scale',
    },
    materials: {
      enum: [...MATERIALS_MODES],
      description:
        "Surface materials (default palette): palette colors every slot; auto binds the Pack's own material/<slotName> output to the slot of the same name (same-Pack textures included) and keeps the palette color for slots without one. The result lists materialBinding per slot (pack, palette or reserved for the highlight and xray slots)",
    },
    mode: {
      enum: ['material', 'wireframe', ...ANALYSIS_MODES],
      description:
        "Display mode (default material): wireframe, or a surface-quality view: zebra (reflected parallel light stripes, view dependent), curvature-gaussian or curvature-mean (diverging blue-white-red shading). Surface views evaluate the session's NURBS patches exactly where render vertices lie on them and fall back to a quadric fit on the mesh elsewhere",
    },
    zebra: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'number', exclusiveMinimum: 0, maximum: 90 },
        orientation: { type: 'number' },
        refine: { type: 'integer', minimum: 0, maximum: 6 },
      },
      description:
        'Zebra stripes: angular stripe width in degrees (default 4), stripe direction in degrees from screen right (default 0), subdivision depth where stripes crowd (default 3)',
    },
    curvature: {
      type: 'object',
      additionalProperties: false,
      properties: { range: { type: 'number', exclusiveMinimum: 0 } },
      description:
        'Curvature shading: value at the ends of the diverging map (1/m^2 Gaussian, 1/m mean); default the 95th percentile of |value| in the scene. Pass one range to compare renders',
    },
    combs: {
      type: ['boolean', 'object'],
      properties: {
        scale: { type: 'number', exclusiveMinimum: 0 },
        samples: { type: 'integer', minimum: 2, maximum: 1024 },
      },
      description:
        'Curvature combs of the session feature lines (m.featureLine) as an overlay: true, or { scale (tooth meters per 1/m, default longest tooth 15 % of the line), samples (default 64) }',
    },
    overlays: {
      type: 'array',
      items: { enum: [...OVERLAY_KINDS] },
      uniqueItems: true,
      description:
        'Diagnostic overlays drawn through the preview display (tags, roles, elementIds, sharp, seams, normals, edges). edges is V-wire: every n-gon edge over the shaded body; with --frame only the edges inside the close-up frame',
    },
    annotate: {
      type: 'boolean',
      description:
        'Orthographic drawing sheet (default true): grid, scale bar, extent dimensions, design drawing curves and dimensions, extruded contours and --measure spans',
    },
    alpha: {
      type: 'boolean',
      description:
        'Make the background of each view PNG transparent (default false): the alpha channel is the exact subject mask, so model.compare and model.turntable key a dark subject on the dark backdrop without a color key. The contact sheet stays opaque',
    },
    measure: {
      type: 'array',
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to'],
        properties: { from: vec3, to: vec3, label: { type: 'string', maxLength: 40 } },
      },
      description:
        'World spans drawn as dimension lines in every orthographic view: true length in iso and for spans parallel to an axis view, else projected length with the 3D length',
    },
    xray: {
      type: 'string',
      description:
        'sel.* expression of an outer shell drawn see-through, so inner parts stay visible',
    },
    explode: {
      type: 'object',
      additionalProperties: false,
      required: ['by', 'distance'],
      properties: {
        by: { enum: ['tag', 'label', 'material', 'island'] },
        distance: { type: 'number', minimum: 0 },
        directions: { type: 'object', additionalProperties: vec3 },
      },
      description:
        'Exploded view: parts (faces grouped by tag, label, material or connected island) move apart by distance, along authored directions or away from the center',
    },
    section: {
      type: 'object',
      additionalProperties: false,
      required: ['point', 'normal'],
      properties: {
        point: vec3,
        normal: vec3,
        spacing: { type: 'number', exclusiveMinimum: 0 },
        angle: { type: 'number' },
      },
      description:
        'Section view: cut at the plane, keep the side opposite normal, cap the cut (even-odd, holes stay open) and hatch it; look from the normal side',
    },
  },
} as const;

const replaySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source'],
  properties: {
    ...commonArgs,
    steps: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
      minItems: 1,
      maxItems: 64,
      description:
        'Operation indices (model.history opIndex) to show, in order; default every successful operation that leaves faces, sampled to 64',
    },
    view: {
      type: ['string', 'object'],
      description:
        'Camera of every frame (default iso): a named view or a free camera { name?, yaw, pitch } / { name?, direction }',
    },
  },
} as const;

const RENDER_ERRORS = [
  'tool-invalid-args',
  'model-selection-empty',
  'model-work-budget',
  'model-capture-failed',
  'model-op-no-effect',
  'model-render-backend-unavailable',
  'model-render-gpu-error',
  'model-render-empty',
  'model-render-material-load-failed',
];

function modelImageCommand(
  id: 'model.render' | 'model.replay',
  title: string,
  summary: string,
  schema: ToolJsonSchema,
  execute: ToolExecutor<unknown, JsonValue>,
): ToolContribution {
  return defineCommand(
    {
      id,
      path: operationCommandPath(id),
      title,
      summary,
      realm: 'host',
      argsSchema: toolJsonSchema(schema),
      resultSchema: toolJsonSchema({ type: 'object' }),
      evidence: ['png'],
      capabilities: [],
      errors: RENDER_ERRORS,
      inputSchema: schema as JsonValue,
    },
    execute,
  );
}

/**
 * `model.render`: re-run a modeling Pack build in the capture Worker, export the
 * selected session state (final, a checkpoint or a step) as a session-local
 * MeshAsset, and draw it with the real Engine Renderer through the preview display
 * from a closed camera set: orthographic drawings on one scale with a sheet layer
 * (grid, scale bar, dimensions, design drawing, contours), optionally exploded,
 * sectioned or X-rayed. Writes one PNG per view plus a contact sheet under
 * `.forgeax/tool-runs/<run>/` and returns their artifacts.
 */
export function createModelRenderTool(projectRoot: string): ToolContribution {
  return modelImageCommand(
    'model.render',
    'Modeling render',
    'Renders a modeling Pack session state (final, --checkpoint or --step) with the real Engine Renderer from a fixed camera set (front/back/left/right/top/bottom/iso), orthographic on one scale by default with a drawing-sheet layer (grid, scale bar, extent dimensions, design drawing, contours, --measure spans); optional wireframe, --selector highlight, diagnostic overlays, --xray shell, --explode parts or --section plane; a rig posed with --u/--pose (parts in contact highlighted); returns per-view PNGs, a contact sheet and JSON facts.',
    argsSchema as unknown as ToolJsonSchema,
    async (args, context) =>
      (await import('./model-render.js')).renderModel(projectRoot, args, context),
  );
}

/**
 * `model.replay`: rebuild a modeling Pack session step by step from its journal
 * (a step snapshot after every operation) and render each state with one camera
 * framing all of them, as numbered frames plus a strip sheet labeled with the
 * operation, its label and author source line.
 */
export function createModelReplayTool(projectRoot: string): ToolContribution {
  return modelImageCommand(
    'model.replay',
    'Modeling replay',
    'Replays a modeling Pack session step by step: re-runs the build with a snapshot after every operation and renders the chosen --steps (default every operation that leaves faces, at most 64) with the real Engine Renderer from one fixed camera that frames every state; returns numbered frame PNGs, a labeled strip sheet and the operation, label and source line of each frame.',
    replaySchema as unknown as ToolJsonSchema,
    async (args, context) =>
      (await import('./model-render.js')).replayModel(projectRoot, args, context),
  );
}

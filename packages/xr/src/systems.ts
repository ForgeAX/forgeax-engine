import { defineSystem, Update, type World } from '@forgeax/engine-ecs';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { Transform } from '@forgeax/engine-scene';
import {
  XR_FRAME_RESOURCE_KEY,
  XR_SESSION_RESOURCE_KEY,
  XR_TRANSPORT_RESOURCE_KEY,
  XrController,
  XrHandValue,
  XrHead,
  XrPoseSpaceValue,
  type XrSessionResource,
  type XrTransport,
} from './components.js';
import {
  createFxr1FrameState,
  decodeFxr1Frame,
  FXR1_CONTROLLER_AIM_VALID,
  FXR1_CONTROLLER_GRIP_VALID,
  FXR1_TOTAL_BYTES,
  type Fxr1FrameState,
  type XrSessionState,
} from './fxr1.js';

interface XrIngestScratch {
  readonly packetBytes: Uint8Array;
  readonly frame: Fxr1FrameState;
  state: XrSessionState;
  historyInvalidatedThisFrame: boolean;
}

function createSessionResource(
  transport: XrTransport,
  scratch: XrIngestScratch,
): XrSessionResource {
  return {
    get state() {
      return scratch.state;
    },
    get capabilities() {
      return transport.capabilities;
    },
    get referenceSpace() {
      return transport.referenceSpace;
    },
    get displayRefreshRateHz() {
      return transport.displayRefreshRateHz;
    },
    get passthroughEnabled() {
      return transport.passthroughEnabled;
    },
    get historyInvalidatedThisFrame() {
      return scratch.historyInvalidatedThisFrame;
    },
    setReferenceSpace(space) {
      const res = transport.setReferenceSpace(space);
      if (res.ok) scratch.historyInvalidatedThisFrame = true;
      return res;
    },
    setPassthrough(enabled) {
      return transport.setPassthrough(enabled);
    },
    triggerHaptics(hand, intent) {
      return transport.triggerHaptics(hand, intent);
    },
  };
}

/** ECS world installer returned by `createXrPlugin`. */
export interface XrWorldPlugin {
  readonly name: string;
  install(world: World): void;
}

/**
 * Creates the vendor-neutral `@forgeax/engine-xr` plugin registering frame ingestion
 * and tracking-space rig synchronization on the ECS `Update` schedule.
 */
export function createXrPlugin(transport: XrTransport): XrWorldPlugin {
  const scratch: XrIngestScratch = {
    packetBytes: new Uint8Array(FXR1_TOTAL_BYTES),
    frame: createFxr1FrameState(),
    state: 'idle',
    historyInvalidatedThisFrame: false,
  };
  const session = createSessionResource(transport, scratch);

  const XrFrameIngestSystem = defineSystem({
    name: 'xr-frame-ingest',
    queries: [],
    fn: (_world) => {
      scratch.historyInvalidatedThisFrame = false;
      const polled = transport.pollFrame(scratch.packetBytes);
      if (!polled.ok) {
        scratch.frame.shouldRender = false;
        scratch.frame.viewsValid = false;
        scratch.frame.viewCount = 0;
        if (polled.error.code === 'xr-session-lost') {
          scratch.state = 'loss-pending';
          scratch.historyInvalidatedThisFrame = true;
        }
        return;
      }
      const decoded = decodeFxr1Frame(scratch.packetBytes.subarray(0, polled.value), scratch.frame);
      if (!decoded.ok) {
        scratch.frame.shouldRender = false;
        scratch.frame.viewsValid = false;
        scratch.frame.viewCount = 0;
        return;
      }
      if (scratch.state !== scratch.frame.sessionState) {
        scratch.historyInvalidatedThisFrame = true;
      }
      scratch.state = scratch.frame.sessionState;
      if (scratch.frame.referenceSpaceReset) {
        scratch.historyInvalidatedThisFrame = true;
      }
    },
  });

  function writePoseAtRow(
    posCol: Float32Array,
    quatCol: Float32Array,
    rowIndex: number,
    pose: { readonly pos: Float32Array; readonly quat: Float32Array },
  ): void {
    posCol.set(pose.pos, rowIndex * 3);
    quatCol.set(pose.quat, rowIndex * 4);
  }

  const XrRigSyncSystem = defineSystem({
    name: 'xr-rig-sync',
    after: [XrFrameIngestSystem],
    queries: [
      { read: [XrHead], write: [Transform] },
      { read: [XrController], write: [Transform] },
    ],
    fn: (_world, [heads, controllers]) => {
      const frame = scratch.frame;
      if (!frame.viewsValid) return;

      const headSpans = heads.spans();
      if (headSpans.ok) {
        for (const span of headSpans.value) {
          const activeCol = span.get(XrHead).active;
          const trCols = span.mut(Transform);
          for (let i = 0; i < span.length; i++) {
            if (!activeCol[i]) continue;
            writePoseAtRow(trCols.pos, trCols.quat, i, frame.head);
          }
        }
      }

      const ctrlSpans = controllers.spans();
      if (ctrlSpans.ok) {
        for (const span of ctrlSpans.value) {
          const ctrlCols = span.get(XrController);
          const trCols = span.mut(Transform);
          for (let i = 0; i < span.length; i++) {
            const state =
              ctrlCols.hand[i] === XrHandValue.right ? frame.controllers[1] : frame.controllers[0];
            const useAim = ctrlCols.poseSpace[i] === XrPoseSpaceValue.aim;
            const validBit = useAim ? FXR1_CONTROLLER_AIM_VALID : FXR1_CONTROLLER_GRIP_VALID;
            if ((state.flags & validBit) === 0) continue;
            writePoseAtRow(trCols.pos, trCols.quat, i, useAim ? state.aim : state.grip);
          }
        }
      }
    },
  });

  return definePlugin(
    {
      id: 'forgeax:xr',
      displayName: 'OpenXR',
      realm: 'world',
      capabilities: ['xr'],
      origin: 'engine',
      summary: 'Ingests FXR1 OpenXR frames and synchronizes tracking-space rig transforms.',
    },
    {
      name: '@forgeax/engine-xr',
      install(world: World) {
        world.insertResource(XR_TRANSPORT_RESOURCE_KEY, transport);
        world.insertResource(XR_SESSION_RESOURCE_KEY, session);
        world.insertResource(XR_FRAME_RESOURCE_KEY, scratch.frame);
        world.addSystem(Update, XrFrameIngestSystem).unwrap();
        world.addSystem(Update, XrRigSyncSystem).unwrap();
      },
    },
  );
}

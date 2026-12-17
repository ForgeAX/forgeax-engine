/**
 * Build-time entry: cooks an authored Scene into a streamed world. Import it from a Pack source;
 * a running game needs only the manifest it writes.
 */
export {
  cookWorld,
  WORLD_OBJECT_COMPONENT,
  WorldCookError,
  type WorldCookErrorCode,
  type WorldCookInput,
  type WorldCookOutput,
} from './streaming/cook/world-cook';

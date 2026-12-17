// @forgeax/engine-net -- memory transport, replication session, and profile-driven ECS sync.
//
// Depends on @forgeax/engine-ecs (World, schedule), @forgeax/engine-plugin (Plugin),
// and @forgeax/engine-types (Result, errors). No WebSocket, browser, app, or runtime dependency.

// Endpoint contract (requirements AC-02, AC-13)
export type { EndpointEvent, NetEndpoint, NetEndpointConnector, PeerId } from './endpoint/endpoint';
export type { EndpointErrorCode, EndpointErrorDetail } from './endpoint/errors';
export {
  EndpointError,
  isEndpointError,
} from './endpoint/errors';
// Memory endpoint (requirements AC-03)
export * from './endpoint/memory';
export type { ReplicationVisibility } from './replication/authority';
export { AuthorityCoordinator, createAuthorityCoordinator } from './replication/authority';
export { decodeReplicationPacket, encodeReplicationPacket } from './replication/codec';
export * from './replication/constants';
export * from './replication/errors';
export type {
  ReplicaFieldBlend,
  ReplicaInterpolation,
  ReplicaInterpolationSpec,
  ReplicaPresentedValue,
} from './replication/interpolation';
export { defineReplicaInterpolation } from './replication/interpolation';
export type {
  DefineReplicationOptions,
  ReplicationLimits,
  ReplicationProfile,
} from './replication/profile';
export {
  DEFAULT_REPLICATION_LIMITS,
  defineReplication,
  validateHandshake,
} from './replication/profile';
export type * from './replication/protocol';
export * from './replication/replica';
export type {
  NetPluginConfig,
  NetSessionConfig,
  PeerSnapshot,
  RawMessage,
  ReplicationPeerSnapshot,
  SessionSnapshot,
} from './session/net-session';
// Session (requirements AC-04)
export { NetSession, NetSessionResource, netPlugin } from './session/net-session';
export * from './session/recovery';

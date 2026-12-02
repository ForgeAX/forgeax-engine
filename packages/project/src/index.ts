// @forgeax/engine-project — packages/project/ directory, stable public identity, progressive disclosure exports (D-8, charter P1)
//
// Export order: most-used first → schema/types middle → constants/resolve last.
//   Top:    loadGameProject (primary entry point for every consumer)
//   Middle: GameProjectSchema (self-introspection, charter P2) + GameProject type
//   Bottom: FORGE_JSON constant + resolveDefaultScene + GameProjectError types

export type {
  ForgeGuidMalformedDetail,
  ForgeMissingDetail,
  ForgeParseFailedDetail,
  ForgeSceneUnresolvedDetail,
  ForgeSchemaInvalidDetail,
  ForgeUnknownFieldDetail,
  GameProjectErrorCode,
  GameProjectErrorDetail,
} from './errors.js';
export { GameProjectError } from './errors.js';
export {
  AssetLibrarySpecifier,
  FORGE_JSON,
  type GameProject,
  type GameProjectRoots,
  GameProjectRootsSchema,
  GameProjectSchema,
  loadGameProject,
  loadGameProjectSync,
  PluginRealmSchema,
} from './loader.js';

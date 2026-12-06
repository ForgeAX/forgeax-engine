import type { AssetHandle } from './asset-handle';

export interface Package {
  readonly path: string;
  readonly assetGuids: ReadonlySet<string>;
  readonly assetCount: number;
}

declare const LocalEntityIdBrand: unique symbol;

/** Runtime SceneInstance slot brand (u32). */
export type LocalEntityId = number & { readonly [LocalEntityIdBrand]: void };

/** A stable, non-empty scene-local author key. Slashes are ordinary characters. */
export type SceneEntityKey = string;

/** An entity address in the scene that declares the reference. */
export type SceneEntityAddress = string | readonly [string, ...string[]];

/** Open map shape from component name to the per-component value record authored on a `SceneEntity`. */
export type ComponentValuesMap = {
  readonly [componentName: string]: Readonly<Record<string, unknown>>;
};

/** Single keyed SceneEntity POD shape. */
export interface SceneEntity {
  readonly components: Partial<ComponentValuesMap>;
  /** Optional nested SceneAsset declaration owned by this entity. */
  readonly instance?: SceneInstanceDeclaration;
}

/** Ordered explicit component updates applied to a nested scene instance. */
export interface SceneInstanceOverride {
  /** Address relative to the nested source scene. */
  readonly target: readonly [string, ...string[]];
  /** Component fields are validated using the target component schemas. */
  readonly components: Partial<ComponentValuesMap>;
}

/** Nested scene declaration attached to a named entity. */
export interface SceneInstanceDeclaration {
  readonly source: string | AssetHandle<'scene'>;
  readonly overrides?: readonly SceneInstanceOverride[];
}

/** Scene asset POD shape. */
export interface SceneAsset {
  readonly kind: 'scene';
  /** Stable named author entities; object insertion order is not semantic. */
  readonly entities: Readonly<Record<SceneEntityKey, SceneEntity>>;
  readonly skinGuids?: readonly string[];
}

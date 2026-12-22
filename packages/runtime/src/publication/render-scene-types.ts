import type { RenderFeatureHiddenEntityReport, VisibilitySnapshot } from '@forgeax/engine-render';
import type {
  CameraSnapshot,
  LightValidationError,
  MaterialSourceSnapshot,
  MeshMaterialBindingDiagnostic,
  MeshMaterialBindingSource,
  RenderResourceScope,
  ValidatedVolumetricFog,
  VolumeProjectorTuple,
  VolumetricFogLightKind,
} from '@forgeax/engine-render/internal';

export type { VisibilitySnapshot };

import type { EntityHandle } from '@forgeax/engine-ecs';
import type { Vec3 } from '@forgeax/engine-math';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import type * as pkg0 from '@forgeax/engine-types';
import type { AssetHandle, MeshAsset, SampledTextureAsset } from '@forgeax/engine-types';
import type { MaterialResource } from './material-resource';
export type RenderSceneBounds = Readonly<Record<'min' | 'max', readonly [number, number, number]>>;
export type FrameList<T> = readonly T[];
export type MaterialProgramInputs = Readonly<Record<string, unknown>>;
export interface ProjectedDecalSnapshot {
  readonly material: MaterialSnapshot;
}
export type MaterialTextureSource = Readonly<Record<string, unknown>>;
export type LightFunctionSnapshot = {
  readonly materialHandle?: number | undefined;
  readonly sourceAssets?: MaterialSourceSnapshot | undefined;
  readonly material?:
    | {
        readonly materialHandle?: number | undefined;
        readonly sourceAssets?: MaterialSourceSnapshot | undefined;
      }
    | undefined;
};
export type LightTextureSource = Readonly<Record<string, unknown>>;
export type PointsLinesRetainedSnapshot = Readonly<Record<string, unknown>>;
export type InstanceCollectionId = string | number;
export type MaterialSourceEntries = readonly (Readonly<
  Record<'pass' | 'specializationKey' | 'identity', string>
> & { readonly [k: string]: unknown })[];
export type ReflectionProbeFact = Readonly<Record<string, unknown>>;
export type EnvironmentFrame = Readonly<Record<string, unknown>>;
export type FogFrame = Readonly<Record<string, unknown>>;
export type FogSelectionFailure = Readonly<Record<string, unknown>>;
export type DispatchList = FrameList<DispatchEntry>;
export interface AcceptedMaterial {
  readonly resource: unknown;
  readonly snapshot: MaterialSnapshot;
  readonly passes: readonly unknown[];
  readonly bindings: number;
  readonly programs?: unknown;
}
export type DirectionalLightSnapshot = Readonly<Record<'direction' | 'color', Vec3>> &
  Readonly<Record<'intensity' | 'contactShadowLength', number>> &
  ({ readonly [K in 'lightingChannels' | 'sourceAngle']?: number } & {
    readonly kind: 'directional';
    readonly entity?: EntityHandle;
    readonly perPixelAtmosphereTransmittance?: boolean;
    readonly lightFunction?: LightFunctionSnapshot | undefined;
  });
export type IesProfileSnapshot = {
  readonly [K in 'iesProfileHandle' | 'iesProfileSlice']?: number;
} & { readonly iesProfileData?: Uint8Array };
export type PunctualLightBase = IesProfileSnapshot &
  Readonly<Record<'position' | 'color', Vec3>> &
  Readonly<Record<'intensity' | 'invRangeSquared', number>> & {
    readonly lightingChannels?: number;
    readonly entity?: EntityHandle | number;
    readonly lightFunction?: LightFunctionSnapshot | undefined;
  };
export type PunctualShadowCommon = Readonly<Record<'mapSize' | 'nearPlane' | 'farPlane', number>> &
  ({ readonly [K in 'shadowCasterChannels' | 'shadowRevision']?: number } & {
    readonly [K in 'pcfKernelSize' | 'shadowFilter' | 'shadowBiasMode']?: number;
  } & {
    readonly staticShadowCache?: true;
    readonly shadowIntensity?: number;
    readonly shadowAutoUpdate?: boolean;
  });
export type PointLightSnapshot = PunctualLightBase & {
  readonly [K in 'decay' | 'sourceRadius' | 'sourceLength']?: number;
} & { readonly [K in 'shadowAtlasLayer' | 'shadowNear' | 'shadowFar']?: number } & {
  readonly [K in 'shadowIntensity' | 'pcfKernelSize']?: number;
} & { readonly [K in 'sourceAxis' | 'axisX' | 'axisY']?: Vec3 } & { readonly kind: 'point' };
export type PointShadowSnapshot = PunctualShadowCommon &
  Readonly<Record<'entity' | 'depthBias' | 'normalBias' | 'shadowAtlasLayer', number>> & {
    readonly shadowMatrices: Float32Array;
    readonly position: Vec3;
  };
export type SpotLightSnapshot = PunctualLightBase &
  PunctualShadowCommon &
  Readonly<Record<'cosInner' | 'cosOuter' | 'shadowAtlasTile', number>> &
  ({ readonly [K in 'shadowMapAspect' | 'sourceRadius' | 'sourceLength']?: number } & {
    readonly [K in 'decay' | 'cookieHandle' | 'cookieSlice']?: number;
  } & { readonly [K in 'projectorSlice' | 'rollDeg' | 'depthBias']?: number } & {
    readonly [K in 'normalBias' | 'projectorGeneration']?: number;
  } & { readonly [K in 'cookieSource' | 'projectorSource']?: LightTextureSource } & {
    readonly [K in 'cookieMatrix' | 'projectorMatrix']?: Float32Array;
  } & {
    readonly lightViewProj: Float32Array | undefined;
    readonly castShadow: boolean;
    readonly direction: Vec3;
    readonly kind: 'spot';
    readonly projectorRevision?: number;
    readonly authoredShadowMatrix?: true;
    readonly projectorHandle?: AssetHandle<'texture'>;
    readonly projectorAsset?: pkg0.TextureAsset;
    readonly projectorGuid?: string;
  });
export type RectAreaDirectLightSnapshot = PunctualLightBase &
  Readonly<Record<'halfWidth' | 'halfHeight', number>> &
  Readonly<Record<'axisX' | 'axisY', Vec3>> &
  ({ readonly [K in 'shadowAtlasTile' | 'sourceTextureHandle']?: number } & {
    readonly kind: 'rect-area';
    readonly cookieSlice?: number;
    readonly cookieSource?: LightTextureSource;
  });
export type LightRoster = Readonly<Record<'depthBias' | 'normalBias', number | undefined>> & {
  readonly directional: DirectionalLightSnapshot | undefined;
  readonly directionalCount: number;
  readonly additionalDirectional?: readonly DirectionalLightSnapshot[];
  readonly ignoredDirectionalShadowCasters?: readonly EntityHandle[];
  readonly point: readonly PointLightSnapshot[];
  readonly spot: readonly SpotLightSnapshot[];
  readonly rect: readonly RectAreaDirectLightSnapshot[];
  readonly directionalShadowError: LightValidationError | undefined;
  readonly pointShadow: readonly PointShadowSnapshot[];
  readonly directionalCsmConfig: DirectionalCsmConfig | undefined;
  readonly directionalCsmDirection: Vec3 | undefined;
};
export type EnvironmentEntitySnapshot = Readonly<
  Record<'equirectHandle' | 'entityHandle', number>
> & {
  readonly featureEnvironment?: Record<string, unknown>;
  readonly rotation: readonly [number, number, number, number];
};
export type SkylightSnapshot = EnvironmentEntitySnapshot & {
  readonly [K in 'ambientIrradiance']?: readonly [number, number, number];
} & { readonly [K in 'capturePosition']?: readonly [number, number, number] } & {
  readonly targetEnvironment?: import('@forgeax/engine-render').RenderTargetEnvironmentSource;
  readonly groundColor?: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
};
export interface SkyboxSnapshot extends EnvironmentEntitySnapshot {
  readonly mode: number;
}
export type ExtractedVolumetricFog = { readonly [K in 'guid' | 'digest']?: string } & {
  readonly [K in 'generation' | 'worldTimeSeconds']?: number;
} & { readonly [K in 'lightEntity' | 'pointLightEntity']?: EntityHandle } & {
  readonly additional?: readonly ExtractedVolumetricFog[];
  readonly status: 'off' | 'available' | 'degraded';
  readonly fog?: ValidatedVolumetricFog;
  readonly densityHandle?: AssetHandle<'texture' | 'gpu-texture'>;
  readonly densityAsset?: SampledTextureAsset;
  readonly spotLightEntity?: EntityHandle;
  readonly lightKind?: VolumetricFogLightKind;
  readonly projector?: VolumeProjectorTuple;
  readonly projectorHandle?: AssetHandle<'texture'>;
  readonly projectorAsset?: pkg0.TextureAsset;
};
export type WaterOwnerIdentity = Readonly<Record<'guid' | 'worldIdentity', string>> &
  Readonly<Record<'generation' | 'zoneGeneration', number>>;
export type WaterMeshTilePayload = Readonly<Record<'bytes' | 'coverageBytes', Uint8Array>> & {
  readonly layout: Readonly<{
    schemaVersion: number;
    strideBytes: number;
    offsets: Readonly<Record<string, number>>;
    byteLength: number;
    coverageByteLength: number;
    layoutHash: string;
    dataHash: string;
    coverageDataHash: string;
  }>;
  readonly transitionTargets: readonly Readonly<
    Readonly<Record<'instanceIndex' | 'bodyGeneration', number>> & { readonly bodyGuid: string }
  >[];
  readonly drawKey: string;
};
export type RenderableSnapshot = {
  readonly [K in 'renderLayers' | 'layer' | 'assetHandle']?: number;
} & { readonly [K in 'lodHysteresis' | 'shadowChannels' | 'lightingChannels']?: number } & {
  readonly [K in 'frustumCulled' | 'shadowCaster' | 'shadowReceiver']?: false;
} & { readonly [K in 'waterGpuMesh']?: Record<string, unknown> } & {
  readonly waterOwner?: Readonly<
    WaterOwnerIdentity &
      ({ readonly [K in 'zoneGuid' | 'viewIdentity' | 'drawKey']?: string } & {
        readonly targetFormat?: 'rgba16float' | 'rgba32float';
      })
  >;
  readonly waterMeshTiles?: Readonly<
    WaterMeshTilePayload &
      (Readonly<Record<'bodyGuid' | 'worldIdentity' | 'viewIdentity', string>> &
        Readonly<Record<'bodyGeneration' | 'zoneGeneration', number>>)
  >;
  readonly waterMeshSource?: Readonly<
    WaterOwnerIdentity & {
      readonly zoneGuid: string;
      readonly targetFormat: 'rgba16float' | 'rgba32float';
      readonly materialStartIndex: number;
      readonly views: readonly Readonly<{
        readonly viewIdentity: string;
        readonly draws: readonly Readonly<
          WaterMeshTilePayload &
            (Readonly<Record<'materialIndex' | 'instanceCount', number>> & {
              readonly mesh: MeshAsset;
              readonly localAabb: Float32Array;
              readonly gpu?: Record<string, unknown>;
            })
        >[];
      }>[];
    }
  >;
  readonly gpuVertexSource?: { readonly feature: string; readonly resource: string };
  readonly pipelinePreparation?: readonly Omit<DispatchEntry, 'entityIndex' | 'renderableIndex'>[];
  readonly terrain?: {
    readonly handle: number;
    readonly asset?: number;
    readonly extraAssetHandles?: readonly number[];
  };
  readonly terrainSection?: {
    readonly source: Record<string, unknown>;
    readonly index: number;
    readonly lod: number;
    readonly neighbors: readonly number[];
    readonly materialReuse?: Readonly<
      Record<'sourceSnapshot' | 'projectedSnapshot', MaterialSnapshot>
    > & {
      readonly world: RenderResourceScope;
      readonly source: MaterialResource;
      readonly layerFrame: object | undefined;
      readonly acceptedMaterial: AcceptedMaterial;
      readonly dispatch: readonly DispatchEntry[];
    };
  };
  readonly glyph?: { readonly font: number };
  readonly nativeDraw?: { readonly key: string };
  readonly generatedMesh?: import('@forgeax/engine-types').MeshAsset;
  readonly authorVisible?: boolean;
  readonly transform: TransformSnapshot;
  readonly lods?: readonly pkg0.MeshLodLevel[];
  readonly localAabb?: Float32Array;
  readonly material: MaterialResource;
  readonly materials: readonly MaterialResource[];
  readonly materialOverrides?: readonly (MaterialResource | undefined)[];
  readonly materialBindingSources: readonly MeshMaterialBindingSource[];
  readonly materialBindingDiagnostics?: readonly MeshMaterialBindingDiagnostic[];
  readonly entityKey: number;
  readonly instances?: InstancesSnapshot;
  readonly skinBinding?: { readonly skeleton: number };
  readonly capsuleShadowRequested?: true;
  readonly mobility?: 'static';
  readonly morph?: MorphSnapshot;
  readonly temporal?: RenderableTemporalSnapshot;
  readonly pointsLines?: PointsLinesRetainedSnapshot;
};
export type RenderablePreviousSource = 'last-submitted' | 'current-seed';
type RenderableReactiveReasonU0 = 'new-slot' | 'generation-reuse' | 'reentered';
type RenderableReactiveReasonU1 = 'geometry-revision' | 'material-revision';
type RenderableReactiveReasonU2 = 'displacement-source' | 'skinning-deformation';
export type RenderableReactiveReason =
  | RenderableReactiveReasonU0
  | RenderableReactiveReasonU1
  | RenderableReactiveReasonU2;
export type RenderableTemporalSnapshot = Readonly<Record<'motionValid' | 'reactive', boolean>> & {
  readonly previousSource: RenderablePreviousSource;
  readonly reactiveReasons: readonly RenderableReactiveReason[];
  readonly previousTransform: TransformSnapshot;
  readonly previousInstances: InstancesSnapshot | undefined;
};
export interface MorphSnapshot {
  readonly weights: Float32Array;
  readonly targetCount: number;
}
export type InstancesSnapshotBase = Readonly<
  Record<'instanceCount' | 'cacheKey' | 'archVersion', number>
> & {
  readonly transforms: Float32Array;
};
export interface InstancesSnapshot extends InstancesSnapshotBase {
  readonly colors?: Float32Array;
  readonly numCustomDataFloats?: number;
  readonly customData?: Float32Array;
  readonly randomSeed?: number;
  readonly collectionId?: InstanceCollectionId;
  readonly cacheIdentity?: string;
  readonly generations?: Uint32Array;
  readonly revision?: number;
  readonly dirtyRanges?: readonly {
    readonly start: number;
    readonly end: number;
  }[];
}
export interface TransformSnapshot {
  readonly world: Float32Array;
}
export type MaterialSnapshot = Readonly<Record<'metallic' | 'roughness', number>> & {
  readonly [K in 'deferredPass' | 'transparent']?: boolean | undefined;
} & { readonly [K in 'specularColor']?: readonly [number, number, number] | undefined } & {
  readonly [K in 'materialHandle' | 'standardTextureMask']?: number | undefined;
} & { readonly [K in 'emissiveIntensity' | 'occlusionStrength']?: number | undefined } & {
  readonly [K in 'authoredTextureFields']?: ReadonlySet<string> | undefined;
} & { readonly [K in 'baseColorTexture']?: AssetHandle<'texture' | 'gpu-texture'> | undefined } & {
  readonly [K in 'metallicRoughnessTexture']?: AssetHandle<'texture' | 'gpu-texture'> | undefined;
} & { readonly [K in 'normalTexture']?: AssetHandle<'texture' | 'gpu-texture'> | undefined } & {
  readonly [K in 'emissiveTexture']?: AssetHandle<'texture' | 'gpu-texture'> | undefined;
} & {
  readonly materialContext?: Pick<MaterialSnapshotContext, 'geometry' | 'vertexColor'>;
  readonly waterDeformation?:
    | import('@forgeax/engine-types').MaterialDeformationDeclaration
    | undefined;
  readonly materialPublication?:
    | {
        readonly identity: import('@forgeax/engine-render/internal').MaterialDrawObservation['publication'];
        readonly programs: readonly import('@forgeax/engine-render/internal').MaterialDrawObservation['program'][];
      }
    | undefined;
  readonly materialSurfacePrograms?:
    | Readonly<{
        'ray-hit'?: { readonly programKey: string; readonly evaluateCoverage: boolean };
        'card-capture'?: { readonly programKey: string };
      }>
    | undefined;
  readonly materialSceneIndexProgramKeys?:
    | Readonly<Record<string, MaterialSceneIndexProgramKey>>
    | undefined;
  readonly paramSnapshot?: Readonly<Record<string, number | number[] | string>> | undefined;
  readonly textureCoordinates?: ReadonlyMap<string, pkg0.MaterialTextureCoordinates> | undefined;
  readonly textureHandles?: ReadonlyMap<string, AssetHandle<'texture' | 'gpu-texture'>> | undefined;
  readonly textureSources?: ReadonlyMap<string, MaterialTextureSource> | undefined;
  readonly videoTextureFields?: ReadonlyMap<string, AssetHandle<'video'>> | undefined;
  readonly samplerHandles?: ReadonlyMap<string, AssetHandle<'sampler'>> | undefined;
  readonly staticSwitches?: pkg0.MaterialAsset['staticSwitches'];
  readonly sourceAssets?: MaterialSourceSnapshot;
  readonly positionBounds?: pkg0.MaterialProgramAbi['positionBounds'];
  readonly materialProgramInputs?: Readonly<Record<string, MaterialProgramInputs>>;
  readonly passes: readonly pkg0.MaterialPass[];
  readonly immutableValues?: true;
  readonly baseColor: Vec3;
  readonly surfaceModel?: pkg0.MaterialSurfaceModel | undefined;
  readonly emissive?: readonly [number, number, number] | undefined;
  readonly materialShaderId?: string | undefined;
  readonly materialProgramKeys?: Readonly<Record<string, string>> | undefined;
  readonly renderState?: pkg0.MaterialRenderState | undefined;
  readonly materialParamSchema?: readonly pkg0.ParamSchemaEntry[] | undefined;
  readonly authoredSamplerFields?: ReadonlySet<string> | undefined;
  readonly occlusionTexture?: AssetHandle<'texture' | 'gpu-texture'> | undefined;
  readonly normalScale?: readonly [number, number] | undefined;
};
export interface MaterialSceneIndexProgramKey {
  readonly specializationKey: string;
  readonly pass: 'forward' | 'shadow' | 'depth';
}
export interface MaterialSnapshotContext {
  readonly geometry: MaterialCookRasterContext['geometry'];
  readonly vertexColor: boolean;
  readonly cache: MaterialSourceEntries;
}
export type MaterialSnapshotContexts = Map<string, MaterialSnapshotContext>;
export type DispatchEntry = Readonly<
  Record<
    'entityIndex' | 'materialHandle' | 'renderableIndex' | 'passIndex' | 'queue' | 'layer',
    number
  >
> &
  Readonly<Record<'vertexEntry' | 'fragmentEntry' | 'materialShaderId', string | undefined>> & {
    readonly defines: Record<string, string> | undefined;
    readonly renderState: pkg0.MaterialRenderState | undefined;
    readonly tags: Record<string, string>;
    readonly stencilReference?: number;
  };
export interface WaterMeshSourceState {
  readonly system: object | undefined;
  readonly inputKey: string;
  readonly ownerEntityKeys: readonly number[];
  readonly ownerSources?: readonly WaterMeshOwnerSource[];
}
export interface WaterMeshOwnerSource {
  readonly entityKey: number;
  readonly source: NonNullable<RenderableSnapshot['waterMeshSource']>;
  readonly materials: readonly MaterialResource[];
}
export interface WaterMeshOwnerRefresh extends WaterMeshSourceState {
  readonly worldId: number;
  readonly ownerEntityKeys: readonly number[];
  readonly ownerSources: readonly WaterMeshOwnerSource[];
}
export type ExtractedFrame = Readonly<Record<'skylightCount' | 'skyboxCount', number>> & {
  readonly cubeCameras: readonly {
    readonly target: import('@forgeax/engine-render').RenderTarget;
    readonly entityKey?: number;
    readonly [k: string]: unknown;
  }[];
  readonly lightFunctionAtlasSettings?:
    | import('@forgeax/engine-render').LightFunctionAtlasSettingsData
    | undefined;
  readonly activeCamera?: import('@forgeax/engine-render/internal').ActiveCamera | undefined;
  readonly waterBodies?: readonly {
    readonly body?: number;
    readonly extraAssetHandles?: readonly number[];
  }[];
  readonly terrains?: readonly ({ readonly [K in 'asset' | 'handle']?: number } & {
    readonly extraAssetHandles?: readonly number[];
  })[];
  readonly cameraVisible?: ((source: RenderableSnapshot) => boolean) | undefined;
  readonly waterMeshOwnerRefreshes?: readonly WaterMeshOwnerRefresh[];
  readonly projectedDecals?: readonly ProjectedDecalSnapshot[];
  readonly cameras: CameraSnapshot[];
  readonly auxiliaryCameras: readonly CameraSnapshot[];
  readonly reflectionProbes?: readonly ReflectionProbeFact[];
  readonly lights: LightRoster;
  readonly environment: EnvironmentFrame | undefined;
  readonly environmentReady: boolean;
  readonly volumetricFog?: ExtractedVolumetricFog;
  readonly cloudLayer?: import('@forgeax/engine-render/internal').ExtractedCloudLayer;
  readonly waterZones?: readonly { readonly zone?: number }[];
  readonly renderables: FrameList<RenderableSnapshot>;
  readonly dispatch: DispatchList;
  readonly skylight: SkylightSnapshot | undefined;
  readonly skybox: SkyboxSnapshot | undefined;
  readonly fog: FogFrame | undefined;
  readonly fogFailure?: FogSelectionFailure;
  readonly frustumStats: { readonly culled: number; readonly total: number };
  readonly visibilityStats: { readonly explicitlyHidden: number };
  readonly materialTextureSources?: MaterialTextureSourceStats;
  readonly postProcessParams: ReadonlyMap<string, Uint8Array>;
  readonly visibilitySnapshot: VisibilitySnapshot | undefined;
  readonly hiddenEntityReports: readonly RenderFeatureHiddenEntityReport[];
};
export interface MaterialTextureSourceStats {
  sourceFieldsVisited: number;
  producerRoutes: Record<string, number>;
}
export type DirectionalCsmConfig = Readonly<
  Record<
    | 'cascadeCount'
    | 'splitLambda'
    | 'cascadeBlend'
    | 'mapSize'
    | 'shadowDistance'
    | 'shadowFilter'
    | 'shadowAngularRadius'
    | 'maxPenumbraTexels',
    number
  >
> &
  ({ readonly [K in 'shadowMapAspect' | 'shadowCasterChannels']?: number } & {
    readonly [K in 'shadowRevision' | 'shadowBiasMode' | 'shadowRadius']?: number;
  } & { readonly [K in 'shadowAutoUpdate' | 'staggerCascades']?: boolean } & {
    readonly shadowIntensity?: number;
    readonly shadowViewProjection?: Float32Array;
    readonly staticShadowCache?: true;
  });

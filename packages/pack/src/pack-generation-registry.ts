const namedGenerationImports = new Map<string, Set<string>>();

/**
 * Register pure authoring symbols permitted in isolated live Pack generation
 * for both `@forgeax/engine/<entry>` and `@forgeax/engine-<entry>`.
 */
export function registerPackGenerationNamedImports(entry: string, names: Iterable<string>): void {
  const normalized = entry.trim();
  if (normalized.length === 0) {
    throw new TypeError('Pack generation import entry must be a non-empty subpath');
  }
  for (const specifier of [`@forgeax/engine/${normalized}`, `@forgeax/engine-${normalized}`]) {
    let bucket = namedGenerationImports.get(specifier);
    if (bucket === undefined) {
      bucket = new Set<string>();
      namedGenerationImports.set(specifier, bucket);
    }
    for (const name of names) {
      if (name.length > 0) {
        bucket.add(name);
      }
    }
  }
}

export function getPackGenerationNamedImports(specifier: string): ReadonlySet<string> | undefined {
  return namedGenerationImports.get(specifier);
}

const CORE_GENERATION_NAMED_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  render: [
    'Materials',
    'Camera',
    'CameraView',
    'DynamicResolution',
    'MeshFilter',
    'MeshRenderer',
    'DirectionalLight',
    'PointLight',
    'SpotLight',
    'ReflectionProbe',
    'REFLECTION_PROBE_UPDATE_ON_CHANGE',
    'perspective',
    'orthographic',
    'ANTIALIAS_FXAA',
    'ANTIALIAS_TAA',
    'Atmosphere',
    'VolumetricCloudLayer',
    'Fog',
    'FogModeValue',
    'SKYBOX_MODE_CUBEMAP',
    'SkyboxBackground',
    'Skylight',
    'TONEMAP_ACES_FILMIC',
    'BLOOM_DISABLED',
    'BLOOM_ENABLED',
    'CAMERA_EXPOSURE_MODE_AUTO',
    'CAMERA_EXPOSURE_MODE_MANUAL',
  ],
  scene: ['Name', 'Transform', 'ChildOf', 'Children', 'Mobility'],
  terrain: ['Terrain'],
  physics: [
    'CharacterController',
    'Collider',
    'ColliderShapeValue',
    'RigidBody',
    'RigidBodyTypeValue',
  ],
  'geometry/skinning': ['Skin'],
  // The pointer-target marker is authored data; its plugin and resource are runtime.
  'runtime/picking': ['Pickable'],
};

for (const [entry, names] of Object.entries(CORE_GENERATION_NAMED_IMPORTS)) {
  registerPackGenerationNamedImports(entry, names);
}

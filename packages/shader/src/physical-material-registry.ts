// Pure-ESM runtime registry for optional physical material WGSL lobes.
// Holds ZERO static `.wgsl` imports so minimal PBR/Unlit bundles keep unused lobes at 0 B.

export interface PhysicalMaterialWgslBundle {
  readonly clearcoat?: string | undefined;
  readonly sheen?: string | undefined;
  readonly cloth?: string | undefined;
  readonly anisotropy?: string | undefined;
  readonly iridescence?: string | undefined;
  readonly thinTranslucent?: string | undefined;
  readonly transmission?: string | undefined;
  readonly hair?: string | undefined;
  readonly eye?: string | undefined;
  readonly subsurface?: string | undefined;
  readonly preintegratedSkin?: string | undefined;
}

interface MutablePhysicalMaterialWgslBundle {
  clearcoat: string;
  sheen: string;
  cloth: string;
  anisotropy: string;
  iridescence: string;
  thinTranslucent: string;
  transmission: string;
  hair: string;
  eye: string;
  subsurface: string;
  preintegratedSkin: string;
}

const PHYSICAL_MATERIAL_REGISTRY_KEY = Symbol.for('forgeax.shader.physicalMaterialWgsl');

function getRegistry(): MutablePhysicalMaterialWgslBundle {
  const host = globalThis as Record<symbol, MutablePhysicalMaterialWgslBundle | undefined>;
  let current = host[PHYSICAL_MATERIAL_REGISTRY_KEY];
  if (current === undefined) {
    current = {
      clearcoat: '',
      sheen: '',
      cloth: '',
      anisotropy: '',
      iridescence: '',
      thinTranslucent: '',
      transmission: '',
      hair: '',
      eye: '',
      subsurface: '',
      preintegratedSkin: '',
    };
    host[PHYSICAL_MATERIAL_REGISTRY_KEY] = current;
  }
  return current;
}

/** Register optional physical material WGSL chunks installed by opt-in Cordis plugins. */
export function registerPhysicalMaterialWgsl(partial: PhysicalMaterialWgslBundle): void {
  const registered = getRegistry();
  if (partial.clearcoat !== undefined) registered.clearcoat = partial.clearcoat;
  if (partial.sheen !== undefined) registered.sheen = partial.sheen;
  if (partial.cloth !== undefined) registered.cloth = partial.cloth;
  if (partial.anisotropy !== undefined) registered.anisotropy = partial.anisotropy;
  if (partial.iridescence !== undefined) registered.iridescence = partial.iridescence;
  if (partial.thinTranslucent !== undefined) registered.thinTranslucent = partial.thinTranslucent;
  if (partial.transmission !== undefined) registered.transmission = partial.transmission;
  if (partial.hair !== undefined) registered.hair = partial.hair;
  if (partial.eye !== undefined) registered.eye = partial.eye;
  if (partial.subsurface !== undefined) registered.subsurface = partial.subsurface;
  if (partial.preintegratedSkin !== undefined) {
    registered.preintegratedSkin = partial.preintegratedSkin;
  }
}

/** Read currently registered optional physical material WGSL chunks (empty strings if omitted). */
export function getPhysicalMaterialWgsl(): Readonly<PhysicalMaterialWgslBundle> {
  return getRegistry();
}

/** Clear all registered optional physical material WGSL chunks (used in unit tests). */
export function resetPhysicalMaterialWgsl(): void {
  const registered = getRegistry();
  registered.clearcoat = '';
  registered.sheen = '';
  registered.cloth = '';
  registered.anisotropy = '';
  registered.iridescence = '';
  registered.thinTranslucent = '';
  registered.transmission = '';
  registered.hair = '';
  registered.eye = '';
  registered.subsurface = '';
  registered.preintegratedSkin = '';
}

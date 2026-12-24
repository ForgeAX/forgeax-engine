import type {
  ClothPhysics,
  DeformableCommonPhysics,
  DeformableSpringParams,
  DeformableTopologyAnnotations,
  FleshPhysics,
} from '@forgeax/engine-types';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidSpring(value: unknown): value is DeformableSpringParams {
  if (!isPlainRecord(value)) return false;
  return isPositiveFinite(value.naturalFrequency) && isNonNegativeFinite(value.dampingRatio);
}

function normalizeNodeList(indices: unknown, nodeCount: number): readonly number[] | undefined {
  if (!Array.isArray(indices)) return undefined;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of indices) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item >= nodeCount)
      return undefined;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Validate and normalize pinnedNodes and named anchor groups against the control node count. */
export function normalizeTopologyAnnotations(
  input: DeformableTopologyAnnotations | undefined,
  nodeCount: number,
): DeformableTopologyAnnotations | undefined {
  if (input === undefined) return {};
  let pinnedNodes: readonly number[] | undefined;
  if (input.pinnedNodes !== undefined) {
    pinnedNodes = normalizeNodeList(input.pinnedNodes, nodeCount);
    if (!pinnedNodes) return undefined;
  }
  let anchors: Record<string, readonly number[]> | undefined;
  if (input.anchors !== undefined) {
    if (!isPlainRecord(input.anchors)) return undefined;
    anchors = {};
    for (const [name, list] of Object.entries(input.anchors)) {
      if (name.length === 0) return undefined;
      const normalized = normalizeNodeList(list, nodeCount);
      if (!normalized) return undefined;
      anchors[name] = normalized;
    }
  }
  return {
    ...(pinnedNodes && pinnedNodes.length > 0 ? { pinnedNodes } : {}),
    ...(anchors && Object.keys(anchors).length > 0 ? { anchors } : {}),
  };
}

function isValidCommonPhysics(physics: Record<string, unknown>): boolean {
  if (physics.particleMass !== undefined && !isPositiveFinite(physics.particleMass)) return false;
  if (physics.particleRadius !== undefined && !isNonNegativeFinite(physics.particleRadius))
    return false;
  if (physics.linearDamping !== undefined && !isNonNegativeFinite(physics.linearDamping))
    return false;
  if (physics.friction !== undefined && !isNonNegativeFinite(physics.friction)) return false;
  if (
    physics.restitution !== undefined &&
    (!isNonNegativeFinite(physics.restitution) || physics.restitution > 1)
  )
    return false;
  if (physics.selfContacts !== undefined && typeof physics.selfContacts !== 'boolean') return false;
  return true;
}

function isValidClothAnisotropic(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return isValidSpring(value.warp) && isValidSpring(value.weft) && isValidSpring(value.shear);
}

function isValidClothContact(value: Record<string, unknown>): boolean {
  if (value.oriented !== undefined && typeof value.oriented !== 'boolean') return false;
  if (value.surfaceRadius !== undefined && !isPositiveFinite(value.surfaceRadius)) return false;
  if (value.contactSkin !== undefined && !isNonNegativeFinite(value.contactSkin)) return false;
  if (
    value.additionalIterations !== undefined &&
    (!Number.isInteger(value.additionalIterations) || (value.additionalIterations as number) < 0)
  )
    return false;
  return true;
}

/** Validate cloth constitutive physics properties. */
export function isValidClothPhysics(value: unknown): value is ClothPhysics {
  if (!isPlainRecord(value)) return false;
  if (!isValidCommonPhysics(value)) return false;
  if (
    value.preset !== undefined &&
    !(['silk', 'cotton', 'denim', 'leather', 'rubber'] as unknown[]).includes(value.preset)
  )
    return false;
  if (value.arealDensity !== undefined && !isPositiveFinite(value.arealDensity)) return false;
  if (value.stretch !== undefined && !isValidSpring(value.stretch)) return false;
  if (value.bend !== undefined && !isValidSpring(value.bend)) return false;
  if (value.anisotropic !== undefined && !isValidClothAnisotropic(value.anisotropic)) return false;
  if (value.tensionOnly !== undefined && typeof value.tensionOnly !== 'boolean') return false;
  if (!isValidClothContact(value)) return false;
  return true;
}

function isValidFleshContinuum(physics: Record<string, unknown>): boolean {
  if (physics.youngModulus !== undefined && !isPositiveFinite(physics.youngModulus)) return false;
  if (
    physics.poissonRatio !== undefined &&
    (typeof physics.poissonRatio !== 'number' ||
      !Number.isFinite(physics.poissonRatio) ||
      physics.poissonRatio <= -1 ||
      physics.poissonRatio >= 0.5)
  )
    return false;
  if (
    physics.elasticDampingRatio !== undefined &&
    !isNonNegativeFinite(physics.elasticDampingRatio)
  )
    return false;
  if (physics.deformationDamping !== undefined && !isNonNegativeFinite(physics.deformationDamping))
    return false;
  if (physics.volumePreservation !== undefined && typeof physics.volumePreservation !== 'boolean')
    return false;
  if (physics.volumeFactor !== undefined && !isPositiveFinite(physics.volumeFactor)) return false;
  return true;
}

function isValidFleshPlasticity(physics: Record<string, unknown>): boolean {
  if (physics.plasticYield !== undefined && !isNonNegativeFinite(physics.plasticYield))
    return false;
  if (physics.plasticCreep !== undefined && !isNonNegativeFinite(physics.plasticCreep))
    return false;
  if (physics.plasticMax !== undefined && !isNonNegativeFinite(physics.plasticMax)) return false;
  return true;
}

/** Validate tetrahedral flesh constitutive physics properties. */
export function isValidFleshPhysics(value: unknown): value is FleshPhysics {
  if (!isPlainRecord(value)) return false;
  if (!isValidCommonPhysics(value)) return false;
  if (value.solver !== undefined && value.solver !== 'constraints' && value.solver !== 'fem')
    return false;
  if (
    value.cellModel !== undefined &&
    value.cellModel !== 'volume' &&
    value.cellModel !== 'corotational' &&
    value.cellModel !== 'neohookean'
  )
    return false;
  if (value.stretch !== undefined && !isValidSpring(value.stretch)) return false;
  if (value.volumeSoftness !== undefined && !isValidSpring(value.volumeSoftness)) return false;
  if (value.shapeMatchingSoftness !== undefined && !isValidSpring(value.shapeMatchingSoftness))
    return false;
  if (!isValidFleshContinuum(value)) return false;
  if (!isValidFleshPlasticity(value)) return false;
  return true;
}

function cloneCommonPhysics(src: DeformableCommonPhysics): DeformableCommonPhysics {
  return {
    ...(src.particleMass !== undefined ? { particleMass: src.particleMass } : {}),
    ...(src.particleRadius !== undefined ? { particleRadius: src.particleRadius } : {}),
    ...(src.linearDamping !== undefined ? { linearDamping: src.linearDamping } : {}),
    ...(src.friction !== undefined ? { friction: src.friction } : {}),
    ...(src.restitution !== undefined ? { restitution: src.restitution } : {}),
    ...(src.selfContacts !== undefined ? { selfContacts: src.selfContacts } : {}),
  };
}

/** Return a detached normalized copy of valid cloth physics properties. */
export function cloneClothPhysics(src: ClothPhysics): ClothPhysics {
  return {
    ...cloneCommonPhysics(src),
    ...(src.preset !== undefined ? { preset: src.preset } : {}),
    ...(src.arealDensity !== undefined ? { arealDensity: src.arealDensity } : {}),
    ...(src.stretch ? { stretch: { ...src.stretch } } : {}),
    ...(src.bend ? { bend: { ...src.bend } } : {}),
    ...(src.anisotropic
      ? {
          anisotropic: {
            warp: { ...src.anisotropic.warp },
            weft: { ...src.anisotropic.weft },
            shear: { ...src.anisotropic.shear },
          },
        }
      : {}),
    ...(src.tensionOnly !== undefined ? { tensionOnly: src.tensionOnly } : {}),
    ...(src.oriented !== undefined ? { oriented: src.oriented } : {}),
    ...(src.surfaceRadius !== undefined ? { surfaceRadius: src.surfaceRadius } : {}),
    ...(src.contactSkin !== undefined ? { contactSkin: src.contactSkin } : {}),
    ...(src.additionalIterations !== undefined
      ? { additionalIterations: src.additionalIterations }
      : {}),
  };
}

/** Return a detached normalized copy of valid flesh physics properties. */
export function cloneFleshPhysics(src: FleshPhysics): FleshPhysics {
  return {
    ...cloneCommonPhysics(src),
    ...(src.solver !== undefined ? { solver: src.solver } : {}),
    ...(src.cellModel !== undefined ? { cellModel: src.cellModel } : {}),
    ...(src.stretch ? { stretch: { ...src.stretch } } : {}),
    ...(src.volumeSoftness ? { volumeSoftness: { ...src.volumeSoftness } } : {}),
    ...(src.shapeMatchingSoftness
      ? { shapeMatchingSoftness: { ...src.shapeMatchingSoftness } }
      : {}),
    ...(src.youngModulus !== undefined ? { youngModulus: src.youngModulus } : {}),
    ...(src.poissonRatio !== undefined ? { poissonRatio: src.poissonRatio } : {}),
    ...(src.elasticDampingRatio !== undefined
      ? { elasticDampingRatio: src.elasticDampingRatio }
      : {}),
    ...(src.deformationDamping !== undefined ? { deformationDamping: src.deformationDamping } : {}),
    ...(src.volumePreservation !== undefined ? { volumePreservation: src.volumePreservation } : {}),
    ...(src.volumeFactor !== undefined ? { volumeFactor: src.volumeFactor } : {}),
    ...(src.plasticYield !== undefined ? { plasticYield: src.plasticYield } : {}),
    ...(src.plasticCreep !== undefined ? { plasticCreep: src.plasticCreep } : {}),
    ...(src.plasticMax !== undefined ? { plasticMax: src.plasticMax } : {}),
  };
}

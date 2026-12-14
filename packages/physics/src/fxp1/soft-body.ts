// Rapier-compatible SoftBodyMaterial and SoftBodyDesc builders for FXP1 Native Physics.

import { Fxp1ColliderDesc, type Fxp1Vec3, normVec3 } from './shapes-and-descs.js';

export interface Fxp1SpringSoftness {
  naturalFrequency: number;
  dampingRatio: number;
}

export class Fxp1SoftBodyMaterial {
  edgeSoftness: Fxp1SpringSoftness = { naturalFrequency: 30, dampingRatio: 1 };
  bendSoftness: Fxp1SpringSoftness = { naturalFrequency: 10, dampingRatio: 1 };
  volumeSoftness: Fxp1SpringSoftness = { naturalFrequency: 30, dampingRatio: 1 };
  shapeMatchingSoftness: Fxp1SpringSoftness = { naturalFrequency: 15, dampingRatio: 1 };
  youngModulus: number | undefined;
  poissonRatio = 0.3;
  elasticDampingRatio = 0.2;
  plasticYield: number | undefined;
  plasticCreep = 0;
  plasticMax = Infinity;
  deformationDamping = 0;
  tearStrain: number | undefined;
  tearForce: number | undefined;
  tearSmoothing = 0;
  maxTearsPerStep = 4;
  edgePlasticYield: number | undefined;
  edgePlasticCreep = 0;
  edgePlasticMax = Infinity;
  edgePlasticFlow = 0;
  interiorStrength = 1;

  static uniform(naturalFrequency: number, dampingRatio: number): Fxp1SoftBodyMaterial {
    const m = new Fxp1SoftBodyMaterial();
    const s = { naturalFrequency, dampingRatio };
    m.edgeSoftness = { ...s };
    m.bendSoftness = { ...s };
    m.volumeSoftness = { ...s };
    m.shapeMatchingSoftness = { ...s };
    return m;
  }

  tears(): boolean {
    return this.tearStrain !== undefined || this.tearForce !== undefined;
  }

  free(): void {}
}

export interface Fxp1ClothGridSpec {
  origin: Fxp1Vec3;
  du: Fxp1Vec3;
  dv: Fxp1Vec3;
  nu: number;
  nv: number;
  anisotropic?: {
    warp: Fxp1SpringSoftness;
    weft: Fxp1SpringSoftness;
    shear: Fxp1SpringSoftness;
  };
}

export class Fxp1SoftBodyDesc {
  kind: 'particles' | 'trimesh' | 'cloth' | 'cuboid' | 'tetrahedra' = 'particles';
  vertices: Float32Array;
  indices: Uint32Array | undefined;
  edges: Uint32Array | undefined;
  bendEdges: Uint32Array | undefined;
  cells: Uint32Array | undefined;
  edgeSoftnessIndices: Uint32Array | undefined;
  edgeSoftnessValues: Fxp1SpringSoftness[] | undefined;
  pinnedParticles: Uint32Array | undefined;
  material: Fxp1SoftBodyMaterial | undefined;
  softness: Fxp1SpringSoftness | undefined;
  particleMass = 0.1;
  particleRadius = 0.03;
  linearDamping = 0.05;
  gravityScale = 1;
  volumePreservation = false;
  volumeFactor = 1;
  cellModel: string | number = 0;
  solver: string | number = 0;
  selfContacts = false;
  tensionOnly = false;
  shapeMatching = false;
  surfaceCollider = true;
  friction = 0.5;
  restitution = 0.0;
  collisionGroups = 0xffffffff;
  solverGroups = 0xffffffff;
  cuboidSpec:
    | { center: Fxp1Vec3; halfExtents: Fxp1Vec3; nx: number; ny: number; nz: number }
    | undefined;
  clothSpec: Fxp1ClothGridSpec | undefined;

  constructor(vertices: Float32Array) {
    this.vertices = Float32Array.from(vertices);
  }

  static trimesh(vertices: Float32Array, indices: Uint32Array): Fxp1SoftBodyDesc {
    const d = new Fxp1SoftBodyDesc(vertices);
    d.kind = 'trimesh';
    d.indices = Uint32Array.from(indices);
    return d;
  }

  static cloth(
    origin: { x: number; y: number; z?: number },
    du: { x: number; y: number; z?: number },
    dv: { x: number; y: number; z?: number },
    nu: number,
    nv: number,
  ): Fxp1SoftBodyDesc {
    const orig = normVec3(origin);
    const stepU = normVec3(du);
    const stepV = normVec3(dv);
    const countU = Math.max(1, nu | 0);
    const countV = Math.max(1, nv | 0);
    const verts = new Float32Array(countU * countV * 3);
    let ptr = 0;
    for (let iu = 0; iu < countU; iu++) {
      for (let iv = 0; iv < countV; iv++) {
        verts[ptr++] = orig.x + iu * stepU.x + iv * stepV.x;
        verts[ptr++] = orig.y + iu * stepU.y + iv * stepV.y;
        verts[ptr++] = orig.z + iu * stepU.z + iv * stepV.z;
      }
    }
    const d = new Fxp1SoftBodyDesc(verts);
    d.kind = 'cloth';
    d.clothSpec = { origin: orig, du: stepU, dv: stepV, nu: countU, nv: countV };
    return d;
  }

  static clothAnisotropic(
    origin: { x: number; y: number; z?: number },
    du: { x: number; y: number; z?: number },
    dv: { x: number; y: number; z?: number },
    nu: number,
    nv: number,
    warp: Fxp1SpringSoftness,
    weft: Fxp1SpringSoftness,
    shear: Fxp1SpringSoftness,
  ): Fxp1SoftBodyDesc {
    const d = Fxp1SoftBodyDesc.cloth(origin, du, dv, nu, nv);
    if (d.clothSpec) {
      d.clothSpec.anisotropic = {
        warp: { ...warp },
        weft: { ...weft },
        shear: { ...shear },
      };
    }
    return d;
  }

  static cuboid(
    center: { x: number; y: number; z?: number },
    halfExtents: { x: number; y: number; z?: number },
    nx: number,
    ny: number,
    nz: number,
  ): Fxp1SoftBodyDesc {
    const c = normVec3(center);
    const h = normVec3(halfExtents);
    const verts = new Float32Array(nx * ny * nz * 3);
    let ptr = 0;
    for (let iz = 0; iz < nz; iz++) {
      const tz = nz > 1 ? (iz / (nz - 1)) * 2 - 1 : 0;
      for (let iy = 0; iy < ny; iy++) {
        const ty = ny > 1 ? (iy / (ny - 1)) * 2 - 1 : 0;
        for (let ix = 0; ix < nx; ix++) {
          const tx = nx > 1 ? (ix / (nx - 1)) * 2 - 1 : 0;
          verts[ptr++] = c.x + tx * h.x;
          verts[ptr++] = c.y + ty * h.y;
          verts[ptr++] = c.z + tz * h.z;
        }
      }
    }
    const d = new Fxp1SoftBodyDesc(verts);
    d.kind = 'cuboid';
    d.cuboidSpec = { center: c, halfExtents: h, nx, ny, nz };
    return d;
  }

  setEdges(edges: Uint32Array): this {
    this.edges = Uint32Array.from(edges);
    return this;
  }
  setBendEdges(edges: Uint32Array): this {
    this.bendEdges = Uint32Array.from(edges);
    return this;
  }
  static tetrahedra(vertices: Float32Array, cells: Uint32Array): Fxp1SoftBodyDesc {
    const d = new Fxp1SoftBodyDesc(vertices);
    d.kind = 'tetrahedra';
    d.cells = Uint32Array.from(cells);
    return d;
  }
  setCells(cells: Uint32Array): this {
    this.kind = 'tetrahedra';
    this.cells = Uint32Array.from(cells);
    return this;
  }
  setEdgeSoftness(indices: Uint32Array, softness: readonly Fxp1SpringSoftness[]): this {
    this.edgeSoftnessIndices = Uint32Array.from(indices);
    this.edgeSoftnessValues = softness.map((s) => ({ ...s }));
    return this;
  }
  setPinnedParticles(indices: Uint32Array): this {
    this.pinnedParticles = Uint32Array.from(indices);
    return this;
  }
  setMaterial(mat: Fxp1SoftBodyMaterial): this {
    this.material = mat;
    return this;
  }
  setSoftness(naturalFrequency: number, dampingRatio: number): this {
    this.softness = { naturalFrequency, dampingRatio };
    return this;
  }
  setParticleMass(mass: number): this {
    this.particleMass = mass;
    return this;
  }
  setParticleRadius(radius: number): this {
    this.particleRadius = radius;
    return this;
  }
  setLinearDamping(damping: number): this {
    this.linearDamping = damping;
    return this;
  }
  setGravityScale(scale: number): this {
    this.gravityScale = scale;
    return this;
  }
  setVolumePreservation(enabled: boolean): this {
    this.volumePreservation = enabled;
    return this;
  }
  setVolumeFactor(factor: number): this {
    this.volumeFactor = factor;
    return this;
  }
  setCellModel(model: string | number): this {
    this.cellModel = model;
    return this;
  }
  setSolver(solver: string | number): this {
    this.solver = solver;
    return this;
  }
  setSelfContacts(enabled: boolean): this {
    this.selfContacts = enabled;
    return this;
  }
  setTensionOnly(enabled = true): this {
    this.tensionOnly = Boolean(enabled);
    return this;
  }
  setShapeMatching(enabled: boolean): this {
    this.shapeMatching = enabled;
    return this;
  }
  setSurfaceCollider(enabledOrDesc: boolean | Fxp1ColliderDesc): this {
    if (enabledOrDesc instanceof Fxp1ColliderDesc) {
      this.surfaceCollider = true;
      this.friction = enabledOrDesc.friction;
      this.restitution = enabledOrDesc.restitution;
      this.collisionGroups = enabledOrDesc.collisionGroups;
      this.solverGroups = enabledOrDesc.solverGroups;
    } else {
      this.surfaceCollider = Boolean(enabledOrDesc);
    }
    return this;
  }
  setFriction(friction: number): this {
    this.friction = friction;
    return this;
  }
  setRestitution(restitution: number): this {
    this.restitution = restitution;
    return this;
  }
  setCollisionGroups(groups: number): this {
    this.collisionGroups = groups >>> 0;
    return this;
  }
  setSolverGroups(groups: number): this {
    this.solverGroups = groups >>> 0;
    return this;
  }
}

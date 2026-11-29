import * as THREE from '@forgeax/engine/three';

type Point = readonly [number, number];
type ProfileSegment = readonly [Point, Point, Point, Point];

interface KettleDesign {
  readonly baseDiameter: number;
  readonly bodyHeight: number;
  readonly shell: readonly ProfileSegment[];
  readonly spout: readonly Point[];
  readonly spoutRadii: Point;
  readonly handle: readonly Point[];
  readonly gripRadius: number;
  readonly lidRadius: number;
}

// Shell profiles use base-radius and body-height fractions. All other
// dimensions are authored in millimetres, with one conversion to scene units.
export const kettleDesigns = {
  stovetop: {
    baseDiameter: 176,
    bodyHeight: 142,
    shell: [
      [[1, 0], [1.085, 0.025], [1.15, 0.18], [1.13, 0.36]],
      [[1.13, 0.36], [1.11, 0.56], [1.05, 0.8], [0.8, 0.9]],
      [[0.8, 0.9], [0.7, 0.94], [0.65, 0.94], [0.64, 1]],
    ],
    spout: [[77, 56], [108, 67], [133, 95], [151, 132]],
    spoutRadii: [25, 13],
    handle: [[-70, 116], [-91, 153], [-64, 198], [0, 218], [64, 198], [91, 153], [70, 116]],
    gripRadius: 9,
    lidRadius: 57,
  },
  electric: {
    baseDiameter: 148,
    bodyHeight: 200,
    shell: [
      [[1, 0], [1.055, 0.025], [1.035, 0.09], [1.03, 0.2]],
      [[1.03, 0.2], [1.017, 0.48], [0.945, 0.71], [0.9, 0.9]],
      [[0.9, 0.9], [0.885, 0.96], [0.86, 0.99], [0.845, 1]],
    ],
    spout: [[52, 173], [69, 181], [85, 192], [105, 198]],
    spoutRadii: [22, 17],
    handle: [[-63, 174], [-101, 181], [-128, 157], [-127, 108], [-107, 61], [-68, 43]],
    gripRadius: 11,
    lidRadius: 64,
  },
  gooseneck: {
    baseDiameter: 126,
    bodyHeight: 115,
    shell: [
      [[1, 0], [1.07, 0.025], [1.11, 0.14], [1.09, 0.29]],
      [[1.09, 0.29], [1.06, 0.49], [0.93, 0.67], [0.77, 0.77]],
      [[0.77, 0.77], [0.675, 0.83], [0.63, 0.94], [0.63, 1]],
    ],
    spout: [[54, 23], [84, 27], [113, 53], [117, 101], [131, 137], [161, 149]],
    spoutRadii: [10, 5.5],
    handle: [[-46, 94], [-79, 103], [-106, 87], [-110, 57], [-94, 36], [-65, 39]],
    gripRadius: 8,
    lidRadius: 42,
  },
} satisfies Record<string, KettleDesign>;

export type KettleId = keyof typeof kettleDesigns;

const longitude = 128;
const mm = 0.001;

function steel(name: string, roughness: number, anisotropy = 0, rotation = 0) {
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xc0bcb4,
    metalness: 1,
    roughness,
    anisotropy,
    anisotropyRotation: rotation,
  });
  material.name = name;
  return material;
}

function sampleProfile(segments: readonly ProfileSegment[], radius: number, height: number) {
  return segments.flatMap((segment, index) => {
    const [a, b, c, d] = segment.map(([r, y]) => new THREE.Vector2(r * radius, y * height));
    if (!a || !b || !c || !d) throw new Error('Incomplete kettle profile');
    const points = new THREE.CubicBezierCurve(a, b, c, d).getPoints(20);
    return index === 0 ? points : points.slice(1);
  });
}

function lathe(profile: readonly THREE.Vector2[], withTangents = false) {
  const geometry = new THREE.LatheGeometry([...profile], longitude);
  if (withTangents) {
    const tangents = new Float32Array(geometry.getAttribute('position').count * 4);
    for (let column = 0; column <= longitude; column++) {
      const angle = (column / longitude) * Math.PI * 2;
      for (let row = 0; row < profile.length; row++) {
        tangents.set([Math.cos(angle), 0, -Math.sin(angle), 1], (column * profile.length + row) * 4);
      }
    }
    geometry.setAttribute('tangent', new THREE.BufferAttribute(tangents, 4));
  }
  return geometry;
}

function pipeRoute(points: readonly Point[]) {
  return new THREE.CatmullRomCurve3(points.map(([x, y]) => new THREE.Vector3(x, y, 0)));
}

function spoutGeometry(points: readonly Point[], [root, tip]: Point) {
  const path = pipeRoute(points);
  const lengthSegments = 56;
  const sides = 48;
  const frame = path.computeFrenetFrames(lengthSegments, false);
  const positions: number[] = [];
  const indices: number[] = [];
  const sample = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const lastInner = Math.max(1, Math.round((lengthSegments * 13) / path.getLength()));

  const appendRing = (slice: number, inner: boolean) => {
    const t = slice / lengthSegments;
    const center = path.getPointAt(t, sample);
    const normal = frame.normals[slice];
    const binormal = frame.binormals[slice];
    if (!normal || !binormal) throw new Error('Missing spout frame');
    const width = THREE.MathUtils.lerp(root, tip, Math.sqrt(t)) * (inner ? 0.77 : 1);
    const offset = positions.length / 3;
    for (let side = 0; side < sides; side++) {
      const angle = (side / sides) * Math.PI * 2;
      direction.copy(normal).multiplyScalar(Math.cos(angle) * width);
      direction.addScaledVector(binormal, Math.sin(angle) * width).add(center);
      positions.push(direction.x, direction.y, direction.z);
      if (offset === 0) continue;
      const a = offset - sides + side;
      const b = offset - sides + ((side + 1) % sides);
      const c = offset + side;
      const d = offset + ((side + 1) % sides);
      indices.push(a, b, c, b, d, c);
    }
  };
  for (let slice = 0; slice <= lengthSegments; slice++) appendRing(slice, false);
  for (let slice = lengthSegments; slice >= lengthSegments - lastInner; slice--) {
    appendRing(slice, true);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function underside(radius: number) {
  // Slight draw and concentric tooling shoulders on the metal bottom plate.
  const profile = [
    [2.8, 0.65], [radius * 0.18, 0.65], [radius * 0.44, 0.61],
    [radius * 0.70, 0.49], [radius * 0.76, 0.38], [radius * 0.79, 0.24],
    [radius * 0.82, 0.28], [radius * 0.85, 0.38], [radius * 0.88, 0.25],
    [radius * 0.92, 0.1], [radius * 0.96, 0.02], [radius, 0],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const geometry = lathe(profile);
  const points = geometry.getAttribute('position');
  const normals = geometry.getAttribute('normal');
  const tangent = new Float32Array(points.count * 4);
  const axis = new THREE.Vector3();
  const normal = new THREE.Vector3();
  for (let i = 0; i < points.count; i++) {
    const x = points.getX(i);
    const z = points.getZ(i);
    normal.fromBufferAttribute(normals, i);
    axis.set(x, 0, z);
    axis.addScaledVector(normal, -axis.dot(normal)).normalize();
    tangent.set([axis.x, axis.y, axis.z, 1], i * 4);
  }
  geometry.setAttribute('tangent', new THREE.BufferAttribute(tangent, 4));
  return geometry;
}

export function makeKettle(id: KettleId) {
  const design = kettleDesigns[id];
  const radius = design.baseDiameter / 2;
  const profile = sampleProfile(design.shell, radius, design.bodyHeight);
  const shell = lathe(profile, true);
  const model = new THREE.Group();
  model.name = id;
  model.userData.baseDiameterMm = design.baseDiameter;
  model.userData.bodyDiameterMm = Math.round(Math.max(...profile.map((point) => point.x)) * 2);

  const body = steel('body-steel', 0.24, 0.62);
  const base = steel('base-steel', 0.26, 0.64);
  const trim = steel('polished-steel', 0.15);
  const grip = new THREE.MeshStandardMaterial({ color: 0x3b352f, roughness: 0.74 });
  grip.name = 'moulded-grip';

  const add = (
    name: string,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    position: readonly [number, number, number] = [0, 0, 0],
  ) => {
    geometry.scale(mm, mm, mm);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.position.set(...position).multiplyScalar(mm);
    model.add(mesh);
    return mesh;
  };

  add('formed-shell', shell, body);
  add('bottom-plate', underside(radius), base);
  add('bottom-centre', new THREE.CylinderGeometry(2.8, 2.8, 0.8, 24), trim, [0, 0.4, 0]);
  const weld = new THREE.TorusGeometry(radius - 0.7, 0.65, 10, longitude);
  weld.rotateX(Math.PI / 2);
  add('rolled-foot', weld, trim, [0, 0.65, 0]);
  add('open-spout', spoutGeometry(design.spout, design.spoutRadii), trim);

  const handleCurve = pipeRoute(design.handle);
  add('handle', new THREE.TubeGeometry(handleCurve, 80, design.gripRadius, 20, false), grip);
  for (const point of [design.handle[0], design.handle.at(-1)]) {
    if (!point) continue;
    add('handle-mount', new THREE.SphereGeometry(design.gripRadius * 1.15, 24, 12)
      .scale(1, 0.8, 1.3), trim, [point[0], point[1], 0]);
  }

  const lid = design.lidRadius;
  const y = design.bodyHeight;
  const lidProfile = [[lid - 0.6, 0], [lid, 0.8], [lid, 2.2], [lid - 0.9, 3.2], [lid * 0.85, 5],
    [lid * 0.56, 7.6], [lid * 0.25, 9.5], [4, 10.2], [0.1, 10.2]];
  add('lid', lathe(lidProfile.map(([r = 0, h = 0]) => new THREE.Vector2(r, h))), trim, [0, y, 0]);
  add('lid-stem', new THREE.CylinderGeometry(5, 7, 8, 28), trim, [0, y + 12.8, 0]);
  const knob = new THREE.SphereGeometry(1, 32, 16).scale(id === 'electric' ? 15 : 11, 4.6, 10);
  add('lid-knob', knob, grip, [0, y + 18, 0]);
  model.userData.heightMm = Math.round(new THREE.Box3().setFromObject(model).max.y / mm);
  return model;
}

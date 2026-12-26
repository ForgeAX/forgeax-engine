import { HarborReference as cfg } from '../shared/game-config.ts';
import { Batches, plus, vec, type MeshBatch, type Vec } from './reference-mesh.ts';

import { tailor, type Role } from './crew-tailoring.ts';

type Profile = readonly (readonly number[])[];

const tau = Math.PI * 2;

function sample(rows: Profile, v: number, channel: number): number {
  const index = Math.max(0, Math.min(rows.length - 1, v * (rows.length - 1)));
  const i = Math.min(rows.length - 2, Math.floor(index));
  const t = index - i;
  const a = rows[Math.max(0, i - 1)]![channel]!;
  const b = rows[i]![channel]!;
  const c = rows[i + 1]![channel]!;
  const d = rows[Math.min(rows.length - 1, i + 2)]![channel]!;
  return 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t
    + (-a + 3 * b - 3 * c + d) * t * t * t);
}

function profileValueAt(rows: Profile, value: number, channel: number): number {
  const ascending = rows[0]![0]! < rows[rows.length - 1]![0]!;
  const i = rows.findIndex((row, index) => index > 0 &&
    (ascending ? value <= row[0]! : value >= row[0]!));
  const upper = i === -1 ? rows.length - 1 : i;
  const lower = upper - 1;
  const a = rows[lower]![0]!, b = rows[upper]![0]!;
  const t = Math.max(0, Math.min(1, (value - a) / (b - a)));
  return sample(rows, (lower + t) / (rows.length - 1), channel);
}

/** A relaxed, full-scale harbor guide with a fitted jacket, continuous anatomy and procedural facial landmarks. */
export function buildReferenceHumanMeshes() {
  return buildCrewMeshes('guide', 'mesh/human');
}

export function buildCrewMeshes(role: Role, prefix: string) {
  const c = cfg.human;
  const { face, mesh: tess, gear } = cfg.crew_detail;
  const style = cfg.crew_detail[role];
  const b = new Batches();
  const kit = tailor(b, role);
  const { mesh, cord } = kit;
  type Key = Parameters<typeof mesh>[0];
  const ball = (key: Key, p: Vec, r: Vec, segments = tess.segments, rings = tess.small) =>
    mesh(key).ellipsoid(p, r, segments, rings);
  const tube = (key: Key, a: Vec, z: Vec, radius: number, endRadius = radius) =>
    mesh(key).tube(a, z, radius, endRadius, tess.edge);
  const seam = (key: Key, points: Vec[], radius: number) => {
    for (let i = 0; i + 1 < points.length; i++) tube(key, points[i]!, points[i + 1]!, radius);
  };

  const torsoPoint = (profile: Profile, angle: number, y: number, folded = false): Vec => {
    const rx = profileValueAt(profile, y, 1);
    const rz = profileValueAt(profile, y, 2);
    const offset = profileValueAt(profile, y, 3);
    const wrinkle = folded ? c.fold_amplitude_m * Math.sin(y * c.fold_frequency + 3 * angle) : 0;
    return [(rx + wrinkle) * Math.cos(angle), y, offset + (rz + wrinkle) * Math.sin(angle)];
  };
  const body = (key: Key, profile: Profile, folded = true) => {
    const bottom = profile[0]![0]!, top = profile[profile.length - 1]![0]!;
    mesh(key).surface((u, v) => torsoPoint(profile, u * tau, bottom + (top - bottom) * v, folded),
      tess.limb, profile.length * tess.steps, true);
  };
  const torsoFront = (x: number, y: number): number => {
    const rx = profileValueAt(c.torso_profile, y, 1);
    const angle = -Math.acos(Math.max(-1, Math.min(1, x / rx)));
    return torsoPoint(c.torso_profile, angle, y, true)[2];
  };
  const garmentPoint = (x: number, y: number, depth = c.clothing.pocket_depth_m): Vec =>
    [x, y, torsoFront(x, y) - depth];

  const limb = (key: Key, profile: Profile, folded = false) => {
    mesh(key).surface((u, v) => {
      const angle = u * tau;
      const y = sample(profile, v, 1);
      const wrinkle = folded
        ? c.fold_amplitude_m * (Math.sin(y * c.fold_frequency + 3 * angle) + 0.35 * Math.sin(y * c.fold_frequency * 2.1 - angle))
        : 0;
      return [
        sample(profile, v, 0) + (sample(profile, v, 3) + wrinkle) * Math.cos(angle),
        y,
        sample(profile, v, 2) + (sample(profile, v, 4) + wrinkle) * Math.sin(angle),
      ];
    }, tess.limb, profile.length * tess.steps);
  };

  body('shirt', c.torso_profile);
  body('pants', c.hip_profile);
  for (const profile of c.legs) limb('pants', profile, true);
  for (const profile of c.sleeves) {
    limb('shirt', profile, true);
    const end = profile[profile.length - 1]!;
    const [x, y, z, rx, rz] = end;
    limb('guide_trim', [
      [x!, y! + c.clothing.cuff_height_m, z!, rx! * 1.02, rz! * 1.02],
      [x!, y! - c.clothing.cuff_height_m * 0.15, z!, rx!, rz!],
    ]);
  }
  body('skin', c.neck_profile, false);
  for (const part of c.skin_parts) ball('skin', vec(part[0]!), vec(part[1]!));

  // The head profile and relief functions define the actual surface sampled by the nose, eyelids and mouth.
  const headBottom = c.head_profile[0]![0]!;
  const headTop = c.head_profile[c.head_profile.length - 1]![0]!;
  const skullWidth = (y: number) => profileValueAt(c.head_profile, y, 1) *
    (1 + (style.jaw - 1) * Math.max(0, (c.eyes_y_m - y) / (c.eyes_y_m - headBottom)));
  const skull = (angle: number, y: number): Vec => {
    const rx = skullWidth(y);
    const rz = profileValueAt(c.head_profile, y, 2);
    const x = rx * Math.cos(angle);
    const front = Math.max(0, -Math.sin(angle)) ** 6;
    let relief = 0;
    for (const feature of c.face_reliefs) {
      const [fx, fy, width, height, depth] = feature;
      relief += (fx === 0 && fy! > c.mouth_center[1]! ? style.nose : 1) * depth! * Math.exp(-(((x - fx!) / width!) ** 2 + ((y - fy!) / height!) ** 2));
    }
    return [x, y, profileValueAt(c.head_profile, y, 3) + rz * Math.sin(angle) + relief * front];
  };
  const faceZ = (x: number, y: number): number => {
    const rx = skullWidth(y);
    return skull(-Math.acos(Math.max(-1, Math.min(1, x / rx))), y)[2];
  };
  const skin = mesh('skin');
  const faceBegin = skin.vertices.length;
  skin.surface((u, v) => skull(u * tau, headBottom + (headTop - headBottom) * v),
    c.face_segments, c.face_rings, true);

  const faceEnd = skin.vertices.length;

  for (const sign of [-1, 1] as const) {
    ball('lip', [sign * face.ear[0]!, face.ear[1]!, face.ear[2]!], vec(face.earSize), tess.small, tess.edge);
    const x = sign * c.eye_spacing_m;
    const y = c.eyes_y_m;
    const radius = vec(c.eye_size.map(r => r * style.eye));
    // Place the exposed sclera directly into the almond-shaped opening in the face.
    // The iris and pupil follow the same surface so they never float in front of the eye.
    const eyeArch = (dx: number) => Math.sqrt(Math.max(0, 1 - (dx / radius[0]) ** 2));
    const eyeFront = (dx: number, dy: number): number => {
      const arc = eyeArch(dx);
      const localHeight = radius[1] * arc;
      const archHeight = localHeight * (dy > 0 ? 1 : 0.72);
      const depth = archHeight > 0 ? Math.sqrt(Math.max(0, 1 - (dy / archHeight) ** 2)) * arc : 0;
      return faceZ(x + dx, y + dy) - radius[2] * depth - face.liner;
    };
    mesh('eye').surface((u, v) => {
      const dx = (u - 0.5) * 2 * radius[0];
      const h = radius[1] * eyeArch(dx);
      const dy = h * (v * 1.72 - 0.72);
      return [x + dx, y + dy, eyeFront(dx, dy)];
    }, tess.loops, tess.small, true);
    const eyeDisc = (key: Key, size: readonly number[], depth: number) => {
      mesh(key).surface((u, v) => {
        const angle = u * tau;
        const dx = size[0]! * style.eye * Math.cos(angle) * v;
        const dy = size[1]! * style.eye * Math.sin(angle) * v + face.glintY;
        return [x + dx, y + dy, eyeFront(dx, dy) - depth];
      }, tess.faceSteps, tess.edge);
    };
    eyeDisc('iris', c.iris_size, c.iris_size[2]!);
    eyeDisc('ink', c.pupil_size, c.iris_size[2]! + c.pupil_size[2]!);
    const [gx, gy, gr] = face.catchlight;
    ball('eye', [x + gx!, y + gy!, eyeFront(gx!, gy!) - c.iris_size[2]! - c.pupil_size[2]!],
      [gr!, gr!, gr!], tess.small, tess.edge);
    for (const lid of [-1, 1] as const) {
      const contour = (t: number): Vec => {
        const dx = (t * 2 - 1) * radius[0];
        const dy = lid * radius[1] * eyeArch(dx) * (lid > 0 ? 1 : 0.72);
        return [x + dx, y + dy, eyeFront(dx, dy) - face.liner];
      };
      cord(lid === 1 ? 'ink' : 'skin', contour, lid === 1 ? face.lash : c.eyelid_radius_m,
        face.seamSteps, true);
    }
    cord('hair', u => {
      const bx = x + sign * (u - .5) * c.brow_width_m;
      const by = y + c.brow_height_m + Math.sin(u * Math.PI) * c.brow_rise_m;
      return [bx, by, faceZ(bx, by) - c.brow_radius_m / 2];
    }, style.brows * c.brow_radius_m, face.seamSteps, true);
    const nx = sign * c.nostril_center[0]!, ny = c.nostril_center[1]!;
    ball('lip', [nx, ny, faceZ(nx, ny) - c.nostril_size[2]! * 0.32], vec(c.nostril_size), 16, 10);
  }

  const smileY = (u: number) => c.mouth_center[1]! + (2 * u - 1) ** 2 * style.smile;
  // Closed lips with an unobtrusive mouth seam and slight expression.
  for (const sign of [-1, 1] as const) {
    mesh('lip').surface((u, v) => {
      const x = (u - 0.5) * 2 * c.mouth_width_m;
      const shape = Math.sin(u * Math.PI);
      const y = smileY(u) + sign * c.lip_height_m * v * shape;
      return [x, y, faceZ(x, y) - c.lip_depth_m * shape * (0.5 + 0.5 * Math.sin(v * Math.PI))];
    }, 32, 8, sign === 1);
  }
  cord('ink', t => {
    const x = (2 * t - 1) * c.mouth_width_m, y = smileY(t);
    return [x, y, faceZ(x, y) - c.lip_depth_m * Math.sin(Math.PI * t) / 2 - face.liner];
  }, c.lip_seam_radius_m, tess.faceSteps, true);

  // A fitted scalp shell follows the skull and transitions to temples and nape.
  mesh('hair').surface((u, v) => {
    const angle = u * tau;
    const front = Math.max(0, -Math.sin(angle));
    const back = Math.max(0, Math.sin(angle));
    const line = c.hair_side_line_y_m + (c.hair_front_line_y_m - c.hair_side_line_y_m) * front ** 2
      + c.hair_part_m * Math.cos(angle + 0.7) * front
      + (c.hair_back_line_y_m - c.hair_side_line_y_m) * back ** 2;
    const y = headTop - (headTop - line) * v;
    const p = skull(angle, y);
    const waviness = c.hair_wave_m * Math.sin(angle * c.hair_strands + 5 * v) * Math.sin(v * Math.PI);
    const thickness = (role === 'guide' ? c.hair_thickness_m + waviness : gear.button) * Math.min(1, (1 - v) * 8);
    return [p[0] + Math.cos(angle) * thickness * Math.sin(v * Math.PI / 2), p[1] + thickness,
      p[2] + Math.sin(angle) * thickness * Math.sin(v * Math.PI / 2)];
  }, c.segments * 2, tess.loops);

  if (role === 'guide') kit.hairdo(faceZ);
  else {
    kit.headwear();
    kit.facialHair(faceZ, skull);
  }

  // Fingers are bent naturally along each palm rather than projecting straight outward.
  for (const [index, handCenter] of c.hand_centers.entries()) {
    kit.poseArm(index, () => {
      limb('skin', c.arms[index]!);
      const sign = index === 0 ? -1 : 1;
      const hand = vec(handCenter);
      ball('skin', hand, vec(c.hand_palm_size), tess.faceSteps, tess.small);
      for (let i = 0; i < c.finger_length_m.length; i++) {
        const z = hand[2] + (i - 1.5) * c.finger_gap_m;
        const base: Vec = [hand[0], hand[1] - c.hand_palm_size[1]! * 0.65, z];
        const length = c.finger_length_m[i]!;
        const joint = plus(base, [-sign * c.finger_bend_m * 0.35, -length * 0.52, 0]);
        const tip = plus(base, [-sign * c.finger_bend_m, -length, 0]);
        tube('skin', base, joint, c.finger_radius_m, c.finger_radius_m * 0.85);
        ball('skin', joint, [c.finger_radius_m * 0.88, c.finger_radius_m, c.finger_radius_m * 0.88], tess.small, tess.edge);
        tube('skin', joint, tip, c.finger_radius_m * 0.85, c.finger_radius_m * 0.64);
        ball('skin', tip, [c.finger_radius_m * 0.65, c.finger_radius_m * 0.75, c.finger_radius_m * 0.63], tess.small, tess.edge);
        ball('nail', plus(tip, [sign * c.finger_radius_m * 0.48, c.finger_radius_m * 0.1, 0]),
          [c.finger_radius_m * 0.22, c.finger_radius_m * 0.75, c.finger_radius_m * 0.57], tess.edge, tess.stitches);
      }
      if (index === 1 && role !== 'guide') {
        kit.clipboard();
        return;
      }
      const thumb = plus(hand, [-sign * c.hand_palm_size[0]! * 0.85, c.hand_palm_size[1]! * 0.05, -c.hand_palm_size[2]! * 0.7]);
      const thumbTip = plus(thumb, [-sign * c.finger_bend_m * 0.7, -c.thumb_length_m, -c.finger_gap_m * 0.4]);
      tube('skin', thumb, thumbTip, c.finger_radius_m * 1.2, c.finger_radius_m * 0.75);
      ball('skin', thumbTip, [c.finger_radius_m * 0.75, c.finger_radius_m * 0.8, c.finger_radius_m * 0.75], tess.small, tess.edge);
      if (index === 0) {
        const wrist = c.arms[0]!.at(-2)!;
        const [wx, wy, wz, wr] = wrist;
        const bandR = wr! + gear.button;
        tube('guide_trim', [wx!, wy!, wz!], [wx!, wy! + gear.band * 2, wz!], bandR, bandR + gear.stitch);
        const dial: Vec = [wx! - bandR, wy! + gear.band, wz!];
        tube('metal', dial, plus(dial, [-gear.button, 0, 0]), gear.watch);
        tube('ink', dial, plus(dial, [-gear.button - gear.stitch, 0, 0]), gear.watch - gear.stitch * 2);
      }
    });
  }

  appendBoots(mesh);
  shadeFace(skin, faceBegin, faceEnd);

  for (const sleeve of c.sleeves) {
    const [x, y, z, rx, rz] = sleeve[sleeve.length - 1]!;
    for (const [i, key] of (['white','guide_patch'] as const).entries()) {
      const bottom = y! + c.clothing.cuff_height_m + gear.band * i;
      limb(key, [[x!,bottom + gear.band,z!,rx! + gear.button,rz! + gear.button],
        [x!,bottom,z!,rx! + gear.button,rz! + gear.button]]);
    }
  }

  const clothes = c.clothing;
  mesh(role === 'guide' ? 'guide_trim' : 'shirt').surface((u, v) => {
    const a = -Math.PI / 2 + u * tau;
    const radius = clothes.collar_radius_m[0]! * (1 - v) + clothes.collar_radius_m[1]! * v;
    return [Math.cos(a) * radius, clothes.collar_y[0]! + (clothes.collar_y[1]! - clothes.collar_y[0]!) * v, Math.sin(a) * radius * 0.86];
  }, c.segments, 7, true);
  if (role !== 'guide') {
    if (role === 'outfitter') kit.vest(garmentPoint, (a, y) => torsoPoint(c.torso_profile, a, y, true));
    else kit.apron(garmentPoint);
    return kit.finish(prefix);
  }
  kit.neckerchief(garmentPoint);
  kit.chartBag(garmentPoint);

  // Curved zipper tape, standing collar, narrow visible undershirt and sewn pockets follow the garment surface.
  mesh('guide_trim').surface((u, v) => {
    const y = clothes.zip_y[0]! + (clothes.zip_y[1]! - clothes.zip_y[0]!) * v;
    return garmentPoint((u - 0.5) * clothes.zip_width_m, y, c.shirt_seam_m);
  }, 4, 30, true);
  const zipperY = clothes.zip_y[1]! - clothes.zip_pull_size[1]!;
  mesh('metal').box(garmentPoint(0, zipperY, clothes.pocket_depth_m * 2), vec(clothes.zip_pull_size));
  mesh('white').surface((u, v) => {
    const y = clothes.undershirt_y[0]! + (clothes.undershirt_y[1]! - clothes.undershirt_y[0]!) * v;
    const x = (u - 0.5) * clothes.undershirt_width_m * v;
    return garmentPoint(x, y, c.shirt_seam_m * 1.1);
  }, 8, 8, true);

  for (const pocket of clothes.pockets) {
    const [x, y, width, height] = pocket;
    mesh('shirt').surface((u, v) => {
      const bulge = Math.sin(u * Math.PI) * Math.sin(v * Math.PI);
      return garmentPoint(x! + (u - 0.5) * width!, y! + (v - 0.5) * height!, clothes.pocket_depth_m * (1 + bulge));
    }, 12, 12, true);
    const left = x! - width! / 2, right = x! + width! / 2, top = y! + height! / 2, bottom = y! - height! / 2;
    for (const x of [left, right]) {
      cord('guide_trim', t => garmentPoint(x, bottom + t * height!), clothes.pocket_seam_radius_m, tess.small);
    }
    cord('guide_trim', t => garmentPoint(left + t * width!, bottom), clothes.pocket_seam_radius_m, tess.small);
    seam('guide_trim', Array.from({ length: 8 }, (_, i) => garmentPoint(left + width! * i / 7, top)), clothes.pocket_seam_radius_m * 1.4);
  }
  const [px, py, pw, ph] = clothes.patch;
  mesh('guide_patch').surface((u, v) => garmentPoint(px! + (u - 0.5) * pw!, py! + (v - 0.5) * ph!, clothes.pocket_depth_m * 2.4),
    6, 4, true);

  return kit.finish(prefix);
}

function appendBoots(mesh: ReturnType<typeof tailor>['mesh']) {
  const c = cfg.human;
  const { mesh: tess, gear } = cfg.crew_detail;
  // Shoes use a continuous heel, instep and toe profile with a separate planted outsole.
  for (const boot of c.boot_positions) {
    const [cx, , cz] = boot;
    const shoeHeight = (z: number) => profileValueAt(c.shoe_profile, z, 2);
    for (const key of ['guide_sole', 'shoe'] as const) {
      const sole = key === 'guide_sole';
      mesh(key).surface((u, v) => {
        const angle = u * tau;
        const width = Math.max(0.001, sample(c.shoe_profile, v, 1));
        const shape = (Math.sin(angle) + 1) / 2;
        const round = (a: number) => Math.sign(a) * Math.abs(a) ** gear.shoeCurve;
        return [
          cx! + width * round(Math.cos(angle)) * (sole ? 1.035 : 1),
          sole ? (1 + round(Math.sin(angle))) / 2 * c.shoe_sole_height_m : c.shoe_sole_height_m * 0.8 + shape ** 2 * sample(c.shoe_profile, v, 2),
          cz! + sample(c.shoe_profile, v, 0),
        ];
      }, c.segments, c.shoe_profile.length * tess.steps, true);
    }
    for (let i = 0; i < c.clothing.lace_count; i++) {
      const z = c.shoe_profile[3]![0]! - i * c.clothing.lace_width_m / 3;
      const y = c.shoe_sole_height_m * 0.8 + shoeHeight(z);
      mesh('wood_light').tube([cx! - c.clothing.lace_width_m / 2, y, cz! + z], [cx! + c.clothing.lace_width_m / 2, y, cz! + z - c.clothing.lace_radius_m],
        c.clothing.lace_radius_m, c.clothing.lace_radius_m, tess.edge);
    }
  }
}

function shadeFace(skin: MeshBatch, faceBegin: number, faceEnd: number) {
  const { face } = cfg.crew_detail;
  const spot = (x: number, y: number, [cx,cy,w,h]: number[]) =>
    Math.exp(-(((Math.abs(x) - cx!) / w!) ** 2 + ((y - cy!) / h!) ** 2));
  // Bake soft colour variation only onto the face, keeping arms and hands neutral.
  for (let i = 0; i < skin.vertices.length; i += 8) {
    if (i < faceBegin || i >= faceEnd || skin.vertices[i+2]! > 0) {
      skin.colors.push(1, 1, 1);
      continue;
    }
    const x = skin.vertices[i]!, y = skin.vertices[i+1]!;
    const cheek = spot(x, y, face.cheek), socket = spot(x, y, face.socket);
    for (let j = 0; j < 3; j++) {
      skin.colors.push(1 - cheek * (1 - face.cheekTint[j]!) - socket * (1 - face.socketTint[j]!));
    }
  }
}

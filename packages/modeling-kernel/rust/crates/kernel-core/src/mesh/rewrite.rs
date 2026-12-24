//! Shared half-edge face rewriting & ear-clipping polygon triangulation utilities.

use std::collections::{HashMap, HashSet};

use crate::error::KernelError;

pub use super::triangulate::triangulate_loop;
use super::{CornerChannelKind, EditMesh, CHANNEL_COUNT, EDGE_SEAM, EDGE_SHARP, NONE};

pub const CREASE_STEPS: f64 = 4.0;
pub const CREASE_INFINITE: f64 = 10.0;
const CODE_SHIFT: u8 = 2;
const CODE_MASK: u8 = 0b1111_1100;
const CREASE_BITS: u8 = EDGE_SHARP | CODE_MASK;
const MAX_CODE: u8 = 39; // 10 * 4 - 1

#[inline]
pub fn flag_sharpness(flags: u8, fallback_infinite: bool) -> f64 {
    flag_sharpness_with_fallback(
        flags,
        if fallback_infinite {
            f64::INFINITY
        } else {
            CREASE_INFINITE
        },
    )
}

#[inline]
pub fn flag_sharpness_with_fallback(flags: u8, fallback: f64) -> f64 {
    if (flags & EDGE_SHARP) == 0 {
        return 0.0;
    }
    let code = (flags & CODE_MASK) >> CODE_SHIFT;
    if code != 0 {
        (code as f64) / CREASE_STEPS
    } else if fallback >= CREASE_INFINITE {
        f64::INFINITY
    } else {
        fallback
    }
}

#[inline]
pub fn with_crease(flags: u8, sharpness: f64) -> u8 {
    let plain = flags & !CREASE_BITS;
    if !(sharpness > 0.0) {
        return plain;
    }
    if sharpness >= CREASE_INFINITE {
        return plain | EDGE_SHARP;
    }
    let code = ((sharpness * CREASE_STEPS).round() as i32).clamp(1, MAX_CODE as i32) as u8;
    plain | EDGE_SHARP | (code << CODE_SHIFT)
}

#[inline]
pub fn merge_flags(a: u8, b: u8) -> u8 {
    let sa = flag_sharpness(a, true);
    let sb = flag_sharpness(b, true);
    with_crease((a | b) & !CREASE_BITS, sa.max(sb))
}

#[inline]
pub fn set_edge_intent_flag(flags: u8, bit: u8, on: bool) -> u8 {
    if on {
        merge_flags(flags, bit)
    } else if (bit & EDGE_SHARP) != 0 {
        flags & !bit & !CODE_MASK
    } else {
        flags & !bit
    }
}

/// Source of a vertex corner on a rewritten face.
#[derive(Debug, Clone)]
pub struct CornerSource {
    pub v: i32,
    pub corner: Option<i32>,
    pub interp: Option<(i32, i32, f64)>,
    pub weights: Option<Vec<(i32, f64)>>,
}

impl CornerSource {
    pub fn from_corner(v: i32, corner: i32) -> Self {
        Self {
            v,
            corner: Some(corner),
            interp: None,
            weights: None,
        }
    }

    pub fn from_interp(v: i32, from: i32, to: i32, t: f64) -> Self {
        Self {
            v,
            corner: None,
            interp: Some((from, to, t)),
            weights: None,
        }
    }

    pub fn from_weights(v: i32, weights: impl Into<Vec<(i32, f64)>>) -> Self {
        Self {
            v,
            corner: None,
            interp: None,
            weights: Some(weights.into()),
        }
    }

    pub fn bare(v: i32) -> Self {
        Self {
            v,
            corner: None,
            interp: None,
            weights: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct FaceRewrite {
    pub face: i32,
    pub loops: Vec<Vec<CornerSource>>,
}

struct SnapshotFace {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

/// Replace `rewrites` faces atomically while preserving attributes, tags, edge flags, and corner channels.
pub fn rewrite_faces(
    mesh: &mut EditMesh,
    rewrites: &[FaceRewrite],
) -> Result<Vec<Vec<i32>>, KernelError> {
    rewrite_faces_with_origin(mesh, rewrites, &HashMap::new())
}

/// Replace `rewrites` faces atomically while also mapping duplicated vertices in `origin`
/// back to their source vertex when restoring edge intent flags (sharp, seam, crease).
pub fn rewrite_faces_with_origin(
    mesh: &mut EditMesh,
    rewrites: &[FaceRewrite],
    origin: &HashMap<i32, i32>,
) -> Result<Vec<Vec<i32>>, KernelError> {
    rewrite_faces_full(mesh, rewrites, &HashMap::new(), origin)
}

/// Replace `rewrites` faces atomically while also inheriting edge flags from split-edge `parent`
/// (`inserted_vertex -> (orig_a, orig_b)`).
pub fn rewrite_faces_with_parent(
    mesh: &mut EditMesh,
    rewrites: &[FaceRewrite],
    parent: &HashMap<i32, (i32, i32)>,
) -> Result<Vec<Vec<i32>>, KernelError> {
    rewrite_faces_full(mesh, rewrites, parent, &HashMap::new())
}

fn edge_pair_key(a: i32, b: i32) -> (i32, i32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

fn rewrite_faces_full(
    mesh: &mut EditMesh,
    rewrites: &[FaceRewrite],
    parent: &HashMap<i32, (i32, i32)>,
    origin: &HashMap<i32, i32>,
) -> Result<Vec<Vec<i32>>, KernelError> {
    if rewrites.is_empty() {
        return Ok(Vec::new());
    }
    let words = mesh.tag_words;
    let mut old_faces: Vec<SnapshotFace> = Vec::with_capacity(rewrites.len());
    let mut edge_flags: HashMap<(i32, i32), u8> = HashMap::new();
    let mut corner_values: Vec<[Option<Vec<f32>>; CHANNEL_COUNT]> = Vec::new();
    let mut corner_map: HashMap<i32, usize> = HashMap::new();

    let mut snap_half = |h: i32| {
        if corner_map.contains_key(&h) {
            return;
        }
        let slot = corner_values.len();
        let mut arr: [Option<Vec<f32>>; CHANNEL_COUNT] = Default::default();
        for ch_idx in 0..CHANNEL_COUNT {
            if let Some(ch) = &mesh.channels[ch_idx] {
                if ch.set.get(h as usize).copied().unwrap_or(0) != 0 {
                    let dim = ch.dim;
                    let off = (h as usize) * dim;
                    arr[ch_idx] = Some(ch.values[off..off + dim].to_vec());
                }
            }
        }
        corner_values.push(arr);
        corner_map.insert(h, slot);
    };

    for rw in rewrites {
        let f = rw.face;
        let fu = f as usize;
        old_faces.push(SnapshotFace {
            material: mesh.f_material[fu],
            label: mesh.f_label[fu],
            role: mesh.f_role[fu],
            flags: mesh.f_flags[fu],
            tags: mesh.f_tags[fu * words..(fu + 1) * words].to_vec(),
        });
        for h in mesh.face_halves(f) {
            let e = h >> 1;
            let fl = mesh.e_flags[e as usize];
            if fl != 0 {
                let [a, b] = mesh.edge_vertices(e);
                let key = if a < b { (a, b) } else { (b, a) };
                edge_flags
                    .entry(key)
                    .and_modify(|prev| *prev = merge_flags(*prev, fl))
                    .or_insert(fl);
            }
            snap_half(h);
        }
        for lp in &rw.loops {
            for cs in lp {
                if let Some(c) = cs.corner {
                    if c != NONE {
                        snap_half(c);
                    }
                }
                if let Some((a, b, _)) = cs.interp {
                    if a != NONE {
                        snap_half(a);
                    }
                    if b != NONE {
                        snap_half(b);
                    }
                }
            }
        }
    }

    for rw in rewrites {
        mesh.remove_face(rw.face);
    }

    let mut result = Vec::with_capacity(rewrites.len());
    for (idx, rw) in rewrites.iter().enumerate() {
        let snap = &old_faces[idx];
        let mut created = Vec::with_capacity(rw.loops.len());
        for lp in &rw.loops {
            if lp.len() < 3 {
                continue;
            }
            let verts: Vec<i32> = lp.iter().map(|c| c.v).collect();
            let nf = mesh.add_face(&verts, snap.material)?;
            let nfu = nf as usize;
            mesh.f_label[nfu] = snap.label;
            mesh.f_role[nfu] = snap.role;
            mesh.f_flags[nfu] = snap.flags;
            for w in 0..words {
                mesh.f_tags[nfu * words + w] = snap.tags[w];
            }
            let new_halves = mesh.face_halves(nf);
            for (ci, &nh) in new_halves.iter().enumerate() {
                let cs = &lp[ci];
                if let Some(old_h) = cs.corner {
                    if let Some(&slot) = corner_map.get(&old_h) {
                        for (ch_idx, maybe_val) in corner_values[slot].iter().enumerate() {
                            if let Some(vals) = maybe_val {
                                if let Some(kind) = CornerChannelKind::ALL.get(ch_idx).copied() {
                                    mesh.set_corner(kind, nh, vals);
                                }
                            }
                        }
                    }
                } else if let Some((h0, h1, t)) = cs.interp {
                    if let (Some(&s0), Some(&s1)) = (corner_map.get(&h0), corner_map.get(&h1)) {
                        for ch_idx in 0..CHANNEL_COUNT {
                            if let (Some(a), Some(b)) =
                                (&corner_values[s0][ch_idx], &corner_values[s1][ch_idx])
                            {
                                if ch_idx == CornerChannelKind::Domain as usize {
                                    if (a[0] - b[0]).abs() > 0.5 {
                                        continue;
                                    }
                                    let blended = [
                                        a[0].round(),
                                        (a[1] as f64 + (b[1] as f64 - a[1] as f64) * t) as f32,
                                        (a[2] as f64 + (b[2] as f64 - a[2] as f64) * t) as f32,
                                    ];
                                    mesh.set_corner(CornerChannelKind::Domain, nh, &blended);
                                    continue;
                                }
                                let blended: Vec<f32> = a
                                    .iter()
                                    .zip(b.iter())
                                    .map(|(&va, &vb)| {
                                        (va as f64 + (vb as f64 - va as f64) * t) as f32
                                    })
                                    .collect();
                                if let Some(kind) = CornerChannelKind::ALL.get(ch_idx).copied() {
                                    mesh.set_corner(kind, nh, &blended);
                                }
                            }
                        }
                    }
                } else if let Some(ws) = &cs.weights {
                    let mut slots: Vec<(usize, f64)> = Vec::with_capacity(ws.len());
                    let mut all_found = !ws.is_empty();
                    for &(ch, wt) in ws {
                        if let Some(&s) = corner_map.get(&ch) {
                            slots.push((s, wt));
                        } else {
                            all_found = false;
                            break;
                        }
                    }
                    if all_found {
                        for ch_idx in 0..CHANNEL_COUNT {
                            let dim = match &corner_values[slots[0].0][ch_idx] {
                                Some(v) => v.len(),
                                None => continue,
                            };
                            if !slots
                                .iter()
                                .all(|&(s, _)| corner_values[s][ch_idx].is_some())
                            {
                                continue;
                            }
                            if ch_idx == CornerChannelKind::Domain as usize {
                                let p0 =
                                    corner_values[slots[0].0][ch_idx].as_ref().unwrap()[0].round();
                                if !slots.iter().all(|&(s, _)| {
                                    (corner_values[s][ch_idx].as_ref().unwrap()[0] - p0).abs()
                                        <= 0.5
                                }) {
                                    continue;
                                }
                                let mut u = 0.0f64;
                                let mut v = 0.0f64;
                                for &(s, wt) in &slots {
                                    let vals = corner_values[s][ch_idx].as_ref().unwrap();
                                    u += (vals[1] as f64) * wt;
                                    v += (vals[2] as f64) * wt;
                                }
                                mesh.set_corner(
                                    CornerChannelKind::Domain,
                                    nh,
                                    &[p0, u as f32, v as f32],
                                );
                                continue;
                            }
                            let mut blended = vec![0.0f64; dim];
                            for &(s, wt) in &slots {
                                let vals = corner_values[s][ch_idx].as_ref().unwrap();
                                for k in 0..dim {
                                    blended[k] += (vals[k] as f64) * wt;
                                }
                            }
                            let out_f32: Vec<f32> = blended.into_iter().map(|v| v as f32).collect();
                            if let Some(kind) = CornerChannelKind::ALL.get(ch_idx).copied() {
                                mesh.set_corner(kind, nh, &out_f32);
                            }
                        }
                    }
                }
                let e = nh >> 1;
                let [va, vb] = mesh.edge_vertices(e);
                let key = edge_pair_key(va, vb);
                let fl = edge_flags.get(&key).copied().or_else(|| {
                    if !parent.is_empty() {
                        if let Some(&(pa, pb)) = parent.get(&va) {
                            if vb == pa || vb == pb || parent.get(&vb) == Some(&(pa, pb)) {
                                if let Some(&f) = edge_flags.get(&edge_pair_key(pa, pb)) {
                                    return Some(f);
                                }
                            }
                        }
                        if let Some(&(pa, pb)) = parent.get(&vb) {
                            if va == pa || va == pb {
                                if let Some(&f) = edge_flags.get(&edge_pair_key(pa, pb)) {
                                    return Some(f);
                                }
                            }
                        }
                    }
                    if origin.is_empty() {
                        return None;
                    }
                    let oa = origin.get(&va).copied().unwrap_or(va);
                    let ob = origin.get(&vb).copied().unwrap_or(vb);
                    edge_flags.get(&edge_pair_key(oa, ob)).copied()
                });
                if let Some(fl) = fl {
                    mesh.e_flags[e as usize] = merge_flags(mesh.e_flags[e as usize], fl);
                }
            }
            created.push(nf);
        }
        result.push(created);
    }

    let _ = HashSet::<i32>::new();
    let _ = (EDGE_SHARP, EDGE_SEAM);
    Ok(result)
}

/// Remove touched vertices that no longer belong to a live edge.
pub fn remove_isolated_vertices(mesh: &mut EditMesh, mut candidates: HashSet<i32>) {
    if candidates.is_empty() {
        return;
    }
    for e in mesh.edges() {
        for v in mesh.edge_vertices(e) {
            candidates.remove(&v);
        }
    }
    let mut ordered: Vec<_> = candidates.into_iter().collect();
    ordered.sort_unstable();
    for v in ordered {
        mesh.remove_vertex(v);
    }
}

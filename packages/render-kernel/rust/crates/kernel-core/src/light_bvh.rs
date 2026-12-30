//! GPU light table and its point-query tree.
//!
//! `LightGpuTable` is the one packer for `@group(2) @binding(1)` light rows and the
//! `@group(2) @binding(14)` tree that shading walks instead of looping over every light.
//!
//! Tree nodes are stored in depth-first order. A fragment at world position `p` starts at node 0:
//! an inner node containing `p` continues at the next node, every other node continues at `skip`,
//! and `LIGHT_TREE_END` stops the walk. `skip` is always greater than the node's own index.
//! Lights without a finite range (directional, rect, unbounded punctual) are leading leaves with
//! unbounded boxes, in light-table order, so they are visited first by every fragment.

use crate::scene::{LightRecord, LIGHT_KIND_POINT, LIGHT_KIND_SPOT};

/// Bytes per light row: six `vec4` words.
pub const LIGHT_GPU_BYTES: usize = 96;
/// Bytes per tree node: `min.xyz, skip: u32, max.xyz, light: u32`.
pub const LIGHT_TREE_NODE_BYTES: usize = 32;
/// Terminates a walk as `skip`, and marks an inner node as `light`.
pub const LIGHT_TREE_END: u32 = 0xFFFF_FFFF;
/// Ranges at or above this bound are treated as unbounded, matching the shading range window.
pub const LIGHT_RANGE_UNBOUNDED: f32 = 1.0e8;

const UNBOUNDED: f32 = 3.0e38;

#[derive(Clone, Copy)]
struct Leaf {
    key: u32,
    light: u32,
    min: [f32; 3],
    max: [f32; 3],
}

/// Retained light rows, tree nodes and build scratch. Rebuilt when the light table changes.
#[derive(Default)]
pub struct LightGpuTable {
    rows: Vec<u8>,
    nodes: Vec<u8>,
    leaves: Vec<Leaf>,
}

/// Packs a non-negative `f32` into IEEE-754 binary16 bits (round-to-nearest-even)
/// for compact storage of indirect lighting scale factors in the GPU light table.
#[inline]
pub fn f32_to_f16_bits(val: f32) -> u16 {
    if !val.is_finite() || val <= 0.0 {
        return 0;
    }
    let clamped = val.min(65504.0);
    let bits = clamped.to_bits();
    let exp = ((bits >> 23) & 0xFF) as i32 - 127 + 15;
    let mant = bits & 0x007F_FFFF;
    if exp <= 0 {
        if exp < -10 {
            return 0;
        }
        let m = mant | 0x0080_0000;
        let shift = (14 - exp) as u32;
        let half_lsb = 1u32 << (shift - 1);
        let rounded = m + half_lsb + ((m >> shift) & 1);
        return (rounded >> shift) as u16;
    }
    if exp >= 31 {
        return 0x7BFF;
    }
    let rounded = mant + 0x0000_0FFF + ((mant >> 13) & 1);
    if (rounded & 0x0080_0000) != 0 {
        let next_exp = (exp + 1).min(30) as u16;
        return next_exp << 10;
    }
    ((exp as u16) << 10) | ((rounded >> 13) as u16)
}

#[inline]
fn translate_light_position(l: &LightRecord, pre_view_translation: [f64; 3]) -> [f32; 3] {
    if pre_view_translation == [0.0, 0.0, 0.0] {
        return l.position;
    }
    let p = l.position;
    if !(p[0].is_finite() && p[1].is_finite() && p[2].is_finite()) {
        return p;
    }
    [
        (p[0] as f64 + pre_view_translation[0]) as f32,
        (p[1] as f64 + pre_view_translation[1]) as f32,
        (p[2] as f64 + pre_view_translation[2]) as f32,
    ]
}

#[cfg(test)]
#[inline]
fn local_bounds(l: &LightRecord) -> Option<([f32; 3], [f32; 3])> {
    local_bounds_at(l, l.position)
}

/// Computes the exact tight AABB of a spotlight spherical sector (apex `apex`,
/// axis `dir_raw`, range `radius`, outer half-angle `theta = acos(cos_outer)`):
/// - The apex and axial cap tip `apex + radius * d`.
/// - The circular base rim centered at `apex + (radius * cos_outer) * d` with
///   disc radius `radius * sin_outer`; along axis `k`, orthogonal unit vectors
///   reach maximum magnitude `sqrt(1 - d[k]^2)`.
/// - Any cardinal axis ray `+-e_k` enclosed by the spherical cap (`|d[k]| > cos_outer`),
///   which reaches `apex[k] + copysign(radius, d[k])`.
#[inline]
fn spot_light_cone_aabb(
    apex: [f32; 3],
    dir_raw: [f32; 3],
    radius: f32,
    cos_outer: f32,
) -> ([f32; 3], [f32; 3]) {
    let len_sq = dir_raw[0] * dir_raw[0] + dir_raw[1] * dir_raw[1] + dir_raw[2] * dir_raw[2];
    if !(len_sq > 1e-10) || !(cos_outer > 0.0 && cos_outer <= 1.0) {
        return (
            [apex[0] - radius, apex[1] - radius, apex[2] - radius],
            [apex[0] + radius, apex[1] + radius, apex[2] + radius],
        );
    }
    let inv_len = len_sq.sqrt().recip();
    let d = [dir_raw[0] * inv_len, dir_raw[1] * inv_len, dir_raw[2] * inv_len];
    let sin_outer = (1.0 - cos_outer * cos_outer).max(0.0).sqrt();
    let mut lo = [0.0_f32; 3];
    let mut hi = [0.0_f32; 3];
    for k in 0..3 {
        let tip_k = apex[k] + d[k] * radius;
        let ortho_extent = (1.0 - d[k] * d[k]).clamp(0.0, 1.0).sqrt() * sin_outer;
        let rim_center = apex[k] + radius * d[k] * cos_outer;
        let rim_half = radius * ortho_extent;
        let mut min_k = apex[k].min(tip_k).min(rim_center - rim_half);
        let mut max_k = apex[k].max(tip_k).max(rim_center + rim_half);
        if d[k].abs() > cos_outer {
            let cap_k = apex[k] + radius.copysign(d[k]);
            min_k = min_k.min(cap_k);
            max_k = max_k.max(cap_k);
        }
        lo[k] = min_k;
        hi[k] = max_k;
    }
    (lo, hi)
}

#[inline]
fn local_bounds_at(l: &LightRecord, p: [f32; 3]) -> Option<([f32; 3], [f32; 3])> {
    if l.kind != LIGHT_KIND_POINT && l.kind != LIGHT_KIND_SPOT {
        return None;
    }
    let r = l.range;
    if !(r > 0.0 && r < LIGHT_RANGE_UNBOUNDED) {
        return None;
    }
    if !(p[0].is_finite() && p[1].is_finite() && p[2].is_finite()) {
        return None;
    }
    if l.kind == LIGHT_KIND_SPOT {
        return Some(spot_light_cone_aabb(p, l.direction, r, l.outer_cone_cos));
    }
    Some(([p[0] - r, p[1] - r, p[2] - r], [p[0] + r, p[1] + r, p[2] + r]))
}

#[inline]
fn spread_bits_10(v: u32) -> u32 {
    let mut x = v & 0x3ff;
    x = (x | (x << 16)) & 0x0300_00ff;
    x = (x | (x << 8)) & 0x0300_f00f;
    x = (x | (x << 4)) & 0x030c_30c3;
    x = (x | (x << 2)) & 0x0924_9249;
    x
}

#[inline]
fn push_node(out: &mut Vec<u8>, min: [f32; 3], skip: u32, max: [f32; 3], light: u32) {
    for v in min {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&skip.to_le_bytes());
    for v in max {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&light.to_le_bytes());
}

#[inline]
fn patch_u32(out: &mut [u8], byte: usize, v: u32) {
    out[byte..byte + 4].copy_from_slice(&v.to_le_bytes());
}

/// Emits the subtree over `leaves` and returns its bounds. Nodes are appended depth-first.
fn emit_subtree(out: &mut Vec<u8>, leaves: &[Leaf]) -> ([f32; 3], [f32; 3]) {
    if leaves.len() == 1 {
        let leaf = leaves[0];
        let index = (out.len() / LIGHT_TREE_NODE_BYTES) as u32;
        push_node(out, leaf.min, index + 1, leaf.max, leaf.light);
        return (leaf.min, leaf.max);
    }
    let at = out.len();
    push_node(out, [0.0; 3], 0, [0.0; 3], LIGHT_TREE_END);
    let mid = leaves.len() / 2;
    let (amin, amax) = emit_subtree(out, &leaves[..mid]);
    let (bmin, bmax) = emit_subtree(out, &leaves[mid..]);
    let min = [amin[0].min(bmin[0]), amin[1].min(bmin[1]), amin[2].min(bmin[2])];
    let max = [amax[0].max(bmax[0]), amax[1].max(bmax[1]), amax[2].max(bmax[2])];
    let skip = (out.len() / LIGHT_TREE_NODE_BYTES) as u32;
    for axis in 0..3 {
        out[at + axis * 4..at + axis * 4 + 4].copy_from_slice(&min[axis].to_le_bytes());
        out[at + 16 + axis * 4..at + 20 + axis * 4].copy_from_slice(&max[axis].to_le_bytes());
    }
    patch_u32(out, at + 12, skip);
    (min, max)
}

impl LightGpuTable {
    pub fn new() -> Self {
        Self::default()
    }

    /// Light rows, `LIGHT_GPU_BYTES` each, in light-table order.
    pub fn rows(&self) -> &[u8] {
        &self.rows
    }

    /// Tree nodes, `LIGHT_TREE_NODE_BYTES` each. Never empty after `rebuild`.
    pub fn nodes(&self) -> &[u8] {
        &self.nodes
    }

    /// Repacks rows and rebuilds the tree for the current light table in world space.
    pub fn rebuild(&mut self, lights: &[LightRecord]) {
        self.rebuild_with_translation(lights, [0.0, 0.0, 0.0]);
    }

    /// Repacks rows and rebuilds the tree in translated-world space (`position + pre_view_translation` in `f64`).
    pub fn rebuild_with_translation(
        &mut self,
        lights: &[LightRecord],
        pre_view_translation: [f64; 3],
    ) {
        self.rows.clear();
        self.rows.reserve(lights.len() * LIGHT_GPU_BYTES);
        for l in lights {
            let pos = translate_light_position(l, pre_view_translation);
            let floats = [
                pos[0],
                pos[1],
                pos[2],
                l.range,
                l.direction[0],
                l.direction[1],
                l.direction[2],
                l.intensity,
                l.color[0],
                l.color[1],
                l.color[2],
                l.outer_cone_cos,
            ];
            for v in floats {
                self.rows.extend_from_slice(&v.to_le_bytes());
            }
            let indirect_f16 = f32_to_f16_bits(l.indirect_lighting_intensity);
            let meta = [
                l.kind as u32,
                u32::from(l.cast_shadow) | 2u32 | (u32::from(indirect_f16) << 16),
                l.cascade_count as u32,
                l.layer_mask,
            ];
            for m in meta {
                self.rows.extend_from_slice(&m.to_le_bytes());
            }
            for v in l.extra {
                self.rows.extend_from_slice(&v.to_le_bytes());
            }
            for v in l.source_ext {
                self.rows.extend_from_slice(&v.to_le_bytes());
            }
        }

        self.nodes.clear();
        self.leaves.clear();
        let mut cmin = [f32::INFINITY; 3];
        let mut cmax = [f32::NEG_INFINITY; 3];
        for (i, l) in lights.iter().enumerate() {
            let pos = translate_light_position(l, pre_view_translation);
            match local_bounds_at(l, pos) {
                Some((min, max)) => {
                    for axis in 0..3 {
                        cmin[axis] = cmin[axis].min(pos[axis]);
                        cmax[axis] = cmax[axis].max(pos[axis]);
                    }
                    self.leaves.push(Leaf { key: 0, light: i as u32, min, max });
                }
                None => {
                    let index = (self.nodes.len() / LIGHT_TREE_NODE_BYTES) as u32;
                    push_node(
                        &mut self.nodes,
                        [-UNBOUNDED; 3],
                        index + 1,
                        [UNBOUNDED; 3],
                        i as u32,
                    );
                }
            }
        }

        if !self.leaves.is_empty() {
            let mut scale = [0.0f32; 3];
            for axis in 0..3 {
                let extent = cmax[axis] - cmin[axis];
                scale[axis] = if extent > 0.0 { 1023.0 / extent } else { 0.0 };
            }
            for leaf in self.leaves.iter_mut() {
                let p = translate_light_position(&lights[leaf.light as usize], pre_view_translation);
                let q = |axis: usize| ((p[axis] - cmin[axis]) * scale[axis]) as u32;
                leaf.key = (spread_bits_10(q(0)) << 2)
                    | (spread_bits_10(q(1)) << 1)
                    | spread_bits_10(q(2));
            }
            // Stable for equal keys through the light index, so one table always yields one tree.
            self.leaves.sort_unstable_by_key(|leaf| ((leaf.key as u64) << 32) | leaf.light as u64);
            let leaves = std::mem::take(&mut self.leaves);
            emit_subtree(&mut self.nodes, &leaves);
            self.leaves = leaves;
        }

        if self.nodes.is_empty() {
            // One leaf that contains no point keeps the binding non-empty and the walk trivial.
            push_node(&mut self.nodes, [UNBOUNDED; 3], LIGHT_TREE_END, [-UNBOUNDED; 3], 0);
            return;
        }
        // The last node of each right spine continues past the end of the array: close them.
        let count = (self.nodes.len() / LIGHT_TREE_NODE_BYTES) as u32;
        for node in 0..count as usize {
            let at = node * LIGHT_TREE_NODE_BYTES + 12;
            let skip = u32::from_le_bytes([
                self.nodes[at],
                self.nodes[at + 1],
                self.nodes[at + 2],
                self.nodes[at + 3],
            ]);
            if skip >= count {
                patch_u32(&mut self.nodes, at, LIGHT_TREE_END);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(i: u32, position: [f32; 3], range: f32) -> LightRecord {
        LightRecord {
            light_id: i,
            kind: LIGHT_KIND_POINT,
            position,
            range,
            intensity: 1.0,
            ..LightRecord::default()
        }
    }

    fn node(nodes: &[u8], i: usize) -> ([f32; 3], u32, [f32; 3], u32) {
        let b = &nodes[i * LIGHT_TREE_NODE_BYTES..(i + 1) * LIGHT_TREE_NODE_BYTES];
        let f = |o: usize| f32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
        let u = |o: usize| u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
        ([f(0), f(4), f(8)], u(12), [f(16), f(20), f(24)], u(28))
    }

    /// The walk the shaders perform.
    fn walk(nodes: &[u8], p: [f32; 3]) -> (Vec<u32>, usize) {
        let mut hits = Vec::new();
        let mut visited = 0;
        let mut i = 0u32;
        while i != LIGHT_TREE_END {
            visited += 1;
            let (min, skip, max, light) = node(nodes, i as usize);
            let inside = (0..3).all(|a| p[a] >= min[a] && p[a] <= max[a]);
            let next = if inside && light == LIGHT_TREE_END { i + 1 } else { skip };
            if inside && light != LIGHT_TREE_END {
                hits.push(light);
            }
            assert!(next > i, "walk must advance");
            i = next;
        }
        (hits, visited)
    }

    fn brute(lights: &[LightRecord], p: [f32; 3]) -> Vec<u32> {
        let mut out = Vec::new();
        for (i, l) in lights.iter().enumerate() {
            match local_bounds(l) {
                None => out.push(i as u32),
                Some((min, max)) => {
                    if (0..3).all(|a| p[a] >= min[a] && p[a] <= max[a]) {
                        out.push(i as u32);
                    }
                }
            }
        }
        out
    }

    fn lcg(state: &mut u32) -> f32 {
        *state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        (*state >> 8) as f32 / (1u32 << 24) as f32
    }

    #[test]
    fn empty_table_walks_one_node_and_hits_nothing() {
        let mut table = LightGpuTable::new();
        table.rebuild(&[]);
        assert_eq!(table.rows().len(), 0);
        assert_eq!(table.nodes().len(), LIGHT_TREE_NODE_BYTES);
        assert_eq!(walk(table.nodes(), [0.0; 3]), (vec![], 1));
    }

    #[test]
    fn walk_matches_brute_force_for_mixed_lights() {
        let mut seed = 7u32;
        for count in [1usize, 2, 3, 47, 48, 49, 257, 1000] {
            let mut lights = Vec::new();
            for i in 0..count {
                let position = [
                    lcg(&mut seed) * 200.0 - 100.0,
                    lcg(&mut seed) * 20.0,
                    lcg(&mut seed) * 200.0 - 100.0,
                ];
                let mut l = point(i as u32, position, 2.0 + lcg(&mut seed) * 10.0);
                if i % 17 == 0 {
                    l.kind = 0; // directional
                }
                if i % 23 == 5 {
                    l.range = f32::INFINITY;
                }
                if i % 29 == 3 {
                    l.kind = LIGHT_KIND_SPOT;
                }
                lights.push(l);
            }
            let mut table = LightGpuTable::new();
            table.rebuild(&lights);
            assert_eq!(table.rows().len(), count * LIGHT_GPU_BYTES);
            for _ in 0..200 {
                let p = [
                    lcg(&mut seed) * 220.0 - 110.0,
                    lcg(&mut seed) * 24.0 - 2.0,
                    lcg(&mut seed) * 220.0 - 110.0,
                ];
                let (mut hits, _) = walk(table.nodes(), p);
                hits.sort_unstable();
                assert_eq!(hits, brute(&lights, p), "count={count}");
            }
        }
    }

    #[test]
    fn unbounded_lights_lead_in_table_order() {
        let mut lights = vec![point(0, [0.0; 3], 5.0), point(1, [50.0, 0.0, 0.0], 5.0)];
        lights.push(LightRecord { kind: 0, ..LightRecord::default() });
        lights.insert(0, LightRecord { kind: 0, ..LightRecord::default() });
        let mut table = LightGpuTable::new();
        table.rebuild(&lights);
        let (hits, _) = walk(table.nodes(), [0.0; 3]);
        assert_eq!(hits, vec![0, 3, 1]);
    }

    #[test]
    fn sparse_lights_visit_few_nodes() {
        let mut lights = Vec::new();
        for x in 0..32 {
            for z in 0..32 {
                lights.push(point(x * 32 + z, [x as f32 * 10.0, 1.0, z as f32 * 10.0], 4.0));
            }
        }
        let mut table = LightGpuTable::new();
        table.rebuild(&lights);
        let (hits, visited) = walk(table.nodes(), [100.0, 1.0, 100.0]);
        assert_eq!(hits, vec![10 * 32 + 10]);
        assert!(visited <= 64, "visited {visited} of {} nodes", table.nodes().len() / 32);
    }

    #[test]
    fn coincident_lights_terminate() {
        let lights: Vec<_> = (0..65).map(|i| point(i, [1.0, 2.0, 3.0], 3.0)).collect();
        let mut table = LightGpuTable::new();
        table.rebuild(&lights);
        let (hits, _) = walk(table.nodes(), [1.0, 2.0, 3.0]);
        assert_eq!(hits.len(), 65);
    }

    #[test]
    fn rebuild_with_translation_shifts_light_rows_and_bvh_in_f64() {
        let lights = vec![point(1, [65_536.0, -32_768.0, 16_384.0], 4.0)];
        let mut table = LightGpuTable::new();
        table.rebuild_with_translation(&lights, [-65_534.5, 32_770.25, -16_384.0]);
        let row = table.rows();
        let rx = f32::from_le_bytes(row[0..4].try_into().unwrap());
        let ry = f32::from_le_bytes(row[4..8].try_into().unwrap());
        let rz = f32::from_le_bytes(row[8..12].try_into().unwrap());
        assert!((rx - 1.5).abs() < 1e-5);
        assert!((ry - 2.25).abs() < 1e-5);
        assert!((rz - 0.0).abs() < 1e-5);
        let (hits, _) = walk(table.nodes(), [1.5, 2.25, 0.0]);
        assert_eq!(hits, vec![0]);
        let (misses, _) = walk(table.nodes(), [65_536.0, -32_768.0, 16_384.0]);
        assert!(misses.is_empty());
    }

    #[test]
    fn flags_meta_packs_cast_shadow_and_f16_indirect_intensity() {
        let lights = vec![
            LightRecord {
                cast_shadow: true,
                indirect_lighting_intensity: 1.0,
                ..point(1, [0.0; 3], 5.0)
            },
            LightRecord {
                cast_shadow: false,
                indirect_lighting_intensity: 0.0,
                ..point(2, [1.0; 3], 5.0)
            },
            LightRecord {
                cast_shadow: false,
                indirect_lighting_intensity: 2.5,
                ..point(3, [2.0; 3], 5.0)
            },
        ];
        let mut table = LightGpuTable::new();
        table.rebuild(&lights);
        let rows = table.rows();
        let meta_y = |idx: usize| -> u32 {
            let off = idx * LIGHT_GPU_BYTES + 52;
            u32::from_le_bytes(rows[off..off + 4].try_into().unwrap())
        };
        // Row 0: cast_shadow=1, has_indirect=1, f16(1.0)=0x3c00
        assert_eq!(meta_y(0) & 3, 3);
        assert_eq!(meta_y(0) >> 16, 0x3c00);
        // Row 1: cast_shadow=0, has_indirect=1, f16(0.0)=0x0000
        assert_eq!(meta_y(1) & 3, 2);
        assert_eq!(meta_y(1) >> 16, 0x0000);
        // Row 2: cast_shadow=0, has_indirect=1, f16(2.5)=0x4100
        assert_eq!(meta_y(2) & 3, 2);
        assert_eq!(meta_y(2) >> 16, 0x4100);
    }

    #[test]
    fn spot_light_cone_aabb_encloses_spherical_sector_and_excludes_back_hemisphere() {
        // Case 1: narrow cone (theta = 30 deg), R = 8.0m along -Y from (0, 10, 0).
        // Exact rim half-extent is R * sin(30 deg) = 4.0m, y in [2.0, 10.0].
        let mut narrow = point(1, [0.0, 10.0, 0.0], 8.0);
        narrow.kind = LIGHT_KIND_SPOT;
        narrow.direction = [0.0, -1.0, 0.0];
        narrow.outer_cone_cos = 30.0_f32.to_radians().cos();
        let (lo, hi) = local_bounds(&narrow).expect("narrow spot bounds");
        let r_narrow = 8.0 * 30.0_f32.to_radians().sin();
        assert!((hi[1] - 10.0).abs() < 1e-4);
        assert!((lo[1] - 2.0).abs() < 1e-4);
        assert!((lo[0] + r_narrow).abs() < 1e-4);
        assert!((hi[0] - r_narrow).abs() < 1e-4);
        assert!((lo[2] + r_narrow).abs() < 1e-4);
        assert!((hi[2] - r_narrow).abs() < 1e-4);

        let mut table = LightGpuTable::new();
        table.rebuild(&[narrow]);
        assert!(walk(table.nodes(), [0.0, 12.0, 0.0]).0.is_empty());
        assert_eq!(walk(table.nodes(), [0.0, 6.0, 0.0]).0, vec![0]);
        assert_eq!(
            walk(table.nodes(), [4.0, 10.0 - 8.0 * narrow.outer_cone_cos, 0.0]).0,
            vec![0]
        );

        // Case 2: wide cone (theta = 60 deg), R = 8.0m along -Y from (0, 10, 0).
        // Exact rim half-extent is R * sin(60 deg) ≈ 6.9282m, y stays strictly in [2.0, 10.0].
        let mut wide = point(2, [0.0, 10.0, 0.0], 8.0);
        wide.kind = LIGHT_KIND_SPOT;
        wide.direction = [0.0, -1.0, 0.0];
        wide.outer_cone_cos = 60.0_f32.to_radians().cos();
        let (wlo, whi) = local_bounds(&wide).expect("wide spot bounds");
        let r_wide = 8.0 * 60.0_f32.to_radians().sin();
        assert!((wlo[1] - 2.0).abs() < 1e-4);
        assert!((whi[1] - 10.0).abs() < 1e-4);
        assert!((wlo[0] + r_wide).abs() < 1e-4);
        assert!((whi[0] - r_wide).abs() < 1e-4);
        assert!((wlo[2] + r_wide).abs() < 1e-4);
        assert!((whi[2] - r_wide).abs() < 1e-4);
    }
}

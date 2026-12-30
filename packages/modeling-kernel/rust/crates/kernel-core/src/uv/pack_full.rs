//! Full-contract UV atlas packing (`uv.pack`: skyline, raster, regular groups, multi-tile UDIM,
//! priority ranks, density targets & part multipliers, congruent & mirrored stacking, texel snapping)
//! matching `packages/modeling/src/compute/uv-ts.ts` (lines 1547-3097) bit-for-bit.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::dmath::{cos, sin};
use crate::mesh::{CornerChannelKind, EditMesh, FACE_MIRRORED, NONE};
use crate::ops::bevel_full::BevelError;
use crate::uv::fxem::{decode_fxem, encode_corner_uvs};
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{
    bounds_of, channel_islands_faces, density_dispersion, metrics_of, orientation, rotate_into,
    samples_of, straight_orientation, world_up, Island, TriangleSample, Uv, UP_STRENGTH,
};

const SCALE_STEPS: usize = 24;
const RASTER_STEPS: usize = 8;
const TIGHT_SHARE: f64 = 0.6;
const MAX_TILES: usize = 64;
const TILE_EXTRA_STEPS: usize = 4;
const RASTER_CELLS: usize = 512;
const SNAP_STRETCH: f64 = 0.06;
const MAX_PART_RATIO: f64 = 64.0;
const REGION_VARIANTS: [(f64, bool); 6] = [
    (1.0, false),
    (1.12, false),
    (0.9, false),
    (1.0, true),
    (1.12, true),
    (0.9, true),
];
const QUARTER: [Uv; 4] = [[1.0, 0.0], [0.0, 1.0], [-1.0, 0.0], [0.0, -1.0]];

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackOrient {
    Minimal,
    Straight,
    WorldUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackMethod {
    Skyline,
    Raster,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackStack {
    None,
    Congruent,
    Mirrored,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackFill {
    Proportional,
    Tight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileBy {
    Group,
    Zone,
    Fit,
}

#[derive(Debug, Clone)]
pub struct PackTilesSpec {
    pub across: usize,
    pub down: Option<usize>,
    pub by: TileBy,
    pub zones: Option<Vec<(String, [i32; 2])>>,
}

#[derive(Debug, Clone)]
pub struct PackDensitySpec {
    pub target: Option<f64>,
    pub tolerance: f64,
    pub parts: Option<Vec<(String, f64)>>,
}

#[derive(Debug, Clone)]
pub struct PackJobParams {
    pub resolution: usize,
    pub padding: usize,
    pub rotate: bool,
    pub normalize: bool,
    pub method: PackMethod,
    pub rotate_step: usize,
    pub stack: PackStack,
    pub mirror_tolerance: Option<f64>,
    pub orient: PackOrient,
    pub snap: bool,
    pub groups: Option<Vec<String>>,
    pub fill: Option<PackFill>,
    pub tiles: Option<PackTilesSpec>,
    pub priority: Option<Vec<(String, f64)>>,
    pub density: Option<PackDensitySpec>,
}

#[derive(Debug, Clone)]
pub struct UvPlacement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub turned: bool,
    pub angle: Option<usize>,
    pub leader: Option<usize>,
    pub mirrored: bool,
    pub tile: Option<usize>,
}

pub struct PackJobOutput {
    pub outputs: Vec<Vec<u8>>,
    pub face_island: Vec<i32>,
    pub placements: Vec<UvPlacement>,
    pub metrics_json: String,
    pub texels_per_meter: f64,
    pub work_spent: f64,
}

pub struct PackMeshOutput {
    pub face_island: Vec<i32>,
    pub placements: Vec<UvPlacement>,
    pub metrics_json: String,
    pub texels_per_meter: f64,
    pub work_spent: f64,
}

struct PackCoreResult {
    writes: Vec<Vec<(i32, Uv)>>,
    face_island: Vec<i32>,
    placements: Vec<UvPlacement>,
    metrics_json: String,
    texels_per_meter: f64,
    work_spent: f64,
}

// ---- Mirror pairing (mirror-pairing.ts) ----------------------------------------------------

struct MirrorPairsUv {
    partner: HashMap<i32, (i32, usize)>,
    unpaired_count: usize,
    images: [HashMap<i32, i32>; 3],
}

fn compute_mirror_pairs(mesh: &EditMesh, faces: &[i32], tolerance: f64) -> MirrorPairsUv {
    let in_set: BTreeSet<i32> = faces.iter().copied().collect();
    let flagged = |f: i32| (mesh.f_flags[f as usize] & FACE_MIRRORED) != 0;
    let mut copies: Vec<i32> = faces.iter().copied().filter(|&f| flagged(f)).collect();
    copies.sort_unstable();
    let mut partner = HashMap::new();
    let mut unpaired_count = 0usize;
    let mut images: [HashMap<i32, i32>; 3] = [HashMap::new(), HashMap::new(), HashMap::new()];
    if copies.is_empty() {
        return MirrorPairsUv {
            partner,
            unpaired_count,
            images,
        };
    }
    let cell = 2.0 * tolerance.max(1e-12);
    let cell_of = |x: f64| (x / cell).floor() as i64;
    let mut buckets: HashMap<(i64, i64, i64), Vec<i32>> = HashMap::new();
    let mut seen: BTreeSet<i32> = BTreeSet::new();
    for &f in faces {
        if flagged(f) {
            continue;
        }
        for v in mesh.face_vertices(f) {
            if !seen.insert(v) {
                continue;
            }
            let p = mesh.position(v);
            buckets
                .entry((cell_of(p[0]), cell_of(p[1]), cell_of(p[2])))
                .or_default()
                .push(v);
        }
    }
    let mut memo: [HashMap<i32, Option<i32>>; 3] = [HashMap::new(), HashMap::new(), HashMap::new()];
    let mut get_image = |axis: usize, vertex: i32| -> Option<i32> {
        if let Some(&cached) = memo[axis].get(&vertex) {
            return cached;
        }
        let mut p = mesh.position(vertex);
        p[axis] = -p[axis];
        let cx = cell_of(p[0]);
        let cy = cell_of(p[1]);
        let cz = cell_of(p[2]);
        let mut best: Option<i32> = None;
        let mut best_dist = f64::INFINITY;
        for i in -1..=1 {
            for j in -1..=1 {
                for k in -1..=1 {
                    if let Some(list) = buckets.get(&(cx + i, cy + j, cz + k)) {
                        for &v in list {
                            let q = mesh.position(v);
                            let d = (q[0] - p[0])
                                .abs()
                                .max((q[1] - p[1]).abs())
                                .max((q[2] - p[2]).abs());
                            if d <= tolerance
                                && (d < best_dist || (d == best_dist && best.is_none_or(|b| v < b)))
                            {
                                best = Some(v);
                                best_dist = d;
                            }
                        }
                    }
                }
            }
        }
        memo[axis].insert(vertex, best);
        if let Some(b) = best {
            images[axis].insert(vertex, b);
        }
        best
    };

    for f in copies {
        let lp = mesh.face_vertices(f);
        let mut found: Option<(i32, usize)> = None;
        for axis in 0..3 {
            let mut imgs = Vec::with_capacity(lp.len());
            let mut all_some = true;
            for &v in &lp {
                if let Some(im) = get_image(axis, v) {
                    imgs.push(im);
                } else {
                    all_some = false;
                    break;
                }
            }
            if !all_some {
                continue;
            }
            for i in 0..lp.len() {
                if found.is_some() {
                    break;
                }
                let half = mesh.find_half(imgs[(i + 1) % lp.len()], imgs[i]);
                if half == NONE {
                    continue;
                }
                let g = mesh.h_face[half as usize];
                if g == NONE || g == f || !in_set.contains(&g) || flagged(g) {
                    continue;
                }
                let members: BTreeSet<i32> = mesh.face_vertices(g).into_iter().collect();
                if members.len() != lp.len() || !imgs.iter().all(|v| members.contains(v)) {
                    continue;
                }
                found = Some((g, axis));
            }
            if found.is_some() {
                break;
            }
        }
        if let Some(pair) = found {
            partner.insert(f, pair);
        } else {
            unpaired_count += 1;
        }
    }
    MirrorPairsUv {
        partner,
        unpaired_count,
        images,
    }
}

// ---- Skyline & Raster packing --------------------------------------------------------------

#[derive(Clone, Copy)]
struct Rect {
    island: usize,
    width: usize,
    height: usize,
}

fn skyline(
    rects: &[Rect],
    resolution: usize,
    rotate: bool,
    work: &mut WorkBudget,
) -> Result<Option<Vec<UvPlacement>>, BevelError> {
    let mut line: Vec<[usize; 3]> = vec![[0, 0, resolution]];
    let mut placements: Vec<Option<UvPlacement>> = vec![None; rects.len()];
    for rect in rects {
        work.spend((line.len() * 2 + 1) as f64)?;
        let mut best: Option<(usize, usize, usize, usize, bool)> = None;
        let turns: &[bool] = if rotate && rect.width != rect.height {
            &[false, true]
        } else {
            &[false]
        };
        for &turned in turns {
            let w = if turned { rect.height } else { rect.width };
            let h = if turned { rect.width } else { rect.height };
            for i in 0..line.len() {
                let x = line[i][0];
                if x + w > resolution {
                    break;
                }
                let mut y = 0usize;
                for seg in &line[i..] {
                    if seg[0] >= x + w {
                        break;
                    }
                    y = y.max(seg[1]);
                }
                if y + h > resolution {
                    continue;
                }
                if best.is_none_or(|b| {
                    y + h < b.1 + b.3 || (y + h == b.1 + b.3 && x < b.0)
                }) {
                    best = Some((x, y, w, h, turned));
                }
            }
        }
        let Some((bx, by, bw, bh, bturned)) = best else {
            return Ok(None);
        };
        placements[rect.island] = Some(UvPlacement {
            x: bx as f64,
            y: by as f64,
            width: bw as f64,
            height: bh as f64,
            turned: bturned,
            angle: None,
            leader: None,
            mirrored: false,
            tile: None,
        });
        let right = bx + bw;
        let mut next: Vec<[usize; 3]> = Vec::with_capacity(line.len() + 2);
        for &[x, y, w] in &line {
            if x + w <= bx || x >= right {
                next.push([x, y, w]);
                continue;
            }
            if x < bx {
                next.push([x, y, bx - x]);
            }
            if x + w > right {
                next.push([right, y, x + w - right]);
            }
        }
        next.push([bx, by + bh, bw]);
        next.sort_unstable_by_key(|s| s[0]);
        line.clear();
        for seg in next {
            if let Some(last) = line.last_mut() {
                if last[1] == seg[1] {
                    last[2] += seg[2];
                    continue;
                }
            }
            line.push(seg);
        }
    }
    Ok(Some(
        placements.into_iter().map(|p| p.unwrap()).collect(),
    ))
}

#[derive(Clone)]
struct Mask {
    width: usize,
    height: usize,
    rows: Vec<Vec<(usize, usize)>>,
    cells: usize,
}

fn triangle_touches_cell(t: [Uv; 3], x: f64, y: f64) -> bool {
    let [a, b, c] = t;
    if a[0].max(b[0]).max(c[0]) < x || a[0].min(b[0]).min(c[0]) > x + 1.0 {
        return false;
    }
    if a[1].max(b[1]).max(c[1]) < y || a[1].min(b[1]).min(c[1]) > y + 1.0 {
        return false;
    }
    let corners = [[x, y], [x + 1.0, y], [x, y + 1.0], [x + 1.0, y + 1.0]];
    for [p, q, r] in [[a, b, c], [b, c, a], [c, a, b]] {
        let nx = q[1] - p[1];
        let ny = p[0] - q[0];
        let side = nx * (r[0] - p[0]) + ny * (r[1] - p[1]);
        let mut all = true;
        for k in corners {
            let d = nx * (k[0] - p[0]) + ny * (k[1] - p[1]);
            let inside = if side > 0.0 {
                d >= 0.0
            } else if side < 0.0 {
                d <= 0.0
            } else {
                true
            };
            if inside {
                all = false;
                break;
            }
        }
        if all {
            return false;
        }
    }
    true
}

fn raster_mask(triangles: &[[Uv; 3]], grow: usize) -> Mask {
    let mut x1 = 0.0f64;
    let mut y1 = 0.0f64;
    for t in triangles {
        for p in t {
            x1 = x1.max(p[0]);
            y1 = y1.max(p[1]);
        }
    }
    let w = (x1.floor() as usize) + 1 + 2 * grow;
    let h = (y1.floor() as usize) + 1 + 2 * grow;
    let mut grid = vec![0u8; w * h];
    for &t in triangles {
        let min_x = t[0][0].min(t[1][0]).min(t[2][0]).floor().max(0.0) as usize;
        let max_x = t[0][0].max(t[1][0]).max(t[2][0]).floor().max(0.0) as usize;
        let min_y = t[0][1].min(t[1][1]).min(t[2][1]).floor().max(0.0) as usize;
        let max_y = t[0][1].max(t[1][1]).max(t[2][1]).floor().max(0.0) as usize;
        for y in min_y..=max_y {
            for x in min_x..=max_x {
                if triangle_touches_cell(t, x as f64, y as f64) {
                    grid[(y + grow) * w + x + grow] = 1;
                }
            }
        }
    }
    let grow_i = grow as i32;
    let mut across = vec![0u8; w * h];
    let mut next_x = vec![0i32; w];
    for y in 0..h {
        let mut next = 1i32 << 30;
        for x in (0..w).rev() {
            if grid[y * w + x] == 1 {
                next = x as i32;
            }
            next_x[x] = next;
        }
        let mut last = -(1i32 << 29);
        for x in 0..w {
            if grid[y * w + x] == 1 {
                last = x as i32;
            }
            let xi = x as i32;
            if xi - last <= grow_i || next_x[x] - xi <= grow_i {
                across[y * w + x] = 1;
            }
        }
    }
    let mut out = vec![0u8; w * h];
    let mut next_y = vec![0i32; h];
    for x in 0..w {
        let mut next = 1i32 << 30;
        for y in (0..h).rev() {
            if across[y * w + x] == 1 {
                next = y as i32;
            }
            next_y[y] = next;
        }
        let mut last = -(1i32 << 29);
        for y in 0..h {
            if across[y * w + x] == 1 {
                last = y as i32;
            }
            let yi = y as i32;
            if yi - last <= grow_i || next_y[y] - yi <= grow_i {
                out[y * w + x] = 1;
            }
        }
    }
    let mut rows = Vec::with_capacity(h);
    let mut cells = 0usize;
    for y in 0..h {
        let mut runs = Vec::new();
        let mut start: Option<usize> = None;
        for x in 0..=w {
            let on = x < w && out[y * w + x] == 1;
            if on && start.is_none() {
                start = Some(x);
            }
            if !on {
                if let Some(s) = start.take() {
                    runs.push((s, x));
                    cells += x - s;
                }
            }
        }
        rows.push(runs);
    }
    Mask {
        width: w,
        height: h,
        rows,
        cells,
    }
}

struct Occupancy {
    size: usize,
    words: usize,
    bits: Vec<u32>,
    free: Vec<i32>,
}

impl Occupancy {
    fn new(size: usize) -> Self {
        let words = (size + 31) >> 5;
        Self {
            size,
            words,
            bits: vec![0u32; words * size],
            free: vec![size as i32; size],
        }
    }

    #[inline]
    fn last_in(&self, row: usize, from: usize, to: usize) -> i32 {
        if from >= to {
            return -1;
        }
        let base = row * self.words;
        let start_w = from >> 5;
        let end_w = (to - 1) >> 5;
        for w in (start_w..=end_w).rev() {
            let mut word = self.bits[base + w];
            if word == 0 {
                continue;
            }
            let lo = w << 5;
            if to - lo < 32 {
                word &= (1u32 << (to - lo)) - 1;
            }
            if from > lo {
                word &= !((1u32 << (from - lo)) - 1);
            }
            if word != 0 {
                return (lo + 31 - word.leading_zeros() as usize) as i32;
            }
        }
        -1
    }

    #[inline]
    fn first_free(&self, row: usize, from: usize) -> usize {
        let base = row * self.words;
        for w in (from >> 5)..self.words {
            let mut word = !self.bits[base + w];
            let lo = w << 5;
            if from > lo {
                word &= !((1u32 << (from - lo)) - 1);
            }
            if word != 0 {
                return self.size.min(lo + word.trailing_zeros() as usize);
            }
        }
        self.size
    }

    #[inline]
    fn fill(&mut self, row: usize, from: usize, to: usize) {
        for x in from..to {
            let w = row * self.words + (x >> 5);
            self.bits[w] |= 1u32 << (x & 31);
        }
        self.free[row] -= (to - from) as i32;
    }
}

fn fit_mask(
    grid: &Occupancy,
    mask: &Mask,
    work: &mut WorkBudget,
    from: usize,
) -> Result<Option<(usize, usize)>, BevelError> {
    let n = grid.size;
    let need: Vec<i32> = mask
        .rows
        .iter()
        .map(|runs| runs.iter().map(|&(a, b)| (b - a) as i32).sum())
        .collect();
    let r0 = mask.rows.iter().position(|runs| !runs.is_empty());
    let a0 = r0.map_or(0, |r| mask.rows[r][0].0);
    if mask.height > n {
        return Ok(None);
    }
    for y in from..=(n - mask.height) {
        work.spend(1.0)?;
        let mut room = true;
        for r in 0..mask.height {
            if grid.free[y + r] < need[r] {
                room = false;
                break;
            }
        }
        if !room {
            continue;
        }
        let mut x = 0usize;
        while x + mask.width <= n {
            if let Some(r0_idx) = r0 {
                let f = grid.first_free(y + r0_idx, x + a0);
                if f > x + a0 {
                    x = f - a0;
                    if x + mask.width > n {
                        break;
                    }
                }
            }
            let mut blocked = -1i32;
            for r in 0..mask.height {
                if blocked >= 0 {
                    break;
                }
                work.spend(1.0)?;
                for &(a, b) in &mask.rows[r] {
                    let last = grid.last_in(y + r, x + a, x + b);
                    if last >= 0 {
                        blocked = blocked.max(last - a as i32 + 1);
                    }
                }
            }
            if blocked < 0 {
                return Ok(Some((x, y)));
            }
            x = blocked as usize;
        }
    }
    Ok(None)
}

#[inline]
fn raster_grid(resolution: usize) -> (usize, usize) {
    let cell = 1usize.max(resolution.div_ceil(RASTER_CELLS));
    (cell, resolution / cell)
}

struct PackIsland {
    id: usize,
    input: usize,
    island: Island,
    uv: Vec<Uv>,
    size: Uv,
    group: usize,
    rank: usize,
    tile: Option<usize>,
    leader: Option<usize>,
    via: Option<Vec<usize>>,
}

fn mirror_via(
    mesh: &EditMesh,
    pairs: &MirrorPairsUv,
    island: &Island,
    by_face: &HashMap<i32, usize>,
    all: &[PackIsland],
) -> Option<(usize, Vec<usize>)> {
    let mut leader: Option<usize> = None;
    let mut partners: BTreeSet<i32> = BTreeSet::new();
    for &f in &island.faces {
        let &(pf, _) = pairs.partner.get(&f)?;
        let &at = by_face.get(&pf)?;
        if let Some(l) = leader {
            if l != at {
                return None;
            }
        } else {
            leader = Some(at);
        }
        partners.insert(pf);
    }
    let leader_idx = leader?;
    let source = &all[leader_idx];
    if partners.len() != island.faces.len()
        || source.island.faces.len() != partners.len()
        || source.island.vertex_of.len() != island.vertex_of.len()
    {
        return None;
    }
    let mut map = vec![-1i32; island.vertex_of.len()];
    let mut taken: BTreeSet<usize> = BTreeSet::new();
    for &f in &island.faces {
        let &(pf, axis) = pairs.partner.get(&f)?;
        let twins = mesh.face_halves(pf);
        for h in mesh.face_halves(f) {
            let img = *pairs.images[axis].get(&mesh.h_vert[h as usize])?;
            let twin = twins.iter().copied().find(|&t| mesh.h_vert[t as usize] == img)?;
            let k = island.element[&h];
            let &l = source.island.element.get(&twin)?;
            if map[k] == -1 {
                if !taken.insert(l) {
                    return None;
                }
                map[k] = l as i32;
            } else if map[k] != l as i32 {
                return None;
            }
        }
    }
    if map.iter().all(|&l| l >= 0) {
        Some((leader_idx, map.into_iter().map(|v| v as usize).collect()))
    } else {
        None
    }
}

fn congruent(a: &PackIsland, b: &PackIsland) -> bool {
    if a.island.vertex_of.len() != b.island.vertex_of.len()
        || a.island.triangles.len() != b.island.triangles.len()
    {
        return false;
    }
    if a.island.triangles != b.island.triangles {
        return false;
    }
    let tol = a.size[0].max(a.size[1]) * 1e-4;
    let [bw, bh] = b.size;
    for turn in 0..4 {
        let (w, h) = if turn % 2 == 0 { (bw, bh) } else { (bh, bw) };
        if (w - a.size[0]).abs() > tol || (h - a.size[1]).abs() > tol {
            continue;
        }
        let mut same = true;
        for k in 0..a.uv.len() {
            let [x, y] = b.uv[k];
            let [px, py] = match turn {
                0 => [x, y],
                1 => [bh - y, x],
                2 => [bw - x, bh - y],
                _ => [y, bw - x],
            };
            let [qx, qy] = a.uv[k];
            if (px - qx).abs() > tol || (py - qy).abs() > tol {
                same = false;
                break;
            }
        }
        if same {
            return true;
        }
    }
    false
}

fn turned_points(uv: &[Uv], angle: usize) -> Vec<Uv> {
    let [c, s] = if angle % 90 == 0 {
        QUARTER[(angle / 90) % 4]
    } else {
        let a = (angle as f64 * std::f64::consts::PI) / 180.0;
        [cos(a), sin(a)]
    };
    let mut out: Vec<Uv> = uv.iter().map(|&[x, y]| [x * c - y * s, x * s + y * c]).collect();
    let [x0, y0, _, _] = bounds_of(&out);
    for p in &mut out {
        p[0] -= x0;
        p[1] -= y0;
    }
    out
}

fn raster_pack(
    leaders: &[&PackIsland],
    scale_of: &dyn Fn(&PackIsland) -> f64,
    resolution: usize,
    padding: usize,
    angles: &[usize],
    work: &mut WorkBudget,
    region: Option<[usize; 4]>,
    mask_cache: &mut HashMap<usize, Vec<Mask>>,
) -> Result<Option<Vec<UvPlacement>>, BevelError> {
    let (cell, n) = raster_grid(resolution);
    let [rx0, ry0, rx1, ry1] = region.unwrap_or([0, 0, n, n]);
    let grow = padding.div_ceil(2 * cell);
    let mut masks: Vec<Vec<Mask>> = Vec::with_capacity(leaders.len());
    for &leader in leaders {
        if let Some(cached) = mask_cache.get(&leader.id) {
            masks.push(cached.clone());
            continue;
        }
        let k = scale_of(leader);
        let built: Vec<Mask> = angles
            .iter()
            .map(|&angle| {
                let pts: Vec<Uv> = turned_points(&leader.uv, angle)
                    .into_iter()
                    .map(|[x, y]| [(x * k) / (cell as f64), (y * k) / (cell as f64)])
                    .collect();
                let t = &leader.island.triangles;
                let mut tris = Vec::with_capacity(t.len() / 3);
                for idx in (0..t.len()).step_by(3) {
                    tris.push([pts[t[idx]], pts[t[idx + 1]], pts[t[idx + 2]]]);
                }
                raster_mask(&tris, grow)
            })
            .collect();
        mask_cache.insert(leader.id, built.clone());
        masks.push(built);
    }
    let mask_work: usize = masks.iter().map(|m| m[0].cells).sum();
    work.spend(mask_work as f64)?;
    let indices: Vec<usize> = (0..leaders.len()).collect();
    let mut by_area = indices.clone();
    by_area.sort_by(|&a, &b| {
        leaders[a]
            .rank
            .cmp(&leaders[b].rank)
            .then_with(|| masks[b][0].cells.cmp(&masks[a][0].cells))
            .then_with(|| a.cmp(&b))
    });
    let largest = if by_area.is_empty() {
        0
    } else {
        masks[by_area[0]][0].cells
    };
    let mut by_tall = indices.clone();
    by_tall.sort_by(|&a, &b| {
        leaders[a]
            .rank
            .cmp(&leaders[b].rank)
            .then_with(|| masks[b][0].height.cmp(&masks[a][0].height))
            .then_with(|| masks[b][0].width.cmp(&masks[a][0].width))
            .then_with(|| a.cmp(&b))
    });

    enum SeedMode {
        None,
        Big,
        All,
    }
    let strategies = [
        (SeedMode::None, &by_area, true),
        (SeedMode::Big, &by_area, true),
        (SeedMode::None, &by_tall, false),
        (SeedMode::All, &by_area, true),
    ];

    for (seed_mode, order, by_top) in strategies {
        let mut grid = Occupancy::new(n);
        if region.is_some() {
            for y in 0..n {
                if y < ry0 || y >= ry1 {
                    grid.fill(y, 0, n);
                } else {
                    grid.fill(y, 0, rx0);
                    grid.fill(y, rx1, n);
                }
            }
        }
        let mut out: Vec<Option<UvPlacement>> = vec![None; leaders.len()];
        let put = |grid: &mut Occupancy,
                   out: &mut [Option<UvPlacement>],
                   i: usize,
                   x: usize,
                   y: usize,
                   k: usize| {
            let mask = &masks[i][k];
            for (r, runs) in mask.rows.iter().enumerate() {
                for &(a, b) in runs {
                    grid.fill(y + r, x + a, x + b);
                }
            }
            let angle = angles[k];
            out[i] = Some(UvPlacement {
                x: ((x + grow) * cell) as f64,
                y: ((y + grow) * cell) as f64,
                width: (mask.width * cell) as f64,
                height: (mask.height * cell) as f64,
                turned: angle % 180 != 0,
                angle: Some(angle),
                leader: None,
                mirrored: false,
                tile: None,
            });
        };
        let mut seeded: BTreeSet<usize> = BTreeSet::new();
        if !matches!(seed_mode, SeedMode::None) {
            let big: Vec<usize> = indices
                .iter()
                .copied()
                .filter(|&i| matches!(seed_mode, SeedMode::All) || masks[i][0].cells * 4 >= largest)
                .collect();
            let mut rects: Vec<Rect> = big
                .iter()
                .enumerate()
                .map(|(island, &i)| Rect {
                    island,
                    width: masks[i][0].width,
                    height: masks[i][0].height,
                })
                .collect();
            rects.sort_by(|a, b| {
                b.height
                    .cmp(&a.height)
                    .then_with(|| b.width.cmp(&a.width))
                    .then_with(|| a.island.cmp(&b.island))
            });
            let Some(rows) = skyline(&rects, rx1 - rx0, false, work)? else {
                continue;
            };
            if rows
                .iter()
                .any(|at| (at.y as usize) + (at.height as usize) > ry1 - ry0)
            {
                continue;
            }
            for (k, &i) in big.iter().enumerate() {
                let at = &rows[k];
                put(
                    &mut grid,
                    &mut out,
                    i,
                    rx0 + at.x as usize,
                    ry0 + at.y as usize,
                    0,
                );
                seeded.insert(i);
            }
        }
        let mut fits = true;
        for &i in order.iter() {
            if seeded.contains(&i) {
                continue;
            }
            let mut best: Option<(usize, usize, usize, usize)> = None;
            for (k, mask) in masks[i].iter().enumerate() {
                let Some((ax, ay)) = fit_mask(&grid, mask, work, ry0)? else {
                    continue;
                };
                let key = (if by_top { ay + mask.height } else { ay }) * (n + 1) + ax;
                if best.is_none_or(|b| key < b.3) {
                    best = Some((ax, ay, k, key));
                }
            }
            let Some((bx, by, bk, _)) = best else {
                fits = false;
                break;
            };
            put(&mut grid, &mut out, i, bx, by, bk);
        }
        if fits {
            return Ok(Some(out.into_iter().map(|p| p.unwrap()).collect()));
        }
    }
    Ok(None)
}

fn regular_pack(
    leaders: &[&PackIsland],
    scale_of: &dyn Fn(&PackIsland) -> f64,
    resolution: usize,
    padding: usize,
    angles: &[usize],
    work: &mut WorkBudget,
    tight: bool,
) -> Result<Option<Vec<UvPlacement>>, BevelError> {
    let (cell, n) = raster_grid(resolution);
    let grow = padding.div_ceil(2 * cell);
    let cells: Vec<usize> = leaders
        .iter()
        .map(|&leader| {
            let k = scale_of(leader);
            let pts: Vec<Uv> = leader
                .uv
                .iter()
                .map(|&[x, y]| [(x * k) / (cell as f64), (y * k) / (cell as f64)])
                .collect();
            let t = &leader.island.triangles;
            let mut tris = Vec::with_capacity(t.len() / 3);
            for idx in (0..t.len()).step_by(3) {
                tris.push([pts[t[idx]], pts[t[idx + 1]], pts[t[idx + 2]]]);
            }
            raster_mask(&tris, grow).cells
        })
        .collect();
    let mut mask_cache: HashMap<usize, Vec<Mask>> = HashMap::new();
    let mut by_group: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (i, &x) in leaders.iter().enumerate() {
        by_group.entry(x.group).or_default().push(i);
    }
    struct GroupBucket {
        group: usize,
        list: Vec<usize>,
        area: usize,
        rank: usize,
    }
    let mut groups: Vec<GroupBucket> = by_group
        .into_iter()
        .map(|(group, list)| {
            let area: usize = list.iter().map(|&i| cells[i]).sum();
            let rank = list.iter().map(|&i| leaders[i].rank).min().unwrap_or(0);
            GroupBucket {
                group,
                list,
                area,
                rank,
            }
        })
        .collect();
    groups.sort_by(|a, b| {
        a.rank
            .cmp(&b.rank)
            .then_with(|| b.area.cmp(&a.area))
            .then_with(|| a.group.cmp(&b.group))
    });

    #[allow(clippy::too_many_arguments)]
    fn place_groups(
        list: &[GroupBucket],
        box_rect: [usize; 4],
        bias: f64,
        tall: bool,
        tight_cut: bool,
        leaders: &[&PackIsland],
        scale_of: &dyn Fn(&PackIsland) -> f64,
        resolution: usize,
        padding: usize,
        angles: &[usize],
        work: &mut WorkBudget,
        mask_cache: &mut HashMap<usize, Vec<Mask>>,
        out: &mut [Option<UvPlacement>],
    ) -> Result<bool, BevelError> {
        if list.len() == 1 {
            let members = &list[0].list;
            let sub: Vec<&PackIsland> = members.iter().map(|&i| leaders[i]).collect();
            let Some(placed) = raster_pack(
                &sub,
                scale_of,
                resolution,
                padding,
                angles,
                work,
                Some(box_rect),
                mask_cache,
            )?
            else {
                return Ok(false);
            };
            for (k, &i) in members.iter().enumerate() {
                out[i] = Some(placed[k].clone());
            }
            return Ok(true);
        }
        let total: usize = list.iter().map(|g| g.area).sum();
        let mut cut = 1usize;
        let mut head = list[0].area;
        while cut < list.len() - 1 && (head + list[cut].area) * 2 <= total {
            head += list[cut].area;
            cut += 1;
        }
        let [x0, y0, x1, y1] = box_rect;
        let wide = (x1 - x0 >= y1 - y0) != tall;
        let lo = if wide { x0 } else { y0 };
        let size = if wide { x1 - x0 } else { y1 - y0 };
        let boxes = |at: usize| -> ([usize; 4], [usize; 4]) {
            if wide {
                ([x0, y0, at, y1], [at, y0, x1, y1])
            } else {
                ([x0, y0, x1, at], [x0, at, x1, y1])
            }
        };
        let head_slice = &list[..cut];
        let tail_slice = &list[cut..];
        if tight_cut {
            let mut a = lo + 1;
            let mut b = lo + size - 1;
            let mut found: Option<usize> = None;
            while a <= b {
                let m = (a + b) >> 1;
                let (b0, _) = boxes(m);
                let probe = place_groups(
                    head_slice,
                    b0,
                    bias,
                    tall,
                    true,
                    leaders,
                    scale_of,
                    resolution,
                    padding,
                    angles,
                    work,
                    mask_cache,
                    out,
                )?;
                if probe {
                    found = Some(m);
                    b = m - 1;
                } else {
                    a = m + 1;
                }
            }
            let Some(f_at) = found else {
                return Ok(false);
            };
            let (f_box, g_box) = boxes(f_at);
            if !place_groups(
                head_slice,
                f_box,
                bias,
                tall,
                true,
                leaders,
                scale_of,
                resolution,
                padding,
                angles,
                work,
                mask_cache,
                out,
            )? {
                return Ok(false);
            }
            return place_groups(
                tail_slice,
                g_box,
                bias,
                tall,
                true,
                leaders,
                scale_of,
                resolution,
                padding,
                angles,
                work,
                mask_cache,
                out,
            );
        }
        let raw_mid = js_round(((size * head) as f64 * bias) / (total as f64)) as isize;
        let clamped = raw_mid.clamp(1, (size as isize - 1).max(1)) as usize;
        let mid = lo + clamped;
        let (first, second) = boxes(mid);
        if !place_groups(
            head_slice,
            first,
            bias,
            tall,
            false,
            leaders,
            scale_of,
            resolution,
            padding,
            angles,
            work,
            mask_cache,
            out,
        )? {
            return Ok(false);
        }
        place_groups(
            tail_slice,
            second,
            bias,
            tall,
            false,
            leaders,
            scale_of,
            resolution,
            padding,
            angles,
            work,
            mask_cache,
            out,
        )
    }

    for &(bias, tall) in &REGION_VARIANTS {
        let mut out = vec![None; leaders.len()];
        if place_groups(
            &groups,
            [0, 0, n, n],
            bias,
            tall,
            false,
            leaders,
            scale_of,
            resolution,
            padding,
            angles,
            work,
            &mut mask_cache,
            &mut out,
        )? {
            return Ok(Some(out.into_iter().map(|p| p.unwrap()).collect()));
        }
    }
    if tight {
        for tall in [false, true] {
            let mut out = vec![None; leaders.len()];
            if place_groups(
                &groups,
                [0, 0, n, n],
                1.0,
                tall,
                true,
                leaders,
                scale_of,
                resolution,
                padding,
                angles,
                work,
                &mut mask_cache,
                &mut out,
            )? {
                return Ok(Some(out.into_iter().map(|p| p.unwrap()).collect()));
            }
        }
    }
    Ok(None)
}

fn snap_to_texels(points: &mut [Uv]) {
    let [x0, y0, x1, y1] = bounds_of(points);
    let axis = |lo: f64, hi: f64| -> (f64, f64) {
        let size = hi - lo;
        let rounded = js_round(hi) - js_round(lo);
        if rounded >= 1.0 && (rounded / size - 1.0).abs() <= SNAP_STRETCH {
            (js_round(lo), rounded / size)
        } else {
            (js_round(lo), 1.0)
        }
    };
    let (ox, sx) = axis(x0, x1);
    let (oy, sy) = axis(y0, y1);
    for p in points.iter_mut() {
        p[0] = ox + (p[0] - x0) * sx;
        p[1] = oy + (p[1] - y0) * sy;
    }
}

fn rect_union_area(rects: &[UvPlacement], resolution: f64) -> f64 {
    let clip = |v: f64| v.clamp(0.0, resolution);
    let boxes: Vec<[f64; 4]> = rects
        .iter()
        .map(|r| [clip(r.x), clip(r.y), clip(r.x + r.width), clip(r.y + r.height)])
        .collect();
    let mut ys: Vec<f64> = Vec::with_capacity(boxes.len() * 2);
    for b in &boxes {
        ys.push(b[1]);
        ys.push(b[3]);
    }
    ys.sort_by(f64::total_cmp);
    ys.dedup();
    let mut area = 0.0;
    for k in 0..ys.len().saturating_sub(1) {
        let y0 = ys[k];
        let y1 = ys[k + 1];
        let mut spans: Vec<(f64, f64)> = boxes
            .iter()
            .filter(|b| b[1] <= y0 && b[3] >= y1 && b[2] > b[0])
            .map(|b| (b[0], b[2]))
            .collect();
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut covered = 0.0;
        let mut end = f64::NEG_INFINITY;
        for (a, b) in spans {
            if a > end {
                covered += b - a;
                end = b;
            } else if b > end {
                covered += b - end;
                end = b;
            }
        }
        area += covered * (y1 - y0);
    }
    area
}

fn valid_parts(parts: &[(String, f64)]) -> bool {
    let mut hi = 1.0f64;
    let mut lo = 1.0f64;
    for (tag, m) in parts {
        if tag.is_empty() || !m.is_finite() || !(*m > 0.0) {
            return false;
        }
        hi = hi.max(*m);
        lo = lo.min(*m);
    }
    hi / lo <= MAX_PART_RATIO
}

fn tag_index_of(mesh: &EditMesh, name: &str) -> i32 {
    mesh.tag_names
        .iter()
        .position(|t| t == name)
        .map_or(-1, |i| i as i32)
}

fn group_of(mesh: &EditMesh, island: &Island, tags: Option<&[String]>) -> usize {
    let Some(tags) = tags else {
        return 0;
    };
    let mut best = tags.len();
    let mut most = 0usize;
    for (k, t) in tags.iter().enumerate() {
        let id = tag_index_of(mesh, t);
        if id < 0 {
            continue;
        }
        let mut count = 0usize;
        for &f in &island.faces {
            if mesh.has_tag(f, id) {
                count += 1;
            }
        }
        if count > most {
            most = count;
            best = k;
        }
    }
    best
}

fn part_of_faces(mesh: &EditMesh, faces: &[i32], ids: &[i32]) -> usize {
    let mut best = ids.len();
    let mut most = 0usize;
    for (k, &id) in ids.iter().enumerate() {
        if id < 0 {
            continue;
        }
        let mut count = 0usize;
        for &f in faces {
            if mesh.has_tag(f, id) {
                count += 1;
            }
        }
        if count > most {
            most = count;
            best = k;
        }
    }
    best
}

struct TilePlan {
    across: usize,
    down: usize,
    by: TileBy,
}

fn check_pack_params(params: &PackJobParams, inputs: usize) -> Result<(), BevelError> {
    if params.resolution < 16 || params.resolution > 16384 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "resolution is an integer in [16, 16384]".to_string(),
            detail_json: format!("{{\"resolution\":{}}}", params.resolution),
            hint: None,
        });
    }
    if params.padding * 4 >= params.resolution {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "padding is an integer texel count in [0, resolution / 4)".to_string(),
            detail_json: format!("{{\"padding\":{}}}", params.padding),
            hint: None,
        });
    }
    if let Some(ref g) = params.groups {
        if params.method != PackMethod::Raster || g.is_empty() {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "groups need method 'raster' and a tag list".to_string(),
                detail_json: format!(
                    "{{\"method\":\"{}\",\"groups\":{}}}",
                    if params.method == PackMethod::Raster {
                        "raster"
                    } else {
                        "skyline"
                    },
                    g.len()
                ),
                hint: None,
            });
        }
    }
    if let Some(ref prio) = params.priority {
        if params.method != PackMethod::Raster
            || !prio.iter().all(|(tag, v)| !tag.is_empty() && v.is_finite())
        {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "priority maps non-empty face tags to finite numbers and needs method 'raster'"
                    .to_string(),
                detail_json: format!(
                    "{{\"method\":\"{}\"}}",
                    if params.method == PackMethod::Raster {
                        "raster"
                    } else {
                        "skyline"
                    }
                ),
                hint: None,
            });
        }
    }
    if let Some(ref tiles) = params.tiles {
        let down = tiles.down.unwrap_or(1);
        let in_grid = |cell: [i32; 2]| {
            cell[0] >= 0
                && (cell[0] as usize) < tiles.across
                && cell[1] >= 0
                && (tiles.down.is_none() || (cell[1] as usize) < down)
        };
        if params.method != PackMethod::Raster
            || tiles.across < 1
            || down < 1
            || tiles.across.saturating_mul(down) > MAX_TILES
            || (tiles.by != TileBy::Fit && params.groups.is_none())
            || ((tiles.by == TileBy::Zone) != tiles.zones.is_some())
            || tiles
                .zones
                .as_ref()
                .is_some_and(|zs| !zs.iter().all(|(tag, c)| !tag.is_empty() && in_grid(*c)))
        {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: format!(
                    "tiles is {{ across >= 1, down >= 1, by: 'group' | 'zone' | 'fit' }} with at most {MAX_TILES} tiles, method 'raster', groups for group and zone, and zones (cells inside the grid) only for zone"
                ),
                detail_json: "{}".to_string(),
                hint: None,
            });
        }
    }
    if params.fill.is_some() && params.groups.is_none() {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "fill is 'proportional' or 'tight' and needs groups".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
    }
    if let Some(mt) = params.mirror_tolerance {
        if !(mt.is_finite() && mt >= 0.0) {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "mirrorTolerance is a finite number of at least 0".to_string(),
                detail_json: format!("{{\"mirrorTolerance\":{}}}", fmt_f64(mt)),
                hint: None,
            });
        }
    }
    if params.rotate_step != 90 && params.rotate_step != 45 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "rotate step is 90 or 45 degrees".to_string(),
            detail_json: format!("{{\"step\":{}}}", params.rotate_step),
            hint: None,
        });
    }
    if let Some(ref d) = params.density {
        let ok_target = d.target.is_none_or(|t| t.is_finite() && t > 0.0);
        let ok_tol = d.tolerance.is_finite()
            && d.tolerance >= 0.0
            && d.tolerance < 1.0
            && (d.target.is_some() || d.tolerance == 0.0);
        if !ok_target || !ok_tol {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "density is { target > 0 texels per meter, tolerance in [0, 1) } (tolerance needs a target)"
                    .to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            });
        }
        if let Some(ref parts) = d.parts {
            if !(params.normalize && valid_parts(parts)) {
                return Err(BevelError {
                    code: "model-invalid-argument",
                    message: format!(
                        "density parts are tag names with multipliers above 0 that, with the base 1, span at most {MAX_PART_RATIO}x, on normalized islands"
                    ),
                    detail_json: format!("{{\"normalize\":{}}}", params.normalize),
                    hint: Some(format!(
                        "give each tag a finite multiplier > 0 (1 = the base density) with largest / smallest (1 included) at most {MAX_PART_RATIO}; keep normalize on"
                    )),
                });
            }
        }
    }
    if inputs < 1 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "uv.pack takes at least one FXEM input".to_string(),
            detail_json: format!("{{\"inputs\":{inputs}}}"),
            hint: None,
        });
    }
    Ok(())
}

fn plan_tiles(params: &PackJobParams, all: &mut [PackIsland]) -> Result<Option<TilePlan>, BevelError> {
    let Some(ref tiles) = params.tiles else {
        return Ok(None);
    };
    let across = tiles.across;
    if tiles.by == TileBy::Fit {
        return Ok(Some(TilePlan {
            across,
            down: tiles.down.unwrap_or(1),
            by: TileBy::Fit,
        }));
    }
    let tags = params.groups.as_deref().unwrap_or(&[]);
    let zones: HashMap<&str, [i32; 2]> = tiles
        .zones
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|(k, v)| (k.as_str(), *v))
        .collect();
    for x in all.iter_mut() {
        if tiles.by == TileBy::Group {
            x.tile = Some(x.group);
        } else {
            let tag_str = tags.get(x.group).map_or("", String::as_str);
            let Some(&cell) = zones.get(tag_str) else {
                let tag_json = tags
                    .get(x.group)
                    .map_or_else(|| "null".to_string(), |t| json_escape(t));
                return Err(BevelError {
                    code: "model-precondition",
                    message: "every packed island belongs to a part listed in tiles.zones".to_string(),
                    detail_json: format!(
                        "{{\"reason\":\"tile-zone-unknown\",\"tag\":{tag_json},\"input\":{}}}",
                        x.input
                    ),
                    hint: Some(
                        "list the part tag in tiles.zones, or tag the faces of the island"
                            .to_string(),
                    ),
                });
            };
            x.tile = Some((cell[1] as usize) * across + (cell[0] as usize));
        }
    }
    for i in 0..all.len() {
        if let Some(leader_idx) = all[i].leader {
            if all[leader_idx].tile != all[i].tile {
                let tile_json = all[i]
                    .tile
                    .map_or_else(|| "null".to_string(), |t| t.to_string());
                return Err(BevelError {
                    code: "model-precondition",
                    message: "stacked islands lie in the same tile".to_string(),
                    detail_json: format!(
                        "{{\"reason\":\"tile-stack-conflict\",\"input\":{},\"tile\":{tile_json}}}",
                        all[i].input
                    ),
                    hint: Some(
                        "stack within one part: packs with tiles keep stacked islands in their leader tile; drop stack or give both parts one zone"
                            .to_string(),
                    ),
                });
            }
        }
    }
    let needed = all.iter().map(|x| x.tile.unwrap() + 1).max().unwrap_or(0);
    let down = tiles.down.unwrap_or_else(|| needed.div_ceil(across));
    if needed > across * down {
        return Err(BevelError {
            code: "model-precondition",
            message: format!("the {across} x {down} tile grid holds every part"),
            detail_json: format!(
                "{{\"reason\":\"tile-grid-small\",\"across\":{across},\"down\":{down},\"needed\":{needed}}}"
            ),
            hint: Some("raise tiles.across or tiles.down".to_string()),
        });
    }
    Ok(Some(TilePlan {
        across,
        down,
        by: tiles.by,
    }))
}

fn pack_with_optional_tight(
    meshes: &[&EditMesh],
    faces_opt: Option<&[i32]>,
    channel: CornerChannelKind,
    params: &PackJobParams,
    work: &mut WorkBudget,
) -> Result<PackCoreResult, BevelError> {
    check_pack_params(params, meshes.len())?;
    let base = pack_core(meshes, faces_opt, channel, params, work, false)?;
    if params.fill != Some(PackFill::Tight) {
        return Ok(base);
    }
    let mut part = work.slice((work.budget - work.units) * TIGHT_SHARE);
    let tight = pack_core(meshes, faces_opt, channel, params, &mut part, true);
    work.absorb(&part);
    if let Some(ref e) = work.failed {
        return Err(e.clone());
    }
    match tight {
        Ok(t_out) if t_out.texels_per_meter > base.texels_per_meter => {
            let mut out = t_out;
            out.work_spent = work.units;
            Ok(out)
        }
        _ => {
            let mut out = base;
            out.work_spent = work.units;
            Ok(out)
        }
    }
}

/// Pack UV islands of one or more meshes directly in-place on `channel` (zero FXEM round-trip).
pub fn run_pack_meshes_full(
    meshes: &mut [&mut EditMesh],
    faces_opt: Option<&[i32]>,
    channel: CornerChannelKind,
    params: &PackJobParams,
    work: &mut WorkBudget,
) -> Result<PackMeshOutput, BevelError> {
    let result = {
        let refs: Vec<&EditMesh> = meshes.iter().map(|m| &**m).collect();
        pack_with_optional_tight(&refs, faces_opt, channel, params, work)?
    };
    for (mesh, writes) in meshes.iter_mut().zip(result.writes.into_iter()) {
        for (h, uv) in writes {
            mesh.set_corner(channel, h, &[uv[0] as f32, uv[1] as f32]);
        }
    }
    Ok(PackMeshOutput {
        face_island: result.face_island,
        placements: result.placements,
        metrics_json: result.metrics_json,
        texels_per_meter: result.texels_per_meter,
        work_spent: result.work_spent,
    })
}

/// Pack UV islands of a single mesh directly in-place on `channel` (zero FXEM round-trip).
pub fn run_pack_mesh_full(
    mesh: &mut EditMesh,
    faces: Option<&[i32]>,
    channel: CornerChannelKind,
    params: &PackJobParams,
    work: &mut WorkBudget,
) -> Result<PackMeshOutput, BevelError> {
    run_pack_meshes_full(&mut [mesh], faces, channel, params, work)
}

pub fn run_pack_job_full(
    fxem_inputs: &[&[u8]],
    params: &PackJobParams,
    work: &mut WorkBudget,
) -> Result<PackJobOutput, BevelError> {
    check_pack_params(params, fxem_inputs.len())?;
    let mut meshes = Vec::with_capacity(fxem_inputs.len());
    for &bytes in fxem_inputs {
        meshes.push(decode_fxem(bytes)?);
    }
    let refs: Vec<&EditMesh> = meshes.iter().collect();
    let result = pack_with_optional_tight(&refs, None, CornerChannelKind::Uv0, params, work)?;
    let mut outputs = Vec::with_capacity(meshes.len());
    for (mesh, writes) in meshes.iter().zip(result.writes.iter()) {
        let mut by_half: HashMap<i32, Uv> = HashMap::with_capacity(writes.len());
        for &(h, uv) in writes {
            by_half.insert(h, uv);
        }
        outputs.push(encode_corner_uvs(mesh, |h| by_half[&h]));
    }
    Ok(PackJobOutput {
        outputs,
        face_island: result.face_island,
        placements: result.placements,
        metrics_json: result.metrics_json,
        texels_per_meter: result.texels_per_meter,
        work_spent: result.work_spent,
    })
}

fn format_precision(v: f64, sig: usize) -> String {
    if !v.is_finite() || v == 0.0 {
        return format!("{v}");
    }
    let exp = v.abs().log10().floor() as i32;
    let dec = (sig as i32) - 1 - exp;
    if dec >= 0 && exp >= -4 && exp < sig as i32 {
        format!("{:.*}", dec as usize, v)
    } else {
        format!("{:.*e}", sig.saturating_sub(1), v)
    }
}

fn pack_core(
    meshes: &[&EditMesh],
    faces_opt: Option<&[i32]>,
    channel: CornerChannelKind,
    params: &PackJobParams,
    work: &mut WorkBudget,
    tight: bool,
) -> Result<PackCoreResult, BevelError> {
    let resolution = params.resolution;
    let padding = params.padding;
    let rotate = params.rotate;
    let normalize = params.normalize;
    let method = params.method;

    let mut face_islands: Vec<Vec<i32>> = Vec::with_capacity(meshes.len());
    struct RawItem {
        input: usize,
        island: Island,
        uv: Vec<Uv>,
        multiplier: f64,
    }
    let mut raw: Vec<RawItem> = Vec::new();
    let parts = params.density.as_ref().and_then(|d| d.parts.as_deref());

    let mut levels: Vec<f64> = vec![0.0];
    if let Some(ref prio) = params.priority {
        for &(_, v) in prio {
            if !levels.contains(&v) {
                levels.push(v);
            }
        }
        levels.sort_by(|a, b| b.total_cmp(a));
    }
    let prio_tags: Option<Vec<String>> = params
        .priority
        .as_ref()
        .map(|p| p.iter().map(|(t, _)| t.clone()).collect());

    for (input, &mesh) in meshes.iter().enumerate() {
        let local_faces = if meshes.len() == 1 { faces_opt } else { None };
        let found = channel_islands_faces(mesh, channel, local_faces, work)?;
        let part_ids: Vec<i32> = parts.map_or_else(Vec::new, |ps| {
            ps.iter().map(|(t, _)| tag_index_of(mesh, t)).collect()
        });
        for island in found.islands.into_iter() {
            let mut uv = vec![[0.0, 0.0]; island.vertex_of.len()];
            for (&h, &k) in &island.element {
                let v = mesh.corner(channel, h).unwrap();
                uv[k] = [v[0] as f64, v[1] as f64];
            }
            let multiplier = match parts {
                None => 1.0,
                Some(ps) => {
                    let p_idx = part_of_faces(mesh, &island.faces, &part_ids);
                    ps.get(p_idx).map_or(1.0, |x| x.1)
                }
            };
            raw.push(RawItem {
                input,
                island,
                uv,
                multiplier,
            });
        }
        face_islands.push(found.face_island);
    }

    let mut mean = 1.0;
    if !normalize && params.density.is_some() {
        let mut a3 = 0.0;
        let mut au = 0.0;
        for r in &raw {
            let facts = metrics_of(&samples_of(&meshes[r.input], &r.island, &r.uv));
            a3 += facts.area3d;
            au += facts.area_uv;
        }
        if a3 > 0.0 && au > 0.0 {
            mean = (a3 / au).sqrt();
        }
    }

    let mut all: Vec<PackIsland> = Vec::with_capacity(raw.len());
    for (id, mut r) in raw.into_iter().enumerate() {
        let mesh = &meshes[r.input];
        if normalize {
            let facts = metrics_of(&samples_of(mesh, &r.island, &r.uv));
            if facts.area_uv > 0.0 && facts.area3d > 0.0 {
                let k = (facts.area3d / facts.area_uv).sqrt() * r.multiplier;
                for p in &mut r.uv {
                    p[0] *= k;
                    p[1] *= k;
                }
            }
        } else if mean != 1.0 {
            for p in &mut r.uv {
                p[0] *= mean;
                p[1] *= mean;
            }
        }
        if rotate {
            let up = if params.orient == PackOrient::WorldUp {
                Some(world_up(mesh, &r.island, &r.uv))
            } else {
                None
            };
            if let Some((dir, _strength)) = up.filter(|&(_, s)| s >= UP_STRENGTH) {
                rotate_into(&mut r.uv, dir);
                rotate_into(&mut r.uv, [0.0, -1.0]);
            } else {
                let d = match params.orient {
                    PackOrient::Minimal => orientation(&r.uv),
                    _ => straight_orientation(mesh, &r.island, &r.uv),
                };
                rotate_into(&mut r.uv, d);
                let [bx0, by0, bx1, by1] = bounds_of(&r.uv);
                if by1 - by0 > bx1 - bx0 {
                    rotate_into(&mut r.uv, [0.0, 1.0]);
                }
            }
        }
        let [x0, y0, _, _] = bounds_of(&r.uv);
        for p in &mut r.uv {
            p[0] -= x0;
            p[1] -= y0;
        }
        let [_, _, x1, y1] = bounds_of(&r.uv);
        let group = group_of(mesh, &r.island, params.groups.as_deref());
        let rank = match (&params.priority, &prio_tags) {
            (Some(prio), Some(ptags)) => {
                let at = group_of(mesh, &r.island, Some(ptags));
                let val = if at < prio.len() { prio[at].1 } else { 0.0 };
                levels.iter().position(|&v| v == val).unwrap_or(0)
            }
            _ => 0,
        };
        all.push(PackIsland {
            id,
            input: r.input,
            island: r.island,
            uv: r.uv,
            size: [x1, y1],
            group,
            rank,
            tile: None,
            leader: None,
            via: None,
        });
    }

    let mut mirror_unpaired = 0usize;
    if params.stack == PackStack::Mirrored {
        let tol = params.mirror_tolerance.unwrap_or(1e-5);
        for (input, mesh) in meshes.iter().enumerate() {
            let pairs = compute_mirror_pairs(mesh, &mesh.faces(), tol);
            mirror_unpaired += pairs.unpaired_count;
            let mut by_face: HashMap<i32, usize> = HashMap::new();
            for (i, x) in all.iter().enumerate() {
                if x.input != input {
                    continue;
                }
                for &f in &x.island.faces {
                    by_face.insert(f, i);
                }
            }
            for i in 0..all.len() {
                if all[i].input != input || all[i].leader.is_some() {
                    continue;
                }
                if let Some((leader_idx, map)) =
                    mirror_via(mesh, &pairs, &all[i].island, &by_face, &all)
                {
                    if leader_idx != i {
                        all[i].leader = Some(leader_idx);
                        all[i].via = Some(map);
                    }
                }
            }
        }
    }
    if params.stack != PackStack::None {
        let mut buckets: HashMap<(usize, usize), Vec<usize>> = HashMap::new();
        for i in 0..all.len() {
            if all[i].via.is_some() {
                continue;
            }
            let key = (all[i].island.vertex_of.len(), all[i].island.triangles.len());
            let list = buckets.entry(key).or_default();
            if let Some(&leader_idx) = list.iter().find(|&&j| congruent(&all[j], &all[i])) {
                all[i].leader = Some(leader_idx);
            } else {
                list.push(i);
            }
        }
        for i in 0..all.len() {
            if all[i].via.is_none() {
                continue;
            }
            let mut cur = all[i].leader.unwrap();
            while let Some(next) = all[cur].leader {
                cur = next;
            }
            all[i].leader = Some(cur);
        }
    }

    let leader_indices: Vec<usize> = (0..all.len()).filter(|&i| all[i].leader.is_none()).collect();
    let footprint: f64 = leader_indices
        .iter()
        .map(|&i| all[i].size[0] * all[i].size[1])
        .sum();
    if !(footprint > 0.0) {
        return Err(BevelError {
            code: "model-degenerate",
            message: "the islands cover a positive UV area".to_string(),
            detail_json: format!("{{\"islands\":{}}}", all.len()),
            hint: None,
        });
    }

    let tile_plan = if method == PackMethod::Raster {
        plan_tiles(params, &mut all)?
    } else {
        None
    };
    let tile_cells = tile_plan.as_ref().map_or(1, |tp| tp.across * tp.down);
    let leaders: Vec<&PackIsland> = leader_indices.iter().map(|&i| &all[i]).collect();

    let turns = rotate && params.orient != PackOrient::WorldUp;
    let angles: Vec<usize> = if !turns {
        vec![0]
    } else if params.rotate_step == 45 {
        vec![0, 45, 90, 135, 180, 225, 270, 315]
    } else {
        vec![0, 90, 180, 270]
    };

    let skyline_at = |scale: f64, work: &mut WorkBudget| -> Result<Option<Vec<UvPlacement>>, BevelError> {
        let mut rects: Vec<Rect> = leaders
            .iter()
            .enumerate()
            .map(|(island, x)| Rect {
                island,
                width: ((x.size[0] * scale).ceil() as usize) + padding,
                height: ((x.size[1] * scale).ceil() as usize) + padding,
            })
            .collect();
        rects.sort_by(|a, b| {
            b.height
                .cmp(&a.height)
                .then_with(|| b.width.cmp(&a.width))
                .then_with(|| a.island.cmp(&b.island))
        });
        skyline(&rects, resolution, turns, work)
    };

    let pack_set = |set: &[&PackIsland],
                    scale_of: &dyn Fn(&PackIsland) -> f64,
                    work: &mut WorkBudget|
     -> Result<Option<Vec<UvPlacement>>, BevelError> {
        if params.groups.is_none() {
            let mut cache = HashMap::new();
            raster_pack(set, scale_of, resolution, padding, &angles, work, None, &mut cache)
        } else {
            regular_pack(set, scale_of, resolution, padding, &angles, work, tight)
        }
    };

    let tile_at = |t: usize, placed: Vec<UvPlacement>| -> Vec<UvPlacement> {
        let tp = tile_plan.as_ref().unwrap();
        let dx = ((t % tp.across) * resolution) as f64;
        let dy = ((t / tp.across) * resolution) as f64;
        placed
            .into_iter()
            .map(|mut p| {
                p.x += dx;
                p.y += dy;
                p.tile = Some(t);
                p
            })
            .collect()
    };

    let mut failed_tile: Option<usize> = None;
    let attempt_with = |scale_of: &dyn Fn(&PackIsland) -> f64,
                        work: &mut WorkBudget,
                        failed_tile: &mut Option<usize>|
     -> Result<Option<Vec<UvPlacement>>, BevelError> {
        let Some(ref tp) = tile_plan else {
            return pack_set(&leaders, scale_of, work);
        };
        let mut out: Vec<Option<UvPlacement>> = vec![None; leaders.len()];
        *failed_tile = None;
        if tp.by != TileBy::Fit {
            let mut by_tile: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
            for (i, x) in leaders.iter().enumerate() {
                by_tile.entry(x.tile.unwrap()).or_default().push(i);
            }
            for (t, members) in by_tile {
                let sub: Vec<&PackIsland> = members.iter().map(|&i| leaders[i]).collect();
                let Some(placed) = pack_set(&sub, scale_of, work)? else {
                    *failed_tile = Some(t);
                    return Ok(None);
                };
                for (k, p) in tile_at(t, placed).into_iter().enumerate() {
                    out[members[k]] = Some(p);
                }
            }
            return Ok(Some(out.into_iter().map(|p| p.unwrap()).collect()));
        }
        let mut rest: Vec<usize> = (0..leaders.len()).collect();
        rest.sort_by(|&a, &b| {
            let xa = leaders[a];
            let xb = leaders[b];
            let sa = scale_of(xa);
            let sb = scale_of(xb);
            let ta = (xa.size[0] * sa) * (xa.size[1] * sa);
            let tb = (xb.size[0] * sb) * (xb.size[1] * sb);
            xa.rank
                .cmp(&xb.rank)
                .then_with(|| tb.total_cmp(&ta))
                .then_with(|| a.cmp(&b))
        });
        let mut t = 0usize;
        while !rest.is_empty() {
            if t >= tile_cells {
                *failed_tile = Some(t);
                return Ok(None);
            }
            let sub_all: Vec<&PackIsland> = rest.iter().map(|&i| leaders[i]).collect();
            let mut take = rest.len();
            let mut placed = pack_set(&sub_all, scale_of, work)?;
            if placed.is_none() {
                let mut lo = 0usize;
                let mut hi = rest.len() - 1;
                while lo < hi {
                    let mid = (lo + hi + 1) >> 1;
                    let sub_m: Vec<&PackIsland> = rest[..mid].iter().map(|&i| leaders[i]).collect();
                    if let Some(tried) = pack_set(&sub_m, scale_of, work)? {
                        lo = mid;
                        placed = Some(tried);
                    } else {
                        hi = mid - 1;
                    }
                }
                if placed.is_none() {
                    let sub_1 = [leaders[rest[0]]];
                    let Some(single) = pack_set(&sub_1, scale_of, work)? else {
                        *failed_tile = Some(t);
                        return Ok(None);
                    };
                    placed = Some(single);
                    lo = 1;
                }
                take = lo;
            }
            for (k, p) in tile_at(t, placed.unwrap()).into_iter().enumerate() {
                out[rest[k]] = Some(p);
            }
            rest = rest[take..].to_vec();
            t += 1;
        }
        Ok(Some(out.into_iter().map(|p| p.unwrap()).collect()))
    };

    let pinned = if params.priority.is_some() && levels.len() > 1 {
        params.density.as_ref().and_then(|d| d.target)
    } else {
        None
    };

    let attempt = |sc: f64,
                   work: &mut WorkBudget,
                   failed_tile: &mut Option<usize>|
     -> Result<Option<Vec<UvPlacement>>, BevelError> {
        if method == PackMethod::Raster {
            let f = |x: &PackIsland| {
                if let Some(p) = pinned {
                    if x.rank == 0 {
                        return p;
                    }
                }
                sc
            };
            attempt_with(&f, work, failed_tile)
        } else {
            skyline_at(sc, work)
        }
    };

    let mut scale: f64;
    let mut placements: Vec<UvPlacement>;

    if let Some(target) = params.density.as_ref().and_then(|d| d.target) {
        let d = params.density.as_ref().unwrap();
        let high = target;
        let low = high * (1.0 - d.tolerance);
        scale = high;
        if let Some(fitted) = attempt(high, work, &mut failed_tile)? {
            placements = fitted;
        } else {
            let floor = attempt(low, work, &mut failed_tile)?;
            let Some(mut best_fit) = floor else {
                let floor_tile = failed_tile;
                let fits = |at: f64, work: &mut WorkBudget| -> bool {
                    let res = if method == PackMethod::Raster {
                        let mut dummy = None;
                        attempt_with(&|_| at, work, &mut dummy)
                    } else {
                        skyline_at(at, work)
                    };
                    matches!(res, Ok(Some(_)))
                };
                let mut fit = low * 0.5;
                for _ in 0..30 {
                    if fits(fit, work) {
                        break;
                    }
                    fit *= 0.5;
                }
                let mut achievable = 0.0;
                if fits(fit, work) {
                    let mut a = fit;
                    let mut b = fit * 2.0;
                    for _ in 0..RASTER_STEPS {
                        let mid = (a + b) * 0.5;
                        if fits(mid, work) {
                            a = mid;
                        } else {
                            b = mid;
                        }
                    }
                    achievable = a;
                }
                let tile_part = floor_tile.map_or_else(String::new, |t| format!(",\"tile\":{t}"));
                return Err(BevelError {
                    code: "model-precondition",
                    message: format!(
                        "the {} islands fit a {resolution} texel atlas at {} texels per meter or more",
                        all.len(),
                        format_precision(low, 4)
                    ),
                    detail_json: format!(
                        "{{\"islands\":{},\"resolution\":{resolution},\"padding\":{padding},\"target\":{},\"tolerance\":{},\"achievable\":{}{tile_part}}}",
                        all.len(),
                        fmt_f64(target),
                        fmt_f64(d.tolerance),
                        fmt_f64(achievable)
                    ),
                    hint: Some(format!(
                        "raise the resolution, lower the target (about {} texels per meter fits) or the padding, or split the atlas",
                        format_precision(achievable, 3)
                    )),
                });
            };
            scale = low;
            let mut a = low;
            let mut b = high;
            for _ in 0..RASTER_STEPS {
                let mid = (a + b) * 0.5;
                if let Some(tried) = attempt(mid, work, &mut failed_tile)? {
                    a = mid;
                    scale = mid;
                    best_fit = tried;
                } else {
                    b = mid;
                }
            }
            placements = best_fit;
        }
    } else {
        let mut high = (resolution as f64) / footprint.sqrt();
        let mut low = high;
        let mut fitted = skyline_at(low, work)?;
        for _ in 0..30 {
            if fitted.is_some() {
                break;
            }
            high = low;
            low *= 0.5;
            fitted = skyline_at(low, work)?;
        }
        let Some(mut best_fit) = fitted else {
            return Err(BevelError {
                code: "model-precondition",
                message: format!(
                    "the {} islands fit a {resolution} texel atlas with {padding} texel padding",
                    all.len()
                ),
                detail_json: format!(
                    "{{\"islands\":{},\"resolution\":{resolution},\"padding\":{padding}}}",
                    all.len()
                ),
                hint: Some(
                    "raise the resolution, lower the padding or merge islands (fewer seams)"
                        .to_string(),
                ),
            });
        };
        scale = low;
        for _ in 0..SCALE_STEPS {
            if !(high > low) {
                break;
            }
            let mid = (low + high) * 0.5;
            if let Some(tried) = skyline_at(mid, work)? {
                low = mid;
                scale = mid;
                best_fit = tried;
            } else {
                high = mid;
            }
        }
        placements = best_fit;
        if method == PackMethod::Raster {
            let mut area = 0.0;
            for &x in &leaders {
                area += metrics_of(&samples_of(&meshes[x.input], &x.island, &x.uv))
                    .area_uv
                    .abs();
            }
            let mut a = scale;
            let mut b = scale.max(((resolution as f64) * (tile_cells as f64).sqrt()) / area.sqrt());
            let steps = RASTER_STEPS + if tile_plan.is_some() { TILE_EXTRA_STEPS } else { 0 };
            if let Some(base) = attempt(a, work, &mut failed_tile)? {
                placements = base;
            } else {
                b = a;
                a *= 0.5;
                let Some(lower) = attempt(a, work, &mut failed_tile)? else {
                    let tile_part =
                        failed_tile.map_or_else(String::new, |t| format!(",\"tile\":{t}"));
                    return Err(BevelError {
                        code: "model-precondition",
                        message: format!("the {} islands rasterize into the atlas", all.len()),
                        detail_json: format!(
                            "{{\"islands\":{},\"resolution\":{resolution},\"padding\":{padding}{tile_part}}}",
                            all.len()
                        ),
                        hint: None,
                    });
                };
                placements = lower;
                scale = a;
            }
            for _ in 0..steps {
                if !(b > a * (1.0 + 1e-4)) {
                    break;
                }
                let mid = (a + b) * 0.5;
                if let Some(tried) = attempt(mid, work, &mut failed_tile)? {
                    a = mid;
                    scale = mid;
                    placements = tried;
                } else {
                    b = mid;
                }
            }
        }
    }

    let half = (padding as f64) * 0.5;
    let res_f = resolution as f64;
    let mut final_uv: Vec<Option<Vec<Uv>>> = vec![None; all.len()];
    for (i, &li) in leader_indices.iter().enumerate() {
        let x = &all[li];
        let at = &placements[i];
        let mut texels: Vec<Uv> = if method == PackMethod::Raster {
            let k = if let Some(p) = pinned {
                if x.rank == 0 {
                    p
                } else {
                    scale
                }
            } else {
                scale
            };
            turned_points(&x.uv, at.angle.unwrap_or(0))
                .into_iter()
                .map(|[a, b]| [at.x + a * k, at.y + b * k])
                .collect()
        } else {
            let height = x.size[1];
            x.uv.iter()
                .map(|&[a, b]| {
                    let [px, py] = if at.turned { [height - b, a] } else { [a, b] };
                    [at.x + half + px * scale, at.y + half + py * scale]
                })
                .collect()
        };
        if params.snap {
            snap_to_texels(&mut texels);
        }
        final_uv[li] = Some(
            texels
                .into_iter()
                .map(|[a, b]| [a / res_f, b / res_f])
                .collect(),
        );
    }
    for i in 0..all.len() {
        let Some(leader_idx) = all[i].leader else {
            continue;
        };
        let shared = final_uv[leader_idx].as_ref().unwrap();
        let copied = match all[i].via {
            None => shared.clone(),
            Some(ref via) => via.iter().map(|&k| shared[k]).collect(),
        };
        final_uv[i] = Some(copied);
    }

    let mut writes: Vec<Vec<(i32, Uv)>> = Vec::with_capacity(meshes.len());
    let mut samples: Vec<TriangleSample> = Vec::new();
    for (input, &mesh) in meshes.iter().enumerate() {
        let mut mesh_writes = Vec::new();
        for (i, x) in all.iter().enumerate() {
            if x.input != input {
                continue;
            }
            let uv = final_uv[i].as_ref().unwrap();
            for (&h, &k) in &x.island.element {
                mesh_writes.push((h, uv[k]));
            }
            if x.leader.is_none() {
                samples.extend(samples_of(mesh, &x.island, uv));
            }
        }
        writes.push(mesh_writes);
    }

    let mut coverage = 0.0;
    let mut area3d = 0.0;
    for s in &samples {
        coverage += s.area_uv.abs();
        area3d += s.area3d;
    }
    let mut leader_pos: HashMap<usize, usize> = HashMap::new();
    for (i, &li) in leader_indices.iter().enumerate() {
        leader_pos.insert(li, i);
    }
    let all_placements: Vec<UvPlacement> = all
        .iter()
        .enumerate()
        .map(|(i, x)| match x.leader {
            None => placements[leader_pos[&i]].clone(),
            Some(l_idx) => {
                let mut p = placements[leader_pos[&l_idx]].clone();
                p.leader = Some(l_idx);
                p.mirrored = x.via.is_some();
                p
            }
        })
        .collect();

    let mut per_tile: Vec<f64> = Vec::new();
    let mut used = 0.0;
    if method != PackMethod::Raster {
        used = placements.iter().map(|p| p.width * p.height).sum();
    } else if tile_plan.is_none() {
        used = rect_union_area(&placements, res_f);
    } else {
        let tp = tile_plan.as_ref().unwrap();
        for t in 0..tile_cells {
            let dx = ((t % tp.across) * resolution) as f64;
            let dy = ((t / tp.across) * resolution) as f64;
            let mine: Vec<UvPlacement> = placements
                .iter()
                .filter(|p| p.tile == Some(t))
                .map(|p| {
                    let mut c = p.clone();
                    c.x -= dx;
                    c.y -= dy;
                    c
                })
                .collect();
            let area = rect_union_area(&mine, res_f);
            used += area;
            if !mine.is_empty() {
                per_tile.push(area / (res_f * res_f));
            }
        }
    }

    let stacked = all.len() - leader_indices.len();
    let mirrored = all.iter().filter(|x| x.via.is_some()).count();
    let texels_saved: f64 = all
        .iter()
        .filter_map(|x| x.leader)
        .map(|li| all[li].size[0] * all[li].size[1] * scale * scale)
        .fold(0.0, |acc, v| acc + v);
    let texels_per_meter = if area3d > 0.0 {
        res_f * (coverage / area3d).sqrt()
    } else {
        0.0
    };
    let rect_util = used / (res_f * res_f * (if per_tile.is_empty() { 1.0 } else { per_tile.len() as f64 }));
    let turned_count = placements.iter().filter(|p| p.turned).count();
    let disp = density_dispersion(&samples);

    let mut m_entries = vec![
        format!("\"islands\":{}", all.len()),
        format!("\"stacked\":{stacked}"),
        format!("\"mirrored\":{mirrored}"),
        format!("\"mirrorUnpaired\":{mirror_unpaired}"),
        format!("\"texelsSaved\":{}", fmt_f64(texels_saved)),
        format!("\"inputs\":{}", meshes.len()),
        format!("\"raster\":{}", if method == PackMethod::Raster { 1 } else { 0 }),
        format!("\"resolution\":{resolution}"),
        format!("\"padding\":{padding}"),
        format!("\"texelsPerUnit\":{}", fmt_f64(scale)),
        format!("\"texelsPerMeter\":{}", fmt_f64(texels_per_meter)),
        format!("\"coverage\":{}", fmt_f64(coverage)),
        format!("\"rectUtilization\":{}", fmt_f64(rect_util)),
        format!("\"turned\":{turned_count}"),
        format!("\"texelDensityDispersion\":{}", fmt_f64(disp)),
    ];
    if tile_plan.is_some() {
        let tmin = per_tile.iter().copied().fold(f64::INFINITY, f64::min);
        let tmax = per_tile.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        m_entries.push(format!("\"tiles\":{}", per_tile.len()));
        m_entries.push(format!("\"tileUtilizationMin\":{}", fmt_f64(tmin)));
        m_entries.push(format!("\"tileUtilizationMax\":{}", fmt_f64(tmax)));
    }
    let metrics_json = format!("{{{}}}", m_entries.join(","));

    Ok(PackCoreResult {
        writes,
        face_island: face_islands.into_iter().next().unwrap_or_default(),
        placements: all_placements,
        metrics_json,
        texels_per_meter,
        work_spent: work.units,
    })
}

//! Deterministic triangulation shared by mesh edits and asset preparation.

use std::cmp::Ordering;
use std::collections::HashMap;

use super::geom::{cross, dot, newell, normalize, sub, Vec3};

type Point = [f64; 2];
type Triangle = [usize; 3];

// A corner this straight can collapse when the output is rounded to f32.
const SLIVER: f64 = 1e-6;
const F32_SAFE_STEPS: f64 = 64.0 * f32::EPSILON as f64;
const ROUND_OFF: f64 = f64::EPSILON / 2.0;
const CCW_ERROR: f64 = (3.0 + 16.0 * ROUND_OFF) * ROUND_OFF;

// Products of finite f64 coordinates use at most 4196 bits on the common 2^-2148
// grid. Leave room for all six terms of the determinant.
const LIMBS: usize = 66;

fn dyadic(value: f64) -> (u64, i32, bool) {
    let bits = value.to_bits();
    let fraction = bits & ((1 << 52) - 1);
    let exponent = ((bits >> 52) & 0x7ff) as i32;
    let negative = bits >> 63 != 0;
    if exponent == 0 {
        (fraction, -1074, negative)
    } else {
        (fraction | (1 << 52), exponent - 1075, negative)
    }
}

fn add_word(words: &mut [u64; LIMBS], mut index: usize, mut word: u64) {
    while word != 0 {
        let (sum, carry) = words[index].overflowing_add(word);
        words[index] = sum;
        index += 1;
        word = u64::from(carry);
    }
}

fn exact_turn(a: Point, b: Point, c: Point) -> Ordering {
    let mut positive = [0u64; LIMBS];
    let mut negative = [0u64; LIMBS];
    for (p, q, negate) in [
        (a[0], b[1], false),
        (b[0], c[1], false),
        (c[0], a[1], false),
        (a[1], b[0], true),
        (b[1], c[0], true),
        (c[1], a[0], true),
    ] {
        let (p, pe, ps) = dyadic(p);
        let (q, qe, qs) = dyadic(q);
        let product = u128::from(p) * u128::from(q);
        if product == 0 {
            continue;
        }
        let shift = (pe + qe + 2148) as usize;
        let index = shift / 64;
        let bit = shift % 64;
        let lo = product as u64;
        let hi = (product >> 64) as u64;
        let words = if ps ^ qs ^ negate {
            &mut negative
        } else {
            &mut positive
        };
        add_word(words, index, lo << bit);
        if bit == 0 {
            add_word(words, index + 1, hi);
        } else {
            add_word(words, index + 1, (lo >> (64 - bit)) | (hi << bit));
            add_word(words, index + 2, hi >> (64 - bit));
        }
    }
    positive.iter().rev().cmp(negative.iter().rev())
}

pub fn orient2(a: Point, b: Point, c: Point) -> f64 {
    let left = (a[0] - c[0]) * (b[1] - c[1]);
    let right = (a[1] - c[1]) * (b[0] - c[0]);
    let determinant = left - right;
    if determinant.abs() > CCW_ERROR * (left.abs() + right.abs()) {
        return determinant;
    }
    if a == b || b == c || a == c || (0..2).any(|k| a[k] == c[k] && b[k] == c[k]) {
        return 0.0;
    }
    let magnitude = determinant.abs().max(f64::from_bits(1));
    match exact_turn(a, b, c) {
        Ordering::Equal => 0.0,
        Ordering::Greater => magnitude,
        Ordering::Less => -magnitude,
    }
}

/// Triangulate a loop using a precision-safe convex fan or quality-ranked ear clipping.
pub fn triangulate_loop(points: &[Vec3]) -> Option<Vec<usize>> {
    if points.len() < 3 || points.iter().flatten().any(|value| !value.is_finite()) {
        return None;
    }
    if points.len() == 3 {
        return Some(vec![0, 1, 2]);
    }
    let normal = newell(points);
    if normal.iter().any(|value| !value.is_finite()) {
        return None;
    }
    let [x, y, z] = normal.map(f64::abs);
    let drop = if x >= y && x >= z {
        0
    } else if y >= z {
        1
    } else {
        2
    };
    let (mut u, mut v) = ((drop + 1) % 3, (drop + 2) % 3);
    if normal[drop] < 0.0 {
        std::mem::swap(&mut u, &mut v);
    }
    let safe = F32_SAFE_STEPS
        * points
            .iter()
            .flatten()
            .map(|value| value.abs())
            .fold(0.0, f64::max);
    let dropped = project(points, |p| [p[u], p[v]], safe)?;
    if dropped.chunks_exact(3).all(|triangle| {
        let a = points[triangle[0]];
        let b = points[triangle[1]];
        let c = points[triangle[2]];
        dot(cross(sub(b, a), sub(c, a)), normal) > 0.0
    }) {
        return Some(dropped);
    }

    // A twisted loop can reverse an ear in a dropped-axis projection.
    let axis = if x <= y && x <= z {
        [1.0, 0.0, 0.0]
    } else if y <= z {
        [0.0, 1.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    let e1 = normalize(cross(normal, axis));
    let e2 = normalize(cross(normal, e1));
    project(points, |p| [dot(p, e1), dot(p, e2)], safe).or(Some(dropped))
}

fn project(points: &[Vec3], project: impl Fn(Vec3) -> Point, safe: f64) -> Option<Vec<usize>> {
    if let Ok(quad) = <&[Vec3; 4]>::try_from(points) {
        triangulate_projected(&quad.map(project), safe)
    } else {
        let projected: Vec<_> = points.iter().copied().map(project).collect();
        triangulate_projected(&projected, safe)
    }
}

fn distance_squared(a: Point, b: Point) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    dx * dx + dy * dy
}

fn quality(points: &[Point], [a, b, c]: Triangle) -> f64 {
    let (a, b, c) = (points[a], points[b], points[c]);
    let span = distance_squared(a, b) + distance_squared(b, c) + distance_squared(c, a);
    if span == 0.0 {
        0.0
    } else {
        orient2(a, b, c) / span
    }
}

fn triangulate_projected(points: &[Point], safe: f64) -> Option<Vec<usize>> {
    if points.iter().flatten().any(|value| !value.is_finite()) {
        return None;
    }
    let n = points.len();
    if (0..n).all(|i| quality(points, [i, (i + 1) % n, (i + 2) % n]) > SLIVER) {
        let height = |a, b, c| {
            let (a, b, c) = (points[a], points[b], points[c]);
            let longest = distance_squared(a, b)
                .sqrt()
                .max(distance_squared(b, c).sqrt())
                .max(distance_squared(c, a).sqrt());
            if longest == 0.0 {
                0.0
            } else {
                orient2(a, b, c) / longest
            }
        };
        let thinnest = |apex| {
            (1..n - 1)
                .map(|i| height(apex, (apex + i) % n, (apex + i + 1) % n))
                .fold(f64::INFINITY, f64::min)
        };
        let mut apex = 0;
        let mut best = thinnest(0);
        if best < safe {
            for k in 1..n {
                let height = thinnest(k);
                if height > best {
                    best = height;
                    apex = k;
                }
            }
        }
        return Some(
            (1..n - 1)
                .flat_map(|i| [apex, (apex + i) % n, (apex + i + 1) % n])
                .collect(),
        );
    }

    let mut ears = Ears::new(points);
    let mut triangles = Vec::with_capacity(n - 2);
    for _ in 3..n {
        triangles.push(ears.clip()?);
    }
    let first = ears.alive.iter().position(|&alive| alive)?;
    triangles.push([first, ears.next[first], ears.next[ears.next[first]]]);
    repair_flat_triangles(points, &mut triangles);
    Some(triangles.into_iter().flatten().collect())
}

struct Grid {
    min: Point,
    step: Point,
    side: usize,
    cells: Vec<Vec<usize>>,
}

impl Grid {
    fn new(points: &[Point]) -> Self {
        let mut min = [f64::INFINITY; 2];
        let mut max = [f64::NEG_INFINITY; 2];
        for p in points {
            for k in 0..2 {
                min[k] = min[k].min(p[k]);
                max[k] = max[k].max(p[k]);
            }
        }
        let side = (points.len() as f64).sqrt().ceil() as usize;
        let step = std::array::from_fn(|k| {
            let step = (max[k] - min[k]) / side as f64;
            if step == 0.0 {
                1.0
            } else {
                step
            }
        });
        let mut grid = Self {
            min,
            step,
            side,
            cells: vec![Vec::new(); side * side],
        };
        for (i, p) in points.iter().enumerate() {
            let cell = grid.cell(p[0], 0) + side * grid.cell(p[1], 1);
            grid.cells[cell].push(i);
        }
        grid
    }

    fn cell(&self, x: f64, axis: usize) -> usize {
        (((x - self.min[axis]) / self.step[axis]).floor() as usize).min(self.side - 1)
    }
}

struct Ears<'a> {
    points: &'a [Point],
    grid: Grid,
    prev: Vec<usize>,
    next: Vec<usize>,
    alive: Vec<bool>,
    blocking: Vec<bool>,
    score: Vec<f64>,
    closed_by: Vec<Vec<usize>>,
}

impl<'a> Ears<'a> {
    fn new(points: &'a [Point]) -> Self {
        let n = points.len();
        let mut ring = Self {
            points,
            grid: Grid::new(points),
            prev: (0..n).map(|i| (i + n - 1) % n).collect(),
            next: (0..n).map(|i| (i + 1) % n).collect(),
            alive: vec![true; n],
            blocking: vec![false; n],
            score: vec![f64::NEG_INFINITY; n],
            closed_by: vec![Vec::new(); n],
        };
        for i in 0..n {
            ring.classify(i);
        }
        for i in 0..n {
            ring.rescore(i);
        }
        ring
    }

    fn turn(&self, a: usize, b: usize, c: usize) -> f64 {
        orient2(self.points[a], self.points[b], self.points[c])
    }

    fn classify(&mut self, corner: usize) {
        let (a, c) = (self.prev[corner], self.next[corner]);
        self.blocking[corner] =
            self.turn(a, corner, c) <= 0.0 || quality(self.points, [a, corner, c]) <= SLIVER;
    }

    fn blocker(&self, a: usize, b: usize, c: usize) -> Option<usize> {
        let (p, q, r) = (self.points[a], self.points[b], self.points[c]);
        let mut found = None;
        let min = |axis: usize| self.grid.cell(p[axis].min(q[axis]).min(r[axis]), axis);
        let max = |axis: usize| self.grid.cell(p[axis].max(q[axis]).max(r[axis]), axis);
        for y in min(1)..=max(1) {
            for x in min(0)..=max(0) {
                for &i in &self.grid.cells[y * self.grid.side + x] {
                    if i == a || i == b || i == c || !self.alive[i] || !self.blocking[i] {
                        continue;
                    }
                    if found.is_none_or(|previous| i < previous)
                        && self.turn(a, b, i) >= 0.0
                        && self.turn(b, c, i) >= 0.0
                        && self.turn(c, a, i) >= 0.0
                    {
                        found = Some(i);
                    }
                }
            }
        }
        found
    }

    fn rescore(&mut self, b: usize) {
        let (a, c) = (self.prev[b], self.next[b]);
        self.score[b] = f64::NEG_INFINITY;
        if self.turn(a, b, c) <= 0.0 {
            return;
        }
        if let Some(blocker) = self.blocker(a, b, c) {
            self.closed_by[blocker].push(b);
            return;
        }
        self.score[b] = quality(self.points, [a, b, c])
            .min(quality(self.points, [self.prev[a], a, c]).abs())
            .min(quality(self.points, [a, c, self.next[c]]).abs());
    }

    fn reopen(&mut self, corner: usize) {
        for i in std::mem::take(&mut self.closed_by[corner]) {
            if self.alive[i] {
                self.rescore(i);
            }
        }
    }

    fn clip(&mut self) -> Option<Triangle> {
        let mut best = None;
        for (i, &score) in self.score.iter().enumerate() {
            if self.alive[i]
                && score != f64::NEG_INFINITY
                && best.is_none_or(|b| score > self.score[b])
            {
                best = Some(i);
            }
        }
        let b = best?;
        let (a, c) = (self.prev[b], self.next[b]);
        self.alive[b] = false;
        self.next[a] = c;
        self.prev[c] = a;
        for corner in [a, c] {
            let was_blocking = self.blocking[corner];
            self.classify(corner);
            if was_blocking && !self.blocking[corner] {
                self.reopen(corner);
            }
        }
        self.blocking[b] = false;
        self.reopen(b);
        for i in [self.prev[a], a, c, self.next[c]] {
            self.rescore(i);
        }
        Some([a, b, c])
    }
}

fn edges([a, b, c]: Triangle) -> [(usize, usize); 3] {
    [(a, b), (b, c), (c, a)]
}

fn repair_flat_triangles(points: &[Point], triangles: &mut [Triangle]) {
    let flat = |tri| quality(points, tri) <= SLIVER;
    let mut queue: Vec<_> = triangles
        .iter()
        .copied()
        .enumerate()
        .filter_map(|(i, triangle)| flat(triangle).then_some(i))
        .collect();
    if queue.is_empty() {
        return;
    }
    let mut owners: HashMap<_, _> = triangles
        .iter()
        .copied()
        .enumerate()
        .flat_map(|(i, triangle)| edges(triangle).map(|edge| (edge, i)))
        .collect();
    for step in 0..triangles.len().saturating_mul(4) {
        let Some(&i) = queue.get(step) else { break };
        let [x, y, z] = triangles[i];
        if !flat([x, y, z]) {
            continue;
        }
        let [mut u, mut v, mut w] = [x, y, z];
        for [a, b, c] in [[y, z, x], [z, x, y]] {
            if distance_squared(points[a], points[b]) > distance_squared(points[u], points[v]) {
                [u, v, w] = [a, b, c];
            }
        }
        let Some(&j) = owners.get(&(v, u)) else {
            continue;
        };
        let Some(d) = triangles[j].into_iter().find(|&k| k != v && k != u) else {
            continue;
        };
        if flat([v, u, d]) || flat([v, w, d]) || flat([w, u, d]) {
            queue.push(i);
            continue;
        }
        for triangle in [triangles[i], triangles[j]] {
            for edge in edges(triangle) {
                owners.remove(&edge);
            }
        }
        for (index, triangle) in [(i, [v, w, d]), (j, [w, u, d])] {
            triangles[index] = triangle;
            for edge in edges(triangle) {
                owners.insert(edge, index);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::orient2;

    #[test]
    fn orientation_preserves_sign_when_products_underflow_or_cancel() {
        assert!(orient2([0.0, 0.0], [1e-200, 0.0], [0.0, 1e-200]) > 0.0);
        assert!(orient2([0.0, 0.0], [0.0, 1e-200], [1e-200, 0.0]) < 0.0);
        assert_eq!(orient2([1e150, 1e150], [0.0, 0.0], [-1e150, -1e150]), 0.0);
    }
}

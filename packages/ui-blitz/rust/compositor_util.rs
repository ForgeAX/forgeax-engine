//! Fast O(1) dense-slab + sparse-fallback node tables, integer hash maps, and `DamageRect` helpers.

#![cfg(feature = "gpu-wgpu")]

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use vello_common::kurbo::{Affine, Rect, RoundedRect};

#[inline]
pub(crate) fn rects_intersect(a: Rect, b: Rect) -> bool {
    a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
}

pub(crate) const DENSE_NODE_LIMIT: u64 = 16384;

#[derive(Default)]
pub struct FastHasher(u64);

impl Hasher for FastHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h = (h ^ u64::from(b)).wrapping_mul(0x517cc1b727220a95);
        }
        self.0 = h;
    }
    #[inline]
    fn write_u16(&mut self, i: u16) {
        self.0 = (self.0 ^ u64::from(i)).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.0 = (self.0 ^ u64::from(i)).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.0 = (self.0 ^ i).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn write_usize(&mut self, i: usize) {
        self.0 = (self.0 ^ (i as u64)).wrapping_mul(0x517cc1b727220a95);
    }
}

pub(crate) type FastHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;
pub(crate) type FastHashSet<T> = HashSet<T, BuildHasherDefault<FastHasher>>;

/// Direct-indexed O(1) table for dense Blitz `Slab<Node>` IDs (`< 16384`) with `FastHashMap`
/// fallback for synthetic tagged IDs (`SCROLLBAR_DAMAGE_TAG`, `SCROLL_CONTENT_LAYER_TAG`).
pub(crate) struct DenseNodeMap<V> {
    dense: Vec<Option<V>>,
    live_dense: Vec<u16>,
    sparse: FastHashMap<u64, V>,
}

impl<V> Default for DenseNodeMap<V> {
    fn default() -> Self {
        Self {
            dense: Vec::new(),
            live_dense: Vec::new(),
            sparse: FastHashMap::default(),
        }
    }
}

impl<V> DenseNodeMap<V> {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.live_dense.is_empty() && self.sparse.is_empty()
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.live_dense.len() + self.sparse.len()
    }

    pub fn clear(&mut self) {
        for &idx in &self.live_dense {
            if let Some(slot) = self.dense.get_mut(usize::from(idx)) {
                *slot = None;
            }
        }
        self.live_dense.clear();
        self.sparse.clear();
    }

    #[inline]
    pub fn contains_key(&self, key: &u64) -> bool {
        let k = *key;
        if k < DENSE_NODE_LIMIT {
            self.dense
                .get(k as usize)
                .is_some_and(|slot| slot.is_some())
        } else {
            self.sparse.contains_key(&k)
        }
    }

    #[inline]
    pub fn get(&self, key: &u64) -> Option<&V> {
        let k = *key;
        if k < DENSE_NODE_LIMIT {
            self.dense.get(k as usize).and_then(|s| s.as_ref())
        } else {
            self.sparse.get(&k)
        }
    }

    #[inline]
    pub fn get_mut(&mut self, key: &u64) -> Option<&mut V> {
        let k = *key;
        if k < DENSE_NODE_LIMIT {
            self.dense.get_mut(k as usize).and_then(|s| s.as_mut())
        } else {
            self.sparse.get_mut(&k)
        }
    }

    #[inline]
    pub fn insert(&mut self, key: u64, val: V) -> Option<V> {
        if key < DENSE_NODE_LIMIT {
            let idx = key as usize;
            if idx >= self.dense.len() {
                self.dense.resize_with((idx + 1).next_power_of_two().min(DENSE_NODE_LIMIT as usize), || None);
            }
            let prev = self.dense[idx].replace(val);
            if prev.is_none() {
                self.live_dense.push(key as u16);
            }
            prev
        } else {
            self.sparse.insert(key, val)
        }
    }

    #[inline]
    pub fn remove(&mut self, key: &u64) -> Option<V> {
        let k = *key;
        if k < DENSE_NODE_LIMIT {
            let prev = self.dense.get_mut(k as usize).and_then(|s| s.take());
            if prev.is_some() {
                let target = k as u16;
                if let Some(pos) = self.live_dense.iter().position(|&x| x == target) {
                    self.live_dense.swap_remove(pos);
                }
            }
            prev
        } else {
            self.sparse.remove(&k)
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (u64, &V)> {
        let dense_it = self.live_dense.iter().filter_map(|&idx| {
            self.dense
                .get(usize::from(idx))
                .and_then(|s| s.as_ref())
                .map(|v| (u64::from(idx), v))
        });
        let sparse_it = self.sparse.iter().map(|(&k, v)| (k, v));
        dense_it.chain(sparse_it)
    }

    pub fn retain<F: FnMut(u64, &mut V) -> bool>(&mut self, mut f: F) {
        let dense = &mut self.dense;
        self.live_dense.retain(|&idx| {
            let u = usize::from(idx);
            if let Some(Some(val)) = dense.get_mut(u) {
                if f(u64::from(idx), val) {
                    return true;
                }
                dense[u] = None;
            }
            false
        });
        self.sparse.retain(|&k, v| f(k, v));
    }
}

#[derive(Debug, Clone, Default)]
pub struct DamageRectList {
    pub rects: Vec<Rect>,
}

impl DamageRectList {
    pub fn push(&mut self, raw: Rect, bounds: Rect) {
        let r = raw.intersect(bounds);
        if !r.x0.is_finite()
            || !r.y0.is_finite()
            || !r.x1.is_finite()
            || !r.y1.is_finite()
            || r.width() <= 0.01
            || r.height() <= 0.01
        {
            return;
        }
        let snapped = Rect::new(
            r.x0.floor().max(bounds.x0),
            r.y0.floor().max(bounds.y0),
            r.x1.ceil().min(bounds.x1),
            r.y1.ceil().min(bounds.y1),
        );
        if snapped.width() <= 0.0 || snapped.height() <= 0.0 {
            return;
        }
        for existing in &mut self.rects {
            let u = existing.union(snapped);
            let sum_area = existing.area() + snapped.area();
            if u.area() <= sum_area * 1.25 + 64.0 {
                *existing = u;
                return;
            }
        }
        if self.rects.len() < 16 {
            self.rects.push(snapped);
            return;
        }
        let mut best_idx = 0usize;
        let mut best_waste = f64::INFINITY;
        for (idx, existing) in self.rects.iter().enumerate() {
            let u = existing.union(snapped);
            let waste = u.area() - (existing.area() + snapped.area());
            if waste < best_waste {
                best_waste = waste;
                best_idx = idx;
            }
        }
        self.rects[best_idx] = self.rects[best_idx].union(snapped);
    }

    pub fn intersect_rect(&self, target: Rect) -> Option<Rect> {
        let mut acc: Option<Rect> = None;
        for r in &self.rects {
            let inter = r.intersect(target);
            if inter.width() > 0.0 && inter.height() > 0.0 {
                acc = Some(match acc {
                    Some(prev) => prev.union(inter),
                    None => inter,
                });
            }
        }
        acc
    }
}

/// Returns `Some(rr.rect())` when `rr` under `local_to_source` is axis-aligned and `cull_rect`
/// misses all 4 rounded corner quadrants (by >= 1.5px AA margin), making `rr` 100% identical to
/// an axis-aligned `Rect` inside `cull_rect` without Bezier flattening or CPU strip generation.
#[inline]
pub(crate) fn rounded_rect_as_flat_in_cull(
    rr: &RoundedRect,
    local_to_source: Affine,
    cull_rect: Rect,
) -> Option<Rect> {
    let c = local_to_source.as_coeffs();
    if c[1].abs() > 1e-6 || c[2].abs() > 1e-6 || c[0] <= 0.0 || c[3] <= 0.0 {
        return None;
    }
    let lr = rr.rect().abs();
    let sx0 = c[0] * lr.x0 + c[4];
    let sy0 = c[3] * lr.y0 + c[5];
    let sx1 = c[0] * lr.x1 + c[4];
    let sy1 = c[3] * lr.y1 + c[5];
    let rad = rr.radii();
    let pad = 1.5;
    if rad.top_left > 0.0
        && rects_intersect(
            Rect::new(
                sx0 - pad,
                sy0 - pad,
                sx0 + c[0] * rad.top_left + pad,
                sy0 + c[3] * rad.top_left + pad,
            ),
            cull_rect,
        )
    {
        return None;
    }
    if rad.top_right > 0.0
        && rects_intersect(
            Rect::new(
                sx1 - c[0] * rad.top_right - pad,
                sy0 - pad,
                sx1 + pad,
                sy0 + c[3] * rad.top_right + pad,
            ),
            cull_rect,
        )
    {
        return None;
    }
    if rad.bottom_right > 0.0
        && rects_intersect(
            Rect::new(
                sx1 - c[0] * rad.bottom_right - pad,
                sy1 - c[3] * rad.bottom_right - pad,
                sx1 + pad,
                sy1 + pad,
            ),
            cull_rect,
        )
    {
        return None;
    }
    if rad.bottom_left > 0.0
        && rects_intersect(
            Rect::new(
                sx0 - pad,
                sy1 - c[3] * rad.bottom_left - pad,
                sx0 + c[0] * rad.bottom_left + pad,
                sy1 + pad,
            ),
            cull_rect,
        )
    {
        return None;
    }
    Some(lr)
}


//! Ordered, non-rotating shelf placement for dirty UI patches including filter aprons.

pub(super) const MAX_ATLAS_DIM: u32 = 4096;

#[derive(Default)]
pub(super) struct Shelf {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Shelf {
    /// A failed placement leaves the completed page intact for submission.
    pub(super) fn place(&mut self, limit: u32, w: u32, h: u32) -> Option<(u32, u32)> {
        let (x, y) = if self.x + w > limit {
            (0, self.height)
        } else {
            (self.x, self.y)
        };
        if w > limit || y + h > MAX_ATLAS_DIM {
            return None;
        }
        self.x = x + w;
        self.y = y;
        self.width = self.width.max(self.x);
        self.height = self.height.max(y + h);
        Some((x, y))
    }

    pub(super) fn size(&self) -> (u16, u16) {
        (self.width.max(1) as u16, self.height.max(1) as u16)
    }
}

/// For a single page with holes, try a tighter shelf before allocating any GPU resources.
/// Keep the original ordering, batch count and wide layout on overflow or ties.
pub(super) fn shelf_limit(sizes: impl Iterator<Item = (u32, u32)> + Clone) -> u32 {
    let mut wide = Shelf::default();
    let mut widest = 0;
    let mut area = 0;
    for (w, h) in sizes.clone() {
        if wide.place(MAX_ATLAS_DIM, w, h).is_none() {
            return MAX_ATLAS_DIM;
        }
        widest = widest.max(w);
        area += w * h;
    }
    let wide_area = wide.width * wide.height;
    if area == wide_area || widest == wide.width {
        return MAX_ATLAS_DIM;
    }
    // Avoid a tall strip of narrow patches. Aim for a square subject to the widest patch.
    let limit = widest.max(area.isqrt());
    let mut tight = Shelf::default();
    for (w, h) in sizes {
        if tight.place(limit, w, h).is_none() {
            return MAX_ATLAS_DIM;
        }
    }
    if tight.width * tight.height < wide_area {
        limit
    } else {
        MAX_ATLAS_DIM
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_layers_pack_more_tightly_without_reordering_or_splitting() {
        let patches = [(600, 400), (600, 400), (1200, 900)];
        let limit = shelf_limit(patches.into_iter());
        let mut page = Shelf::default();
        let origins = patches.map(|(w, h)| page.place(limit, w, h).unwrap());
        assert_eq!(origins, [(0, 0), (600, 0), (0, 400)]);
        assert_eq!(page.size(), (1200, 1300));
    }

    #[test]
    fn full_shelves_and_oversized_or_taller_candidates_keep_wide_layout() {
        assert_eq!(shelf_limit([(100, 80); 4].into_iter()), MAX_ATLAS_DIM);
        assert_eq!(
            shelf_limit([(3100, 3000), (1800, 1800)].into_iter()),
            MAX_ATLAS_DIM
        );
        assert_eq!(
            shelf_limit([(1800, 3000), (1900, 2900)].into_iter()),
            MAX_ATLAS_DIM
        );
        let mut page = Shelf::default();
        assert_eq!(page.place(MAX_ATLAS_DIM, 3100, 3000), Some((0, 0)));
        assert_eq!(page.place(MAX_ATLAS_DIM, 1800, 1800), None);
        assert_eq!(page.size(), (3100, 3000));
    }
}

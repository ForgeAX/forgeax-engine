//! Conservative content coverage belongs to the same retained texture as its pixels.
use super::{UiActiveTile, UI_TILE_SIZE};
use vello_common::geometry::RectU16;

#[derive(Debug, Clone, Copy)]
pub(super) struct TileInk(pub(super) [u16; 4]);

impl TileInk {
    /// The atlas apron is not copied. A partial clear must preserve everything outside it.
    pub(super) fn update(
        &mut self,
        ink: Option<[u16; 4]>,
        partial: Option<[u16; 4]>,
        src: [u32; 2],
        dst: [u32; 2],
        size: [u32; 2],
    ) {
        let rect = |[l, t, r, b]: [u16; 4]| RectU16::new(l, t, r, b);
        let write = rect(partial.unwrap_or([0, 0, size[0] as u16, size[1] as u16]));
        let mut next = ink.map_or(write, |bounds| {
            rect(bounds)
                .shift((dst[0] as i32 - src[0] as i32, dst[1] as i32 - src[1] as i32))
                .intersect(write)
        });
        let old = rect(self.0);
        if next.is_empty() {
            next = RectU16::INVERTED;
        }
        if partial.is_some() && !old.is_empty() && old.intersect(write) != old {
            next.union(old);
        }
        self.0 = if next.is_empty() {
            [0; 4]
        } else {
            [next.x0, next.y0, next.x1, next.y1]
        };
    }

    pub(super) fn quad(self, tile: &UiActiveTile) -> Option<([f32; 4], [f32; 4])> {
        let [l, t, r, b] = self.0;
        if l >= r || t >= b || tile.width == 0 || tile.height == 0 {
            return None;
        }
        // One transparent texel retains the bilinear fringe for fractional transforms.
        let x = f32::from(tile.key.tx) * UI_TILE_SIZE as f32;
        let y = f32::from(tile.key.ty) * UI_TILE_SIZE as f32;
        let w = f32::from(tile.width);
        let h = f32::from(tile.height);
        let u0 = f32::from(l.saturating_sub(1));
        let v0 = f32::from(t.saturating_sub(1));
        let u1 = f32::from(r.saturating_add(1).min(tile.width));
        let v1 = f32::from(b.saturating_add(1).min(tile.height));
        Some((
            [x + u0, y + v0, x + u1, y + v1],
            [u0 / w, v0 / h, u1 / w, v1 / h],
        ))
    }
}

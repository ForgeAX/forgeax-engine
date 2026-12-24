use super::ElementCx;
use blitz_dom::{ClipPathReferenceBoxes, resolve_clip_path};
use kurbo::{BezPath, Rect};
use peniko::Fill;
use style::values::generics::basic_shape::FillRule;

impl ElementCx<'_, '_> {
    /// Compute the rectangle (in scaled pixels, relative to the border box origin) described by
    /// the CSS 2 `clip` property, if it applies. `clip` only applies to absolutely positioned
    /// elements; `auto` components resolve to the corresponding border box edge.
    pub(super) fn css_clip_rect(&self) -> Option<Rect> {
        use style::computed_values::position::T as Position;
        use style::values::computed::LengthOrAuto;
        use style::values::generics::ClipRectOrAuto;

        if !matches!(
            self.style.get_box().position,
            Position::Absolute | Position::Fixed
        ) {
            return None;
        }
        let ClipRectOrAuto::Rect(rect) = &self.style.get_effects().clip else {
            return None;
        };

        let border_box = self.frame.border_box;
        let resolve = |component: &LengthOrAuto, auto: f64| match component {
            LengthOrAuto::Auto => auto,
            LengthOrAuto::LengthPercentage(length) => length.px() as f64 * self.scale,
        };
        let x0 = resolve(&rect.left, 0.0);
        let y0 = resolve(&rect.top, 0.0);
        let x1 = resolve(&rect.right, border_box.width());
        let y1 = resolve(&rect.bottom, border_box.height());

        Some(Rect::new(x0, y0, x1.max(x0), y1.max(y0)))
    }

    /// Compute the clip-path BezPath (if any) for this element, delegating to the
    /// canonical geometry resolver in `blitz-dom` shared with hit-testing.
    pub(super) fn clip_path_shape(&self) -> Option<(BezPath, Fill)> {
        let inv_scale = 1.0 / self.scale;
        let bl = self.frame.border_width.x0 * inv_scale;
        let bt = self.frame.border_width.y0 * inv_scale;
        let pl = self.frame.padding_width.x0 * inv_scale;
        let pt = self.frame.padding_width.y0 * inv_scale;
        let boxes = ClipPathReferenceBoxes {
            border_box: Rect::new(
                0.0,
                0.0,
                self.frame.border_box.width() * inv_scale,
                self.frame.border_box.height() * inv_scale,
            ),
            padding_box: Rect::new(
                bl,
                bt,
                bl + self.frame.padding_box.width() * inv_scale,
                bt + self.frame.padding_box.height() * inv_scale,
            ),
            content_box: Rect::new(
                bl + pl,
                bt + pt,
                bl + pl + self.frame.content_box.width() * inv_scale,
                bt + pt + self.frame.content_box.height() * inv_scale,
            ),
        };
        resolve_clip_path(&self.style, boxes).map(|(path, rule)| {
            let fill = match rule {
                FillRule::Nonzero => Fill::NonZero,
                FillRule::Evenodd => Fill::EvenOdd,
            };
            (path, fill)
        })
    }
}

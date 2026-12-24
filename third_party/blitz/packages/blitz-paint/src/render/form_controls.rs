use super::ElementCx;
use crate::color::{Color, ToColorColor as _, contrast_ratio};
use anyrender::PaintScene;
use blitz_dom::local_name;
use kurbo::{Affine, BezPath, Circle, Point, Rect, RoundedRect, Size, Stroke, Vec2};
use peniko::{Fill, Mix};
use style::computed_value_flags::ComputedValueFlags;
use style::dom::TElement as _;
use style::properties::ComputedValues;
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::values::computed::ColorOrAuto;

impl ElementCx<'_, '_> {
    fn draw_range_part(
        &self,
        scene: &mut impl PaintScene,
        style: Arc<ComputedValues>,
        center: Point,
        size: Size,
        containing_width: f64,
    ) {
        if style.clone_display().is_none() || size.width <= 0.0 || size.height <= 0.0 {
            return;
        }
        let origin = center - (size * (self.scale / 2.0)).to_vec2();
        let (border, padding) = blitz_dom::Node::range_part_insets(&style, containing_width);
        let layout = taffy::Layout {
            size: taffy::Size {
                width: size.width as f32,
                height: size.height as f32,
            },
            border,
            padding,
            ..taffy::Layout::new()
        };
        let part = ElementCx {
            frame: super::create_css_rect(&style, &layout, self.scale),
            style,
            transform: self.transform.pre_translate(origin.to_vec2()),
            ..*self
        };
        part.draw_outset_box_shadow(scene);
        part.draw_background_with_images(scene, &[]);
        part.draw_inset_box_shadow(scene);
        part.draw_border(scene);
    }

    fn control_has_dark_scheme(&self) -> bool {
        self.context.dom.style_uses_dark_color_scheme(&self.style)
    }

    fn control_accent(&self) -> Color {
        match self.style.clone_accent_color() {
            ColorOrAuto::Auto => Color::from_rgba8(0, 117, 255, 255),
            ColorOrAuto::Color(color) => color
                .resolve_to_absolute(&self.style.clone_color())
                .as_srgb_color(),
        }
    }
    fn control_uses_dark_contrast(&self) -> bool {
        if self.node.attr(local_name!("disabled")).is_some() {
            return false;
        }
        let accent = self.control_accent();
        let light = contrast_ratio(accent, Color::WHITE);
        light < 3.0 && light < contrast_ratio(accent, Color::from_rgb8(59, 59, 59))
    }

    pub(super) fn draw_disabled_control_background(
        &self,
        scene: &mut impl PaintScene,
        shape: &BezPath,
    ) -> bool {
        if self.node.attr(local_name!("disabled")).is_none()
            || self
                .style
                .flags
                .intersects(ComputedValueFlags::HAS_AUTHOR_SPECIFIED_BORDER_BACKGROUND)
        {
            return false;
        }
        let button = self.node.local_name() == "button"
            || matches!(
                self.element.normalized_input_type(),
                Some("button" | "submit" | "reset")
            );
        if !button
            && self.element.text_input_data().is_none()
            && self.element.select_data().is_none()
        {
            return false;
        }
        // Default disabled surfaces are translucent: a lightening underlay
        // followed by the field/button fill. Authored border/background rules
        // opt out through Stylo's existing cascade flag, not color equality.
        scene.fill(
            Fill::NonZero,
            self.transform,
            Color::from_rgba8(169, 169, 169, 51),
            None,
            shape,
        );
        let fill = if button {
            Color::from_rgba8(239, 239, 239, 77)
        } else {
            Color::from_rgba8(255, 255, 255, 153)
        };
        scene.fill(Fill::NonZero, self.transform, fill, None, shape);
        true
    }

    fn draw_bar_control(
        &self,
        scene: &mut impl PaintScene,
        fill_start: f64,
        fill_end: f64,
        fill_color: Color,
        dark_track: bool,
        border_color: Color,
        border_over_fill: bool,
    ) {
        let content = self.frame.content_box;
        if content.width() <= 0.0 || content.height() <= 0.0 {
            return;
        }
        // Both Blink's `NativeThemeBase::PaintProgressBar` and `::-webkit-meter-bar`
        // center a pill track at 50% of the element's content height.
        let track_height = content.height() * 0.5;
        let center_y = content.center().y;
        let track = Rect::new(
            content.x0,
            center_y - track_height / 2.0,
            content.x1,
            center_y + track_height / 2.0,
        );
        let has_author_chrome = self
            .style
            .flags
            .intersects(ComputedValueFlags::HAS_AUTHOR_SPECIFIED_BORDER_BACKGROUND);
        let rounding = (track.height() / 2.0).min(track.width() / 2.0);
        let track_rr = track.to_rounded_rect(rounding);
        let border_rr = track.inset(-self.scale / 2.0).to_rounded_rect(rounding);

        if !has_author_chrome {
            let track_bg = if dark_track {
                Color::from_rgb8(59, 59, 59)
            } else {
                Color::from_rgb8(239, 239, 239)
            };
            scene.fill(Fill::NonZero, self.transform, track_bg, None, &track_rr);
            if !border_over_fill {
                scene.stroke(
                    &Stroke::new(self.scale),
                    self.transform,
                    border_color,
                    None,
                    &border_rr,
                );
            }
        }

        let start = fill_start.clamp(0.0, 1.0);
        let end = fill_end.clamp(start, 1.0);
        if end > start {
            let bar = Rect::new(
                track.x0 + track.width() * start,
                track.y0,
                track.x0 + track.width() * end,
                track.y1,
            );
            scene.push_clip_layer(Fill::NonZero, self.transform, &track_rr);
            scene.fill(Fill::NonZero, self.transform, fill_color, None, &bar);
            scene.pop_layer();
        }

        if !has_author_chrome && border_over_fill {
            scene.stroke(
                &Stroke::new(self.scale),
                self.transform,
                border_color,
                None,
                &border_rr,
            );
        }
    }

    fn draw_progress(
        &self,
        scene: &mut impl PaintScene,
        state: blitz_dom::node::ProgressState,
    ) {
        let accent = self.control_accent();
        let dark_track = self.control_has_dark_scheme() || self.control_uses_dark_contrast();
        let border = if dark_track {
            Color::new([198.0 / 255.0, 198.0 / 255.0, 198.0 / 255.0, 0.5])
        } else {
            Color::new([118.0 / 255.0, 118.0 / 255.0, 118.0 / 255.0, 0.5])
        };
        let fill_end = match state {
            blitz_dom::node::ProgressState::Determinate(ratio) => ratio,
            // Static indeterminate indicator segment matching Blink's native footprint.
            blitz_dom::node::ProgressState::Indeterminate => 0.25,
        };
        self.draw_bar_control(scene, 0.0, fill_end, accent, dark_track, border, false);
    }

    fn draw_meter(&self, scene: &mut impl PaintScene, state: blitz_dom::node::MeterState) {
        // Blink FormsRefresh (`html.css` / `LayoutThemeDefault`) 3-zone gauge palette.
        let fill_color = match state.region {
            blitz_dom::node::MeterRegion::Optimum => Color::from_rgb8(16, 124, 16),
            blitz_dom::node::MeterRegion::Suboptimal => Color::from_rgb8(255, 185, 0),
            blitz_dom::node::MeterRegion::EvenLessGood => Color::from_rgb8(216, 59, 1),
        };
        let dark_track = self.control_has_dark_scheme();
        let border = if dark_track {
            Color::from_rgb8(133, 133, 133)
        } else {
            Color::from_rgb8(202, 202, 202)
        };
        self.draw_bar_control(scene, 0.0, state.ratio, fill_color, dark_track, border, true);
    }

    pub(super) fn draw_input(&self, scene: &mut impl PaintScene) {
        if let Some(select) = self.element.select_data() {
            if self.element.select_is_listbox() {
                return;
            }
            let frame = self.frame.content_box;
            let index = self.context.dom.select_index(self.node.id).unwrap_or(-1);
            let preview = if select.open {
                select
                    .choices
                    .iter()
                    .find(|(option, _)| select.highlighted == Some(*option))
            } else {
                None
            };
            if let Some((_, layout)) = preview.or_else(|| select.choices.get(index as usize)) {
                let position = Affine::translate((
                    frame.x0 + 4.0 * self.scale,
                    frame.y0 + (frame.height() - f64::from(layout.height())) / 2.0,
                ));
                crate::text::stroke_text(
                    scene,
                    layout.lines(),
                    self.context.dom,
                    self.transform * position,
                    self.scale,
                    f64::from(layout.scale()),
                    self.node.id,
                    &mut self.context.draw_text_context.borrow_mut(),
                );
            }
            if self.style.clone_appearance() != style::values::specified::Appearance::None {
                let center = Point::new(frame.x1 - 7.0 * self.scale, frame.center().y);
                let mut arrow = BezPath::new();
                arrow.move_to((center.x - 3.0 * self.scale, center.y - 1.5 * self.scale));
                arrow.line_to((center.x, center.y + 1.5 * self.scale));
                arrow.line_to((center.x + 3.0 * self.scale, center.y - 1.5 * self.scale));
                scene.stroke(
                    &Stroke::new(2.0 * self.scale),
                    self.transform,
                    self.style.clone_color().as_srgb_color(),
                    None,
                    &arrow,
                );
            }
            return;
        }
        if let Some(state) = self.element.progress_state() {
            self.draw_progress(scene, state);
            return;
        }
        if let Some(state) = self.element.meter_state() {
            self.draw_meter(scene, state);
            return;
        }
        if self.node.local_name() != "input" {
            return;
        }
        if let Some(rect) = self
            .node
            .number_stepper_rect()
            .filter(|_| self.context.dom.number_stepper_visible(self.node))
        {
            let rect = kurbo::Rect::new(
                rect.x0 * self.scale,
                rect.y0 * self.scale,
                rect.x1 * self.scale,
                rect.y1 * self.scale,
            );
            let (face, hover, pressed, arrow_color) = if self.control_has_dark_scheme() {
                (
                    Color::from_rgb8(59, 59, 59),
                    Color::from_rgb8(78, 78, 78),
                    Color::from_rgb8(102, 102, 102),
                    Color::from_rgb8(224, 224, 224),
                )
            } else {
                (
                    Color::from_rgb8(239, 239, 239),
                    Color::from_rgb8(220, 220, 220),
                    Color::from_rgb8(190, 190, 190),
                    Color::from_rgb8(128, 128, 128),
                )
            };
            scene.fill(Fill::NonZero, self.transform, face, None, &rect);
            let feedback = self.context.dom.number_stepper_feedback(self.node.id);
            let middle = rect.center().y;
            for (step, part) in [
                (1, Rect::new(rect.x0, rect.y0, rect.x1, middle)),
                (-1, Rect::new(rect.x0, middle, rect.x1, rect.y1)),
            ] {
                if let Some((_, held)) = feedback.filter(|&(hovered, _)| hovered == step) {
                    let color = if held { pressed } else { hover };
                    scene.fill(Fill::NonZero, self.transform, color, None, &part);
                }
                let direction = -f64::from(step);
                let Point { x, y } = part.center();
                let mut arrow = BezPath::new();
                arrow.move_to((x - 4.0 * self.scale, y - direction * 1.5 * self.scale));
                arrow.line_to((x + 4.0 * self.scale, y - direction * 1.5 * self.scale));
                arrow.line_to((x, y + direction * 2.5 * self.scale));
                arrow.close_path();
                scene.fill(Fill::NonZero, self.transform, arrow_color, None, &arrow);
            }
            return;
        }
        if let Some(value) = self.element.range_value() {
            let constraints = self.element.range_constraints().unwrap();
            let (vertical, reversed) = self.node.range_axis();
            let ratio = if constraints.max > constraints.min {
                (value - constraints.min) / (constraints.max - constraints.min)
            } else {
                0.0
            };
            let ratio = if reversed { 1.0 - ratio } else { ratio };
            let frame = self.frame.border_box;
            let box_size = frame.size() / self.scale;
            let thumb_size = self.node.range_thumb_size(box_size);
            let (start, end) = self.node.range_travel(box_size, thumb_size);
            let position = (start + (end - start) * ratio) * self.scale;
            let center = if vertical {
                Point::new(frame.center().x, frame.y0 + position)
            } else {
                Point::new(frame.x0 + position, frame.center().y)
            };
            let accent = if self.node.attr(local_name!("disabled")).is_some() {
                Color::from_rgba8(170, 170, 170, 255)
            } else {
                self.control_accent()
            };
            // The thumb keeps its shared 16px layout/hit box. Painting is
            // inset by half a CSS pixel; the track spans the control itself.
            let track_height = (8.0 * self.scale).min(if vertical {
                frame.width()
            } else {
                frame.height()
            });
            let inset = self.scale.min(
                if vertical {
                    frame.height()
                } else {
                    frame.width()
                } / 2.0,
            );
            let track = if vertical {
                Rect::new(
                    frame.center().x - track_height / 2.0,
                    frame.y0 + inset,
                    frame.center().x + track_height / 2.0,
                    frame.y1 - inset,
                )
            } else {
                Rect::new(
                    frame.x0 + inset,
                    frame.center().y - track_height / 2.0,
                    frame.x1 - inset,
                    frame.center().y + track_height / 2.0,
                )
            };
            if let Some(style) = self.node.range_part_style(&PseudoElement::SliderTrack) {
                let track_size = self.node.range_part_size(
                    &PseudoElement::SliderTrack,
                    box_size,
                    if vertical {
                        Size::new(track.width() / self.scale, box_size.height)
                    } else {
                        Size::new(box_size.width, track.height() / self.scale)
                    },
                );
                self.draw_range_part(scene, style, frame.center(), track_size, box_size.width);
            } else {
                let rounding = track_height / 2.0;
                scene.fill(
                    Fill::NonZero,
                    self.transform,
                    if self.control_uses_dark_contrast() {
                        Color::from_rgb8(59, 59, 59)
                    } else {
                        Color::from_rgb8(239, 239, 239)
                    },
                    None,
                    &track.to_rounded_rect(rounding),
                );
                let value_track = if vertical {
                    if reversed {
                        Rect::new(track.x0, center.y, track.x1, track.y1)
                    } else {
                        Rect::new(track.x0, track.y0, track.x1, center.y)
                    }
                } else if reversed {
                    Rect::new(center.x, track.y0, track.x1, track.y1)
                } else {
                    Rect::new(track.x0, track.y0, center.x, track.y1)
                };
                scene.fill(
                    Fill::NonZero,
                    self.transform,
                    accent,
                    None,
                    &value_track.to_rounded_rect(rounding),
                );
                scene.stroke(
                    &Stroke::new(self.scale),
                    self.transform,
                    Color::new([118.0 / 255.0, 118.0 / 255.0, 118.0 / 255.0, 0.5]),
                    None,
                    &track.inset(-self.scale / 2.0).to_rounded_rect(rounding),
                );
            }
            if let Some(style) = self.node.range_part_style(&PseudoElement::SliderThumb) {
                self.draw_range_part(scene, style, center, thumb_size, box_size.width);
            } else {
                let radius = thumb_size.width * self.scale / 2.0;
                scene.fill(
                    Fill::NonZero,
                    self.transform,
                    accent,
                    None,
                    &Circle::new(center, (radius - self.scale / 2.0).max(0.0)),
                );
            }
            return;
        }
        let Some(checked) = self.element.checkbox_input_checked() else {
            return;
        };
        if self.style.clone_appearance() == style::values::specified::Appearance::None {
            return;
        }

        let disabled = self.node.attr(local_name!("disabled")).is_some();

        let accent_color = if disabled {
            Color::from_rgba8(209, 209, 209, 255)
        } else {
            self.control_accent()
        };

        // Native controls paint inside the largest centered square. Borders
        // use CSS pixels; the checkmark and radio dot scale with that square.
        let bounds = self.frame.border_box;
        let side = bounds.width().min(bounds.height());
        if side <= 0.0 {
            return;
        }
        let center = bounds.center();
        let frame = Rect::from_center_size(center, (side, side));
        let radio = self.element.normalized_input_type() == Some("radio");
        let radius = if radio { side / 2.0 } else { 2.0 * self.scale };
        let contrast = if self.control_uses_dark_contrast() {
            Color::from_rgb8(59, 59, 59)
        } else {
            Color::WHITE
        };
        let dark = self.control_has_dark_scheme();
        let face = if dark {
            Color::from_rgb8(59, 59, 59)
        } else {
            Color::WHITE
        };
        let background = frame.inset(-0.2 * self.scale).to_rounded_rect(radius);
        scene.fill(Fill::NonZero, self.transform, face, None, &background);
        if radio || !checked {
            let border = if checked {
                accent_color
            } else if disabled {
                if dark {
                    Color::from_rgb8(103, 103, 103)
                } else {
                    Color::from_rgb8(170, 170, 170)
                }
            } else if dark {
                Color::from_rgb8(155, 155, 155)
            } else {
                Color::from_rgb8(118, 118, 118)
            };
            scene.stroke(
                &Stroke::new(self.scale),
                self.transform,
                border,
                None,
                &frame.inset(-self.scale / 2.0).to_rounded_rect(radius),
            );
        }
        if checked && radio {
            scene.fill(
                Fill::NonZero,
                self.transform,
                accent_color,
                None,
                &Circle::new(center, side * 0.3),
            );
        } else if checked {
            scene.fill(
                Fill::NonZero,
                self.transform,
                accent_color,
                None,
                &frame.to_rounded_rect(radius),
            );
            let mut tick = BezPath::new();
            tick.move_to((frame.x0 + side * 0.2, center.y));
            tick.line_to((frame.x0 + side * 0.4, frame.y0 + side * 0.7));
            tick.line_to((frame.x0 + side * 0.8, frame.y0 + side * 0.2));
            scene.stroke(
                &Stroke::new(side * 0.16),
                self.transform,
                contrast,
                None,
                &tick,
            );
        }
    }
}

impl super::BlitzDomPainter<'_, '_> {
    pub(super) fn draw_validation_message(&self, scene: &mut impl PaintScene) {
        let Some(popup) = self.dom.validation_message_popup() else {
            return;
        };
        let rect = popup.rect;
        let layout = popup.layout;
        let transform = Affine::translate((
            self.initial_x + rect[0] * self.scale,
            self.initial_y + rect[1] * self.scale,
        ));
        let bounds = RoundedRect::from_rect(
            kurbo::Rect::new(0.0, 0.0, rect[2] * self.scale, rect[3] * self.scale),
            4.0 * self.scale,
        );
        let background = Color::from_rgb8(248, 248, 248);
        scene.fill(Fill::NonZero, transform, background, None, &bounds);
        scene.stroke(
            &Stroke::new(self.scale),
            transform,
            Color::from_rgb8(128, 128, 128),
            None,
            &bounds,
        );
        let x = popup.arrow_x * self.scale;
        let y = if popup.above {
            rect[3] * self.scale
        } else {
            0.0
        };
        let direction = if popup.above { 1.0 } else { -1.0 };
        let mut arrow = BezPath::new();
        arrow.move_to((x - 8.0 * self.scale, y));
        arrow.line_to((x, y + direction * 8.0 * self.scale));
        arrow.line_to((x + 8.0 * self.scale, y));
        arrow.close_path();
        scene.fill(Fill::NonZero, transform, background, None, &arrow);
        let icon = kurbo::Rect::new(
            8.0 * self.scale,
            8.0 * self.scale,
            24.0 * self.scale,
            24.0 * self.scale,
        );
        scene.fill(
            Fill::NonZero,
            transform,
            Color::from_rgb8(200, 80, 0),
            None,
            &icon,
        );
        for mark in [
            kurbo::Rect::new(15.0, 11.0, 17.0, 17.0),
            kurbo::Rect::new(15.0, 19.0, 17.0, 21.0),
        ] {
            scene.fill(
                Fill::NonZero,
                transform * Affine::scale(self.scale),
                Color::WHITE,
                None,
                &mark,
            );
        }
        scene.push_clip_layer(Fill::NonZero, transform, &bounds);
        let text_transform = transform * Affine::translate((32.0 * self.scale, 8.0 * self.scale));
        for line in layout.lines() {
            for item in line.items() {
                let parley::PositionedLayoutItem::GlyphRun(glyphs) = item else {
                    continue;
                };
                let run = glyphs.run();
                scene.draw_glyphs(
                    run.font(),
                    run.font_size(),
                    crate::text::should_hint_glyphs(Vec2::ZERO),
                    bytemuck::cast_slice(run.normalized_coords()),
                    Vec2::ZERO,
                    Fill::NonZero,
                    &anyrender::Paint::from(Color::BLACK),
                    1.0,
                    text_transform,
                    None,
                    glyphs.positioned_glyphs().map(|glyph| anyrender::Glyph {
                        id: glyph.id as _,
                        x: glyph.x,
                        y: glyph.y,
                    }),
                );
            }
        }
        scene.pop_layer();
    }

    pub(super) fn draw_select_popups(&self, scene: &mut impl PaintScene) {
        for (id, node) in self.dom.tree().iter() {
            let Some(rect) = self.dom.select_popup_rect(id) else {
                continue;
            };
            let select = node.element_data().unwrap().select_data().unwrap();
            let transform = Affine::translate((
                self.initial_x + rect[0] * self.scale,
                self.initial_y + rect[1] * self.scale,
            ));
            let bounds = kurbo::Rect::new(0.0, 0.0, rect[2] * self.scale, rect[3] * self.scale);
            let dark_default_face = Color::from_rgb8(30, 41, 59);
            let (face, border, selection, corner_radius, text_pad_left) =
                if let Some(style) = node.primary_styles() {
                    let current_color = style.clone_color();
                    let text_color = current_color.as_srgb_color();
                    let authored_bg = style
                        .get_background()
                        .background_color
                        .resolve_to_absolute(&current_color)
                        .as_srgb_color();
                    let dark_scheme = self.dom.style_uses_dark_color_scheme(&style);
                    let face = if authored_bg.components[3] >= 0.5 {
                        Color::new([
                            authored_bg.components[0],
                            authored_bg.components[1],
                            authored_bg.components[2],
                            1.0,
                        ])
                    } else if dark_scheme
                        || contrast_ratio(text_color, Color::WHITE)
                            < contrast_ratio(text_color, dark_default_face)
                    {
                        dark_default_face
                    } else {
                        Color::WHITE
                    };
                    let is_dark_surface = contrast_ratio(face, Color::WHITE)
                        > contrast_ratio(face, Color::from_rgb8(45, 45, 45));
                    let bdr = style.get_border();
                    let authored_border = if !bdr.border_top_style.none_or_hidden()
                        && bdr.border_top_width.0.to_f32_px() > 0.0
                    {
                        let c = bdr
                            .border_top_color
                            .resolve_to_absolute(&current_color)
                            .as_srgb_color();
                        (c.components[3] > 0.0).then_some(c)
                    } else {
                        None
                    };
                    let border = authored_border.unwrap_or_else(|| {
                        if is_dark_surface {
                            Color::from_rgb8(71, 85, 105)
                        } else {
                            Color::from_rgb8(100, 100, 100)
                        }
                    });
                    let selection = if is_dark_surface {
                        Color::from_rgb8(38, 79, 120)
                    } else {
                        Color::from_rgb8(180, 213, 255)
                    };
                    let radius_px = f64::from(
                        bdr.border_top_left_radius
                            .0
                            .width
                            .0
                            .resolve(style::values::computed::CSSPixelLength::new(rect[2] as f32))
                            .px(),
                    )
                    .clamp(0.0, 8.0);
                    let pad_l = f64::from(
                        style
                            .get_padding()
                            .padding_left
                            .0
                            .resolve(style::values::computed::CSSPixelLength::new(rect[2] as f32))
                            .px(),
                    )
                    .clamp(4.0, 12.0);
                    (face, border, selection, radius_px * self.scale, pad_l * self.scale)
                } else {
                    (
                        Color::WHITE,
                        Color::from_rgb8(100, 100, 100),
                        Color::from_rgb8(180, 213, 255),
                        0.0,
                        4.0 * self.scale,
                    )
                };
            let popup_shape = bounds.to_rounded_rect(corner_radius);
            scene.fill(Fill::NonZero, transform, face, None, &popup_shape);
            scene.push_clip_layer(Fill::NonZero, transform, &popup_shape);
            for (index, (option, layout)) in select.choices.iter().enumerate() {
                let top = index as f64 * select.row_height() * self.scale;
                if top + select.row_height() * self.scale > bounds.height() {
                    break;
                }
                if select.highlighted == Some(*option) {
                    scene.fill(
                        Fill::NonZero,
                        transform,
                        selection,
                        None,
                        &kurbo::Rect::new(
                            0.0,
                            top,
                            bounds.width(),
                            top + select.row_height() * self.scale,
                        ),
                    );
                }
                let disabled = self.dom.option_disabled(*option);
                if disabled {
                    scene.push_layer(
                        Fill::NonZero,
                        Mix::Normal,
                        0.5,
                        transform,
                        &bounds,
                        None,
                        None,
                    );
                }
                crate::text::stroke_text(
                    scene,
                    layout.lines(),
                    self.dom,
                    transform
                        * Affine::translate((
                            text_pad_left,
                            top + (select.row_height() * self.scale - f64::from(layout.height()))
                                / 2.0,
                        )),
                    self.scale,
                    f64::from(layout.scale()),
                    id,
                    &mut self.draw_text_context.borrow_mut(),
                );
                if disabled {
                    scene.pop_layer();
                }
            }
            scene.pop_layer();
            scene.stroke(
                &Stroke::new(self.scale),
                transform,
                border,
                None,
                &bounds.inset(-0.5 * self.scale).to_rounded_rect(corner_radius),
            );
        }
    }
}

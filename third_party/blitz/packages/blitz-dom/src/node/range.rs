use super::{ElementData, Node, SpecialElementData};
use crate::local_name;

/// The range control's current value, independent of its default attribute.
#[derive(Clone)]
pub struct RangeInput {
    pub value: f64,
    pub dirty: bool,
}

/// One geometry contract for native painting and pointer defaults (CSS pixels).
pub const RANGE_THUMB_SIZE: f64 = 16.0;

pub struct NumericConstraints {
    pub min: f64,
    pub max: f64,
    pub step: Option<f64>,
    base: f64,
    precision: i32,
}

fn number(value: &str) -> Option<f64> {
    crate::document::valid_number_value(value).then(|| value.parse().unwrap())
}

fn precision(value: &str) -> i32 {
    let (mantissa, exponent) = value.split_once(['e', 'E']).unwrap_or((value, "0"));
    let fractional = mantissa
        .split_once('.')
        .map_or(0, |(_, tail)| tail.len() as i32);
    (fractional - exponent.parse::<i32>().unwrap_or(0)).clamp(0, 308)
}

impl NumericConstraints {
    pub fn sanitize(&self, value: Option<f64>) -> f64 {
        let value = value
            .unwrap_or(self.min / 2.0 + self.max / 2.0)
            .clamp(self.min, self.max);
        let Some(step) = self.step else { return value };
        let count = (value - self.base) / step;
        if !count.is_finite() {
            return value;
        }
        // HTML chooses the greater allowed value when equally near two steps.
        let tolerance = f64::EPSILON * count.abs().max(1.0) * 8.0;
        let count = (count + 0.5 + tolerance)
            .floor()
            .max(((self.min - self.base) / step - tolerance).ceil())
            .min(((self.max - self.base) / step + tolerance).floor());
        let value = (self.base + count * step).clamp(self.min, self.max);
        let scale = 10_f64.powi(self.precision);
        if (value * scale).is_finite() {
            (value * scale).round() / scale
        } else {
            value
        }
    }

    /// A number editor keeps its text; stepping only derives the next permitted value.
    pub fn stepped(&self, text: &str, count: i32) -> Option<f64> {
        let step = self.step?;
        if self.min > self.max || count == 0 {
            return None;
        }
        let current = number(text);
        let value = current.unwrap_or(0.0);
        let quotient = (value - self.base) / step;
        if !quotient.is_finite() {
            return None;
        }
        let tolerance = f64::EPSILON * quotient.abs().max(1.0) * 8.0;
        let aligned = (quotient - quotient.round()).abs() <= tolerance;
        let first = if aligned {
            quotient.round()
        } else if count > 0 {
            quotient.ceil() - 1.0
        } else {
            quotient.floor() + 1.0
        };
        let low = ((self.min - self.base) / step - tolerance).ceil();
        let high = ((self.max - self.base) / step + tolerance).floor();
        if low > high {
            return None;
        }
        let next = (first + f64::from(count)).clamp(low, high);
        let next = self.base + next * step;
        if current.is_some() && ((count > 0 && next < value) || (count < 0 && next > value)) {
            return None;
        }
        let scale = 10_f64.powi(self.precision.max(precision(text)));
        let next = if (next * scale).is_finite() {
            (next * scale).round() / scale
        } else {
            next
        };
        next.is_finite().then_some(next)
    }

    pub fn stepped_by_user(&mut self, text: &str, count: i32) -> Option<f64> {
        if self.step.is_none() {
            self.step = Some(1.0);
            self.base = number(text).unwrap_or(0.0);
        }
        self.stepped(text, count)
    }

    pub fn parse(&self, value: &str) -> f64 {
        self.sanitize(number(value))
    }
}

impl ElementData {
    pub fn range_constraints(&self) -> Option<NumericConstraints> {
        self.attr(local_name!("type"))
            .is_some_and(|kind| kind.eq_ignore_ascii_case("range"))
            .then(|| self.numeric_constraints())
            .flatten()
    }

    pub fn numeric_constraints(&self) -> Option<NumericConstraints> {
        if self.name.local != local_name!("input")
            || !self.attr(local_name!("type")).is_some_and(|kind| {
                kind.eq_ignore_ascii_case("range") || kind.eq_ignore_ascii_case("number")
            })
        {
            return None;
        }
        let min_text = self.attr(local_name!("min")).unwrap_or("");
        let max_text = self.attr(local_name!("max")).unwrap_or("");
        let value_text = self.attr(local_name!("value")).unwrap_or("");
        let step_text = self.attr(local_name!("step")).unwrap_or("");
        let range = self
            .attr(local_name!("type"))
            .is_some_and(|kind| kind.eq_ignore_ascii_case("range"));
        let min = number(min_text).unwrap_or(if range { 0.0 } else { f64::NEG_INFINITY });
        let max = number(max_text).unwrap_or(if range { 100.0 } else { f64::INFINITY });
        Some(NumericConstraints {
            min,
            max: if range { max.max(min) } else { max },
            step: if step_text.eq_ignore_ascii_case("any") {
                None
            } else {
                Some(
                    number(step_text)
                        .filter(|value| *value > 0.0)
                        .unwrap_or(1.0),
                )
            },
            base: number(min_text)
                .or_else(|| number(value_text))
                .unwrap_or(0.0),
            precision: precision(min_text)
                .max(precision(value_text))
                .max(precision(step_text)),
        })
    }

    pub fn range_value(&self) -> Option<f64> {
        let constraints = self.range_constraints()?;
        Some(match &self.special_data {
            SpecialElementData::RangeInput(input) => input.value,
            _ => constraints.parse(self.attr(local_name!("value")).unwrap_or("")),
        })
    }

    pub(crate) fn sync_range_attribute(&mut self, attribute: &str) {
        let Some(constraints) = self.range_constraints() else {
            return;
        };
        let (current, dirty) = match &self.special_data {
            SpecialElementData::RangeInput(input) => (Some(input.value), input.dirty),
            SpecialElementData::TextInput(input) => {
                (number(&input.editor.text().to_string()), input.dirty_value)
            }
            _ => (None, false),
        };
        let value = if current.is_none() || (!dirty && attribute == "value") {
            constraints.parse(self.attr(local_name!("value")).unwrap_or(""))
        } else {
            constraints.sanitize(current)
        };
        self.special_data = SpecialElementData::RangeInput(RangeInput { value, dirty });
    }

    pub fn set_range_value(&mut self, value: &str) {
        let Some(constraints) = self.range_constraints() else {
            return;
        };
        self.special_data = SpecialElementData::RangeInput(RangeInput {
            value: constraints.parse(value),
            dirty: true,
        });
    }
}

impl Node {
    pub fn range_part_style(
        &self,
        pseudo: &style::selector_parser::PseudoElement,
    ) -> Option<style::servo_arc::Arc<style::properties::ComputedValues>> {
        self.try_stylo_element_data()?
            .get()?
            .styles
            .pseudos
            .get(pseudo)
            .cloned()
    }

    /// Resolve the border and padding of a range part in its containing box.
    pub fn range_part_insets(
        style: &style::properties::ComputedValues,
        containing_width: f64,
    ) -> (taffy::Rect<f32>, taffy::Rect<f32>) {
        use style::values::computed::{BorderSideWidth, CSSPixelLength};
        use style::values::specified::border::BorderStyle;

        let border = style.get_border();
        let padding = style.get_padding();
        let basis = CSSPixelLength::new(containing_width as f32);
        let border_width = |width: &BorderSideWidth, style: BorderStyle| {
            if style.none_or_hidden() { 0.0 } else { width.0.to_f32_px() }
        };
        (
            taffy::Rect {
                left: border_width(&border.border_left_width, border.border_left_style),
                right: border_width(&border.border_right_width, border.border_right_style),
                top: border_width(&border.border_top_width, border.border_top_style),
                bottom: border_width(&border.border_bottom_width, border.border_bottom_style),
            },
            taffy::Rect {
                left: padding.padding_left.0.resolve(basis).px(),
                right: padding.padding_right.0.resolve(basis).px(),
                top: padding.padding_top.0.resolve(basis).px(),
                bottom: padding.padding_bottom.0.resolve(basis).px(),
            },
        )
    }

    pub fn range_part_size(
        &self,
        pseudo: &style::selector_parser::PseudoElement,
        box_size: kurbo::Size,
        default_size: kurbo::Size,
    ) -> kurbo::Size {
        use style::values::computed::{CSSPixelLength, Size};

        let Some(style) = self.range_part_style(pseudo) else {
            return default_size;
        };
        let resolve = |length, basis: f64, fallback| match length {
            Size::LengthPercentage(value) => {
                value.0.resolve(CSSPixelLength::new(basis as f32)).px() as f64
            }
            _ => fallback,
        };
        let mut size = kurbo::Size::new(
            resolve(style.clone_width(), box_size.width, default_size.width),
            resolve(style.clone_height(), box_size.height, default_size.height),
        );
        if style.clone_box_sizing() == style::computed_values::box_sizing::T::ContentBox {
            use style::values::generics::length::GenericSize;
            let (border, padding) = Self::range_part_insets(&style, box_size.width);
            if matches!(style.clone_width(), GenericSize::LengthPercentage(_)) {
                size.width += f64::from(border.left + border.right + padding.left + padding.right);
            }
            if matches!(style.clone_height(), GenericSize::LengthPercentage(_)) {
                size.height += f64::from(border.top + border.bottom + padding.top + padding.bottom);
            }
        }
        size
    }

    /// The painted thumb and pointer travel use the same authored dimensions in CSS pixels.
    pub fn range_thumb_size(&self, box_size: kurbo::Size) -> kurbo::Size {
        let side = RANGE_THUMB_SIZE.min(box_size.width).min(box_size.height);
        self.range_part_size(
            &style::selector_parser::PseudoElement::SliderThumb,
            box_size,
            kurbo::Size::new(side, side),
        )
    }

    /// Endpoints on the range axis, relative to the input's border box.
    pub fn range_travel(&self, box_size: kurbo::Size, thumb_size: kurbo::Size) -> (f64, f64) {
        let (vertical, _) = self.range_axis();
        let (length, thumb) = if vertical {
            (box_size.height, thumb_size.height)
        } else {
            (box_size.width, thumb_size.width)
        };
        let inset = (thumb / 2.0).min(length / 2.0);
        (inset, length - inset)
    }

    pub fn range_axis(&self) -> (bool, bool) {
        self.primary_styles().map_or((false, false), |style| {
            let wm = style.writing_mode;
            (wm.is_vertical(), !wm.is_bidi_ltr())
        })
    }
}

impl Node {
    /// Native number buttons and hit defaults share this element-local CSS rectangle.
    /// Disabled/read-only controls have no interactive decoration.
    pub fn number_stepper_rect(&self) -> Option<kurbo::Rect> {
        let element = self.element_data()?;
        if !element.attr(local_name!("type")).is_some_and(|kind| kind.eq_ignore_ascii_case("number"))
            || element.attr(local_name!("readonly")).is_some()
            || element.element_state.contains(style_dom::ElementState::DISABLED)
            || matches!(
                self.primary_styles()?.clone_appearance(),
                style::values::specified::Appearance::Textfield
                    | style::values::specified::Appearance::None
            )
        { return None; }
        let layout = self.final_layout();
        let text = element.text_input_data()?.editor.try_layout()?;
        let height = (text.height() / text.scale()).min(layout.content_box_height()).max(0.0) as f64;
        let width = 15.0_f64.min(layout.content_box_width() as f64).max(0.0);
        let right = (layout.size.width - layout.border.right - layout.padding.right) as f64;
        let top = (layout.border.top + layout.padding.top) as f64
            + (layout.content_box_height() as f64 - height) / 2.0;
        Some(kurbo::Rect::new(right - width, top, right, top + height))
    }
}

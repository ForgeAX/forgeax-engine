//! HTML form-control state, constraint validation, and W3C Selectors Level 4
//! pseudo-class evaluation (`:disabled`, `:enabled`, `:required`, `:optional`,
//! `:read-only`, `:read-write`, `:placeholder-shown`, `:indeterminate`,
//! `:in-range`, `:out-of-range`, `:valid`, `:invalid`, `:open`, `:focus-within`,
//! `:lang()`, `:defined`).
//!
//! References:
//! - WHATWG HTML §4.10.16 (`<fieldset>` disabled descendants & first `<legend>` exemption)
//! - WHATWG HTML §4.10.18.5 (Enabling and disabling form controls)
//! - WHATWG HTML §4.10.21 (Constraint validation)
//! - WHATWG HTML §4.16.3 (Pseudo-classes)
//! - W3C Selectors Level 4 §7.1 (`:lang()`), §8.5 (`:focus-within`)

use blitz_traits::node_id::NodeId;
use markup5ever::{LocalName, local_name, ns};
use style_dom::ElementState;

use super::{ElementData, Node};
use crate::document::valid_number_value;

/// Parsed state of an HTML `<progress>` element per WHATWG HTML §4.10.14.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ProgressState {
    /// No `value` attribute is present (indeterminate progress bar).
    Indeterminate,
    /// Determinate progress ratio clamped to `[0.0, 1.0]`.
    Determinate(f64),
}

/// Optimum-value region of an HTML `<meter>` element per WHATWG HTML §4.10.15.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MeterRegion {
    /// Value lies in the optimal region (`:-moz-meter-optimum`).
    Optimum,
    /// Value lies in a suboptimal region (`:-moz-meter-sub-optimum`).
    Suboptimal,
    /// Value lies in the even-less-good region (`:-moz-meter-sub-sub-optimum`).
    EvenLessGood,
}

/// Parsed state of an HTML `<meter>` element per WHATWG HTML §4.10.15.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeterState {
    /// Normalized fill position `(value - min) / (max - min)` in `[0.0, 1.0]`.
    pub ratio: f64,
    /// Semantic threshold region determined by `low`, `high`, and `optimum`.
    pub region: MeterRegion,
}

fn parse_html_float(raw: Option<&str>) -> Option<f64> {
    raw.and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

impl ElementData {
    /// Evaluates `<progress>` state per WHATWG HTML §4.10.14.
    pub fn progress_state(&self) -> Option<ProgressState> {
        if self.name.local != local_name!("progress") {
            return None;
        }
        let Some(raw_value) = self.attr(local_name!("value")) else {
            return Some(ProgressState::Indeterminate);
        };
        let max = parse_html_float(self.attr(local_name!("max")))
            .filter(|&v| v > 0.0)
            .unwrap_or(1.0);
        let value = parse_html_float(Some(raw_value))
            .map(|v| v.clamp(0.0, max))
            .unwrap_or(0.0);
        Some(ProgressState::Determinate((value / max).clamp(0.0, 1.0)))
    }

    /// Evaluates `<meter>` normalized fill ratio and semantic region per
    /// WHATWG HTML §4.10.15 (matching Blink `HTMLMeterElement::GetGaugeRegion`
    /// and Gecko `HTMLMeterElement::UpdateState`).
    pub fn meter_state(&self) -> Option<MeterState> {
        if self.name.local != local_name!("meter") {
            return None;
        }
        let min = parse_html_float(self.attr(local_name!("min"))).unwrap_or(0.0);
        let max = parse_html_float(self.attr(local_name!("max")))
            .unwrap_or(1.0)
            .max(min);
        let value = parse_html_float(self.attr(local_name!("value")))
            .unwrap_or(0.0)
            .clamp(min, max);
        let low = parse_html_float(self.attr(local_name!("low")))
            .unwrap_or(min)
            .clamp(min, max);
        let high = parse_html_float(self.attr(local_name!("high")))
            .unwrap_or(max)
            .clamp(low, max);
        let optimum = parse_html_float(self.attr(local_name!("optimum")))
            .unwrap_or((min + max) / 2.0)
            .clamp(min, max);

        let ratio = if max > min {
            ((value - min) / (max - min)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let region = if optimum < low {
            if value <= low {
                MeterRegion::Optimum
            } else if value <= high {
                MeterRegion::Suboptimal
            } else {
                MeterRegion::EvenLessGood
            }
        } else if optimum > high {
            if value >= high {
                MeterRegion::Optimum
            } else if value >= low {
                MeterRegion::Suboptimal
            } else {
                MeterRegion::EvenLessGood
            }
        } else if value >= low && value <= high {
            MeterRegion::Optimum
        } else {
            MeterRegion::Suboptimal
        };

        Some(MeterState { ratio, region })
    }
    /// Whether this element is a text-entry `<input>` or `<textarea>` that accepts
    /// `readonly` / `placeholder` and is mutable (`:read-write`) when neither
    /// `readonly` nor disabled.
    fn is_text_or_temporal_input(&self) -> bool {
        if self.name.local == local_name!("textarea") {
            return true;
        }
        let Some(kind) = self.normalized_input_type() else {
            return false;
        };
        !matches!(
            kind,
            "hidden"
                | "range"
                | "color"
                | "checkbox"
                | "radio"
                | "file"
                | "submit"
                | "image"
                | "reset"
                | "button"
        )
    }

    /// Whether this element supports the `placeholder` attribute (HTML §4.10.5).
    fn supports_placeholder(&self) -> bool {
        if self.name.local == local_name!("textarea") {
            return true;
        }
        let Some(kind) = self.normalized_input_type() else {
            return false;
        };
        matches!(
            kind,
            "text" | "search" | "url" | "tel" | "email" | "password" | "number"
        )
    }

    /// Whether this element supports the `required` attribute (`:required` / `:optional`).
    pub(crate) fn is_required_capable(&self) -> bool {
        match self.name.local.as_ref() {
            "select" | "textarea" => true,
            "input" => {
                let kind = self.normalized_input_type().unwrap_or("text");
                !matches!(
                    kind,
                    "hidden" | "range" | "color" | "button" | "submit" | "reset" | "image"
                )
            }
            _ => false,
        }
    }

    /// Whether this element is a standard HTML element (non-custom, non-hyphenated),
    /// which is always `:defined` per HTML §4.16.3.
    pub(crate) fn is_defined_element(&self) -> bool {
        !self.name.local.contains('-')
    }
}

impl Node {
    /// Returns the first HTML `<legend>` element child of a `<fieldset>` in DOM order
    /// (WHATWG HTML §4.10.16). Note that disabled-fieldset exemption checks the first
    /// DOM `<legend>` child regardless of whether it is rendered or floated.
    fn first_legend_child_id(&self) -> Option<NodeId> {
        self.children.iter().copied().find(|&child_id| {
            self.with(child_id)
                .element_data()
                .is_some_and(|el| el.name.local == local_name!("legend"))
        })
    }

    /// Whether this element is *actually disabled* per WHATWG HTML §4.10.18.5 & §4.16.3:
    /// - Any `can_be_disabled()` element (`button`, `input`, `select`, `textarea`, `fieldset`,
    ///   `optgroup`, `option`) with its own `disabled` attribute;
    /// - An `<option>` whose parent is `<optgroup disabled>`;
    /// - A form control (`button`, `input`, `select`, `textarea`, `fieldset`) that is a
    ///   descendant of a `<fieldset disabled>` ancestor and NOT a descendant of that
    ///   `<fieldset>`'s first `<legend>` child element.
    pub fn is_actually_disabled(&self) -> bool {
        let Some(el) = self.element_data() else {
            return false;
        };
        if !el.can_be_disabled() {
            return false;
        }
        if el.has_attr(local_name!("disabled")) {
            return true;
        }
        let tag = &el.name.local;
        if *tag == local_name!("option") {
            return self.parent.is_some_and(|pid| {
                self.with(pid).element_data().is_some_and(|pel| {
                    pel.name.local == local_name!("optgroup")
                        && pel.has_attr(local_name!("disabled"))
                })
            });
        }
        if matches!(
            tag.as_ref(),
            "button" | "input" | "select" | "textarea" | "fieldset"
        ) {
            let mut child_on_path = self.id;
            let mut cursor = self.parent;
            while let Some(anc_id) = cursor {
                let anc = self.with(anc_id);
                if let Some(anc_el) = anc.element_data() {
                    if anc_el.name.local == local_name!("fieldset")
                        && anc_el.has_attr(local_name!("disabled"))
                        && anc.first_legend_child_id() != Some(child_on_path)
                    {
                        return true;
                    }
                }
                child_on_path = anc_id;
                cursor = anc.parent;
            }
        }
        false
    }

    /// `:enabled` per WHATWG HTML §4.16.3.
    pub fn is_actually_enabled(&self) -> bool {
        self.element_data().is_some_and(|el| el.can_be_disabled()) && !self.is_actually_disabled()
    }

    /// `:required` per WHATWG HTML §4.16.3.
    pub fn is_required(&self) -> bool {
        self.element_data().is_some_and(|el| {
            el.is_required_capable() && el.has_attr(local_name!("required"))
        })
    }

    /// `:optional` per WHATWG HTML §4.16.3.
    pub fn is_optional(&self) -> bool {
        self.element_data().is_some_and(|el| {
            el.is_required_capable() && !el.has_attr(local_name!("required"))
        })
    }

    /// Whether this element is editable via `contenteditable` (inherited from ancestors).
    fn is_content_editable(&self) -> bool {
        let mut cursor = Some(self.id);
        while let Some(id) = cursor {
            let node = self.with(id);
            if let Some(val) = node
                .element_data()
                .and_then(|el| el.attr(LocalName::from("contenteditable")))
            {
                if val.is_empty()
                    || val.eq_ignore_ascii_case("true")
                    || val.eq_ignore_ascii_case("plaintext-only")
                {
                    return true;
                }
                if val.eq_ignore_ascii_case("false") {
                    return false;
                }
            }
            cursor = node.parent;
        }
        false
    }

    /// `:read-write` per WHATWG HTML §4.16.3.
    pub fn is_read_write(&self) -> bool {
        let Some(el) = self.element_data() else {
            return false;
        };
        if el.is_text_or_temporal_input() {
            return !el.has_attr(local_name!("readonly")) && !self.is_actually_disabled();
        }
        self.is_content_editable()
    }

    /// `:read-only` per WHATWG HTML §4.16.3.
    pub fn is_read_only(&self) -> bool {
        self.is_element() && !self.is_read_write()
    }

    /// Reads the current text value of a text-like `<input>` or `<textarea>` directly
    /// from the node without requiring `&BaseDocument`.
    fn current_text_value(&self) -> Option<String> {
        let el = self.element_data()?;
        let multiline = el.text_input_is_multiline()?;
        Some(match el.text_input_data() {
            Some(input) => input.editor.text().to_string(),
            None if multiline => self.text_content(),
            None => el.attr(local_name!("value")).unwrap_or("").to_string(),
        })
    }

    /// `:placeholder-shown` per WHATWG HTML §4.16.3.
    pub fn is_placeholder_shown(&self) -> bool {
        let Some(el) = self.element_data() else {
            return false;
        };
        if !el.supports_placeholder() {
            return false;
        }
        let has_placeholder = el
            .attr(local_name!("placeholder"))
            .is_some_and(|p| !p.is_empty());
        if !has_placeholder {
            return false;
        }
        self.current_text_value()
            .is_some_and(|val| val.is_empty())
    }

    /// `:indeterminate` per WHATWG HTML §4.16.3.
    pub fn is_indeterminate(&self) -> bool {
        self.element_data()
            .and_then(ElementData::progress_state)
            == Some(ProgressState::Indeterminate)
    }

    /// Semantic region of a `<meter>` element (`:-moz-meter-optimum`,
    /// `:-moz-meter-sub-optimum`, `:-moz-meter-sub-sub-optimum`).
    pub fn meter_region(&self) -> Option<MeterRegion> {
        self.element_data()
            .and_then(ElementData::meter_state)
            .map(|state| state.region)
    }

    /// `:open` per WHATWG HTML §4.16.3 (`<details open>`, `<dialog open>`).
    pub fn is_open_state(&self) -> bool {
        self.element_data().is_some_and(|el| {
            matches!(el.name.local.as_ref(), "details" | "dialog")
                && el.has_attr(local_name!("open"))
        })
    }

    /// Whether this node has a `<datalist>` ancestor (barred from constraint validation).
    fn has_datalist_ancestor(&self) -> bool {
        let mut cursor = self.parent;
        while let Some(id) = cursor {
            let node = self.with(id);
            if node
                .element_data()
                .is_some_and(|el| el.name.local == local_name!("datalist"))
            {
                return true;
            }
            cursor = node.parent;
        }
        false
    }

    /// Whether this element is a single-control candidate for constraint validation
    /// per WHATWG HTML §4.10.21.1.
    fn is_constraint_validation_candidate(&self) -> bool {
        let Some(el) = self.element_data() else {
            return false;
        };
        if self.is_actually_disabled() || self.has_datalist_ancestor() {
            return false;
        }
        match el.name.local.as_ref() {
            "button" => el.is_submit_button(),
            "select" => true,
            "textarea" => !el.has_attr(local_name!("readonly")),
            "input" => {
                let kind = el.normalized_input_type().unwrap_or("text");
                if matches!(kind, "hidden" | "reset" | "button") {
                    return false;
                }
                if el.is_text_or_temporal_input() && el.has_attr(local_name!("readonly")) {
                    return false;
                }
                true
            }
            _ => false,
        }
    }

    /// Evaluates range status for elements with range limitations (`<input type="number">`
    /// with `min` or `max`, and `<input type="range">`).
    /// Returns `Some(true)` for `:in-range`, `Some(false)` for `:out-of-range`, and `None`
    /// if the element does not have range limitations.
    fn range_check(&self) -> Option<bool> {
        if !self.is_constraint_validation_candidate() {
            return None;
        }
        let el = self.element_data()?;
        let kind = el.normalized_input_type()?;
        if kind == "range" {
            // HTML `<input type="range">` always clamps its value within [min, max].
            return Some(true);
        }
        if kind != "number" {
            return None;
        }
        let min = el
            .attr(local_name!("min"))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite());
        let max = el
            .attr(local_name!("max"))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite());
        if min.is_none() && max.is_none() {
            return None;
        }
        let text = self.current_text_value().unwrap_or_default();
        if text.is_empty() || !valid_number_value(&text) {
            // Empty or unparseable values do not suffer from underflow/overflow.
            return Some(true);
        }
        let Ok(val) = text.parse::<f64>() else {
            return Some(true);
        };
        let underflow = min.is_some_and(|m| val < m);
        let overflow = max.is_some_and(|m| val > m);
        Some(!underflow && !overflow)
    }

    /// `:in-range` per WHATWG HTML §4.16.3.
    pub fn is_in_range(&self) -> bool {
        self.range_check() == Some(true)
    }

    /// `:out-of-range` per WHATWG HTML §4.16.3.
    pub fn is_out_of_range(&self) -> bool {
        self.range_check() == Some(false)
    }

    /// Resolves the selected `<option>`'s value for a `<select>` element without
    /// requiring `&BaseDocument`.
    fn select_current_value(&self) -> String {
        fn collect_options(node: &Node, out: &mut Vec<NodeId>) {
            for &cid in &node.children {
                let child = node.with(cid);
                let Some(el) = child.element_data() else {
                    continue;
                };
                match el.name.local.as_ref() {
                    "option" => out.push(cid),
                    "optgroup" => collect_options(child, out),
                    _ => {}
                }
            }
        }
        let mut options = Vec::new();
        collect_options(self, &mut options);
        let select_el = self.element_data();
        let is_multiple = select_el.is_some_and(|el| el.select_is_multiple());
        let is_listbox = select_el.is_some_and(|el| el.select_is_listbox());
        let is_checked = |&oid: &NodeId| {
            self.with(oid)
                .element_data()
                .is_some_and(|el| el.element_state.contains(ElementState::CHECKED))
        };
        let selected_id = if is_multiple {
            options.iter().copied().find(is_checked)
        } else {
            options.iter().rev().copied().find(is_checked)
        }
        .or_else(|| {
            let allow_empty = is_listbox
                || select_el
                    .and_then(|el| el.select_data())
                    .is_some_and(|s| s.allow_empty);
            if allow_empty {
                None
            } else {
                options
                    .iter()
                    .copied()
                    .find(|&oid| !self.with(oid).is_actually_disabled())
            }
        });
        let Some(oid) = selected_id else {
            return String::new();
        };
        let opt = self.with(oid);
        opt.attr(local_name!("value"))
            .map(str::to_string)
            .unwrap_or_else(|| {
                opt.text_content()
                    .split_ascii_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
    }

    /// Whether a single constraint-validation candidate is currently valid.
    fn is_single_control_valid(&self) -> bool {
        let Some(el) = self.element_data() else {
            return true;
        };
        let required = el.has_attr(local_name!("required"));
        match el.name.local.as_ref() {
            "button" => true,
            "select" => !required || !self.select_current_value().is_empty(),
            "textarea" => {
                let val = self.current_text_value().unwrap_or_default();
                if required && val.is_empty() {
                    return false;
                }
                check_length_constraints(el, &val)
            }
            "input" => {
                let kind = el.normalized_input_type().unwrap_or("text");
                if kind == "checkbox" {
                    return !required || el.checkbox_input_checked() == Some(true);
                }
                if kind == "radio" {
                    return !required || el.checkbox_input_checked() == Some(true);
                }
                if matches!(kind, "range" | "color") {
                    return true;
                }
                let val = self.current_text_value().unwrap_or_default();
                if kind == "number" {
                    if !val.is_empty() && !valid_number_value(&val) {
                        return false;
                    }
                    if required && val.is_empty() {
                        return false;
                    }
                    if self.range_check() == Some(false) {
                        return false;
                    }
                    return true;
                }
                if required && val.is_empty() {
                    return false;
                }
                if !val.is_empty() {
                    if kind == "email" && !is_valid_email_value(el, &val) {
                        return false;
                    }
                    if kind == "url" && !is_valid_url_value(&val) {
                        return false;
                    }
                }
                check_length_constraints(el, &val)
            }
            _ => true,
        }
    }

    /// Whether any descendant constraint-validation candidate is invalid (for `<form>` / `<fieldset>`).
    fn has_invalid_descendant(&self) -> bool {
        let mut stack: Vec<NodeId> = self.children.iter().copied().collect();
        while let Some(id) = stack.pop() {
            let node = self.with(id);
            if node.is_constraint_validation_candidate() && !node.is_single_control_valid() {
                return true;
            }
            stack.extend(node.children.iter().copied());
        }
        false
    }

    /// Returns `Some(true)` if the element matches `:valid`, `Some(false)` if it matches
    /// `:invalid`, and `None` if neither applies (WHATWG HTML §4.16.3).
    pub fn constraint_validity(&self) -> Option<bool> {
        let el = self.element_data()?;
        if matches!(el.name.local.as_ref(), "form" | "fieldset") {
            return Some(!self.has_invalid_descendant());
        }
        if self.is_constraint_validation_candidate() {
            return Some(self.is_single_control_valid());
        }
        None
    }

    /// `:focus-within` per W3C Selectors Level 4 §8.5.
    pub fn is_focus_within(&self) -> bool {
        if self
            .element_data()
            .is_some_and(|el| el.element_state.contains(ElementState::FOCUS))
        {
            return true;
        }
        let mut stack: Vec<NodeId> = self.flat_children().to_vec();
        while let Some(id) = stack.pop() {
            let node = self.with(id);
            if node
                .element_data()
                .is_some_and(|el| el.element_state.contains(ElementState::FOCUS))
            {
                return true;
            }
            stack.extend_from_slice(node.flat_children());
        }
        false
    }

    /// Reads the element's own `xml:lang` (preferred) or HTML `lang` attribute.
    pub fn own_lang_attr(&self) -> Option<&str> {
        let el = self.element_data()?;
        let mut html_lang: Option<&str> = None;
        for attr in el.attrs() {
            if attr.name.local == local_name!("lang") {
                if attr.name.ns == ns!(xml) {
                    return Some(attr.value.as_str());
                } else if attr.name.ns == ns!() {
                    html_lang = Some(attr.value.as_str());
                }
            }
        }
        html_lang
    }

    /// Resolves the inherited BCP 47 language tag by walking up ancestors
    /// (HTML §3.2.6.2).
    pub fn resolved_lang(&self) -> Option<&str> {
        let mut cursor = Some(self.id);
        while let Some(id) = cursor {
            let node = self.with(id);
            if let Some(lang) = node.own_lang_attr() {
                return (!lang.is_empty()).then_some(lang);
            }
            cursor = node.parent;
        }
        None
    }

    /// Computes the full `ElementState` bitmask for Stylo's style sharing cache,
    /// invalidation, and selector matching (matching Gecko/Servo's `Element::State()`).
    pub fn computed_element_state(&self) -> ElementState {
        let Some(el) = self.element_data() else {
            return ElementState::empty();
        };
        let mut state = el.element_state;

        state.remove(
            ElementState::DISABLED_STATES
                | ElementState::REQUIRED_STATES
                | ElementState::VALID
                | ElementState::INVALID
                | ElementState::READONLY
                | ElementState::READWRITE
                | ElementState::PLACEHOLDER_SHOWN
                | ElementState::INDETERMINATE
                | ElementState::INRANGE
                | ElementState::OUTOFRANGE
                | ElementState::OPEN
                | ElementState::FOCUS_WITHIN
                | ElementState::DEFINED
                | ElementState::OPTIMUM
                | ElementState::SUB_OPTIMUM
                | ElementState::SUB_SUB_OPTIMUM,
        );

        if el.is_defined_element() {
            state.insert(ElementState::DEFINED);
        }
        if el.can_be_disabled() {
            if self.is_actually_disabled() {
                state.insert(ElementState::DISABLED);
            } else {
                state.insert(ElementState::ENABLED);
            }
        }
        if el.is_required_capable() {
            if el.has_attr(local_name!("required")) {
                state.insert(ElementState::REQUIRED);
            } else {
                state.insert(ElementState::OPTIONAL_);
            }
        }
        if self.is_read_write() {
            state.insert(ElementState::READWRITE);
        } else {
            state.insert(ElementState::READONLY);
        }
        if self.is_placeholder_shown() {
            state.insert(ElementState::PLACEHOLDER_SHOWN);
        }
        if self.is_indeterminate() {
            state.insert(ElementState::INDETERMINATE);
        }
        if let Some(region) = self.meter_region() {
            state.insert(match region {
                MeterRegion::Optimum => ElementState::OPTIMUM,
                MeterRegion::Suboptimal => ElementState::SUB_OPTIMUM,
                MeterRegion::EvenLessGood => ElementState::SUB_SUB_OPTIMUM,
            });
        }
        if self.is_open_state() {
            state.insert(ElementState::OPEN);
        }
        if let Some(in_range) = self.range_check() {
            if in_range {
                state.insert(ElementState::INRANGE);
            } else {
                state.insert(ElementState::OUTOFRANGE);
            }
        }
        if let Some(valid) = self.constraint_validity() {
            if valid {
                state.insert(ElementState::VALID);
            } else {
                state.insert(ElementState::INVALID);
            }
        }
        if self.is_focus_within() {
            state.insert(ElementState::FOCUS_WITHIN);
        }

        state
    }
}

/// BCP 47 extended language range matching for CSS `:lang()` (Selectors 4 §7.1).
pub(crate) fn matches_lang_tag(element_lang: &str, range: &str) -> bool {
    let element_lang = element_lang.trim();
    let range = range.trim();
    if element_lang.is_empty() || range.is_empty() {
        return false;
    }
    if range == "*" {
        return true;
    }
    if element_lang.eq_ignore_ascii_case(range) {
        return true;
    }
    let prefix_len = range.len();
    element_lang.len() > prefix_len
        && element_lang.as_bytes()[prefix_len] == b'-'
        && element_lang[..prefix_len].eq_ignore_ascii_case(range)
}

fn check_length_constraints(el: &ElementData, val: &str) -> bool {
    if val.is_empty() {
        return true;
    }
    let char_len = val.chars().count();
    if let Some(min_len) = el
        .attr(LocalName::from("minlength"))
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if char_len < min_len {
            return false;
        }
    }
    if let Some(max_len) = el
        .attr(LocalName::from("maxlength"))
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if char_len > max_len {
            return false;
        }
    }
    true
}

fn is_single_email_valid(val: &str) -> bool {
    let Some((local, domain)) = val.split_once('@') else {
        return false;
    };
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || local.bytes().any(|b| b.is_ascii_whitespace())
        || domain.bytes().any(|b| b.is_ascii_whitespace())
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains("..")
    {
        return false;
    }
    true
}

fn is_valid_email_value(el: &ElementData, val: &str) -> bool {
    if el.has_attr(local_name!("multiple")) {
        return val.split(',').all(|part| is_single_email_valid(part.trim()));
    }
    is_single_email_valid(val)
}

fn is_valid_url_value(val: &str) -> bool {
    url::Url::parse(val.trim()).is_ok()
}

#[cfg(test)]
mod tests {
    use crate::{Attribute, BaseDocument, DocumentConfig, qual_name};
    use blitz_traits::shell::{ColorScheme, Viewport};

    fn make_doc(css: &str) -> BaseDocument {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(css);
        doc
    }

    fn attr(name: &str, value: &str) -> Attribute {
        Attribute {
            name: markup5ever::QualName::new(None, markup5ever::ns!(), markup5ever::LocalName::from(name)),
            value: value.to_string(),
        }
    }

    fn text_color_rgb(doc: &BaseDocument, id: blitz_traits::node_id::NodeId) -> (u8, u8, u8) {
        let c = doc.nodes[id].primary_styles().unwrap().clone_color();
        let srgb = c.to_color_space(style::color::ColorSpace::Srgb);
        (
            (srgb.components.0 * 255.0).round() as u8,
            (srgb.components.1 * 255.0).round() as u8,
            (srgb.components.2 * 255.0).round() as u8,
        )
    }

    #[test]
    fn disabled_fieldset_cascades_to_descendants_except_first_legend() {
        let mut doc = make_doc(
            "fieldset:disabled { color: rgb(10, 20, 30); } \
             button:disabled, input:disabled { color: rgb(200, 0, 0); } \
             button:enabled, input:enabled { color: rgb(0, 200, 0); }",
        );
        let root_id = doc.root_node().id;
        let (fs, legend_btn, body_input, second_legend_btn) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![]);
            let fs = m.create_element(qual_name!("fieldset", html), vec![attr("disabled", "")]);
            let legend1 = m.create_element(qual_name!("legend", html), vec![]);
            let legend_btn = m.create_element(qual_name!("button", html), vec![]);
            let body_input = m.create_element(qual_name!("input", html), vec![]);
            let legend2 = m.create_element(qual_name!("legend", html), vec![]);
            let second_legend_btn = m.create_element(qual_name!("button", html), vec![]);
            m.append_children(legend1, &[legend_btn]);
            m.append_children(legend2, &[second_legend_btn]);
            m.append_children(fs, &[legend1, body_input, legend2]);
            m.append_children(body, &[fs]);
            m.append_children(html, &[body]);
            m.append_children(root_id, &[html]);
            (fs, legend_btn, body_input, second_legend_btn)
        };
        doc.resolve(0.0);

        assert_eq!(text_color_rgb(&doc, fs), (10, 20, 30));
        assert_eq!(
            text_color_rgb(&doc, legend_btn),
            (0, 200, 0),
            "control in first legend must remain :enabled"
        );
        assert_eq!(
            text_color_rgb(&doc, body_input),
            (200, 0, 0),
            "control in disabled fieldset body must match :disabled"
        );
        assert_eq!(
            text_color_rgb(&doc, second_legend_btn),
            (200, 0, 0),
            "control in second legend must match :disabled"
        );
    }

    #[test]
    fn optgroup_disabled_cascades_to_child_options() {
        let mut doc = make_doc(
            "optgroup:disabled { color: rgb(11, 22, 33); } \
             option:disabled { color: rgb(210, 0, 0); } \
             option:enabled { color: rgb(0, 210, 0); }",
        );
        let root_id = doc.root_node().id;
        let (og, opt_in_disabled_og, opt_enabled) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![]);
            let select = m.create_element(qual_name!("select", html), vec![]);
            let og = m.create_element(qual_name!("optgroup", html), vec![attr("disabled", "")]);
            let opt1 = m.create_element(qual_name!("option", html), vec![]);
            let opt2 = m.create_element(qual_name!("option", html), vec![]);
            m.append_children(og, &[opt1]);
            m.append_children(select, &[og, opt2]);
            m.append_children(body, &[select]);
            m.append_children(html, &[body]);
            m.append_children(root_id, &[html]);
            (og, opt1, opt2)
        };
        doc.resolve(0.0);

        assert!(doc.nodes[og].is_actually_disabled());
        assert!(doc.nodes[opt_in_disabled_og].is_actually_disabled());
        assert!(doc.nodes[opt_enabled].is_actually_enabled());
    }

    #[test]
    fn form_constraint_and_state_pseudo_classes_match_spec() {
        let mut doc = make_doc(
            "form:invalid { color: rgb(255, 0, 0); } \
             form:valid { color: rgb(0, 255, 0); } \
             input:required:invalid { color: rgb(200, 10, 10); } \
             input:optional:valid { color: rgb(10, 200, 10); } \
             input:read-only { color: rgb(100, 100, 100); } \
             input:placeholder-shown { background-color: rgb(1, 2, 3); } \
             input[type=number]:out-of-range { color: rgb(250, 128, 0); } \
             input[type=number]:in-range { color: rgb(0, 128, 250); } \
             progress:indeterminate { color: rgb(90, 80, 70); } \
             details:open { color: rgb(40, 50, 60); } \
             p:lang(en) { color: rgb(12, 34, 56); }",
        );
        let root_id = doc.root_node().id;
        let (form, req_empty, opt_ok, ro_input, num_oor, num_ir, prog, det, p_en) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![attr("lang", "en-US")]);
            let body = m.create_element(qual_name!("body", html), vec![]);
            let form = m.create_element(qual_name!("form", html), vec![]);
            let req_empty = m.create_element(
                qual_name!("input", html),
                vec![attr("required", ""), attr("placeholder", "Enter...")],
            );
            let opt_ok = m.create_element(qual_name!("input", html), vec![attr("value", "ok")]);
            let ro_input = m.create_element(
                qual_name!("input", html),
                vec![attr("readonly", ""), attr("value", "locked")],
            );
            let num_oor = m.create_element(
                qual_name!("input", html),
                vec![
                    attr("type", "number"),
                    attr("min", "0"),
                    attr("max", "10"),
                    attr("value", "42"),
                ],
            );
            let num_ir = m.create_element(
                qual_name!("input", html),
                vec![
                    attr("type", "number"),
                    attr("min", "0"),
                    attr("max", "10"),
                    attr("value", "5"),
                ],
            );
            let prog = m.create_element(qual_name!("progress", html), vec![]);
            let det = m.create_element(qual_name!("details", html), vec![attr("open", "")]);
            let p_en = m.create_element(qual_name!("p", html), vec![]);
            m.append_children(form, &[req_empty, opt_ok, ro_input, num_oor, num_ir]);
            m.append_children(body, &[form, prog, det, p_en]);
            m.append_children(html, &[body]);
            m.append_children(root_id, &[html]);
            (form, req_empty, opt_ok, ro_input, num_oor, num_ir, prog, det, p_en)
        };
        doc.resolve(0.0);

        assert_eq!(text_color_rgb(&doc, form), (255, 0, 0));
        assert_eq!(text_color_rgb(&doc, req_empty), (200, 10, 10));
        assert!(doc.nodes[req_empty].is_placeholder_shown());
        assert_eq!(text_color_rgb(&doc, opt_ok), (10, 200, 10));
        assert_eq!(text_color_rgb(&doc, ro_input), (100, 100, 100));
        assert_eq!(text_color_rgb(&doc, num_oor), (250, 128, 0));
        assert_eq!(text_color_rgb(&doc, num_ir), (0, 128, 250));
        assert_eq!(text_color_rgb(&doc, prog), (90, 80, 70));
        assert_eq!(text_color_rgb(&doc, det), (40, 50, 60));
        assert_eq!(text_color_rgb(&doc, p_en), (12, 34, 56));
    }

    #[test]
    fn input_type_normalization_handles_unknown_and_mixed_case_keywords() {
        let mut doc = make_doc("");
        let root_id = doc.root_node().id;
        let (
            omitted,
            unknown,
            upper_text,
            upper_hidden,
            upper_check,
            upper_radio,
            upper_submit,
            upper_reset,
            upper_button,
            upper_number,
        ) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![]);
            let omitted = m.create_element(qual_name!("input", html), vec![]);
            let unknown = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "unknown-probe"), attr("value", "fallback")],
            );
            let upper_text = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "TEXT"), attr("placeholder", "hi")],
            );
            let upper_hidden = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "HIDDEN")],
            );
            let upper_check = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "CHECKBOX"), attr("checked", "")],
            );
            let upper_radio = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "RADIO"), attr("name", "g")],
            );
            let upper_submit = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "SUBMIT")],
            );
            let upper_reset = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "RESET")],
            );
            let upper_button = m.create_element(
                qual_name!("input", html),
                vec![attr("type", "BUTTON"), attr("value", "Go")],
            );
            let upper_number = m.create_element(
                qual_name!("input", html),
                vec![
                    attr("type", "NUMBER"),
                    attr("min", "0"),
                    attr("max", "10"),
                    attr("value", "99"),
                ],
            );
            m.append_children(
                body,
                &[
                    omitted,
                    unknown,
                    upper_text,
                    upper_hidden,
                    upper_check,
                    upper_radio,
                    upper_submit,
                    upper_reset,
                    upper_button,
                    upper_number,
                ],
            );
            m.append_children(html, &[body]);
            m.append_children(root_id, &[html]);
            (
                omitted,
                unknown,
                upper_text,
                upper_hidden,
                upper_check,
                upper_radio,
                upper_submit,
                upper_reset,
                upper_button,
                upper_number,
            )
        };
        doc.resolve(0.0);

        assert_eq!(doc.nodes[omitted].element_data().unwrap().normalized_input_type(), Some("text"));
        assert_eq!(doc.nodes[unknown].element_data().unwrap().normalized_input_type(), Some("text"));
        assert!(doc.nodes[unknown].element_data().unwrap().text_input_data().is_some());
        assert!(doc.nodes[unknown].final_layout().size.width > 50.0);
        assert!(doc.nodes[unknown].final_layout().size.height > 10.0);
        assert_eq!(doc.nodes[upper_text].element_data().unwrap().normalized_input_type(), Some("text"));
        assert!(doc.nodes[upper_text].is_placeholder_shown());
        assert_eq!(doc.nodes[upper_hidden].element_data().unwrap().normalized_input_type(), Some("hidden"));
        assert_eq!(doc.nodes[upper_check].element_data().unwrap().normalized_input_type(), Some("checkbox"));
        assert_eq!(doc.nodes[upper_check].element_data().unwrap().checkbox_input_checked(), Some(true));
        assert_eq!(doc.nodes[upper_radio].element_data().unwrap().normalized_input_type(), Some("radio"));
        assert_eq!(doc.nodes[upper_submit].element_data().unwrap().normalized_input_type(), Some("submit"));
        assert!(doc.nodes[upper_submit].element_data().unwrap().is_button_input());
        assert_eq!(doc.nodes[upper_submit].text_content(), "Submit");
        assert_eq!(doc.nodes[upper_reset].element_data().unwrap().normalized_input_type(), Some("reset"));
        assert_eq!(doc.nodes[upper_reset].text_content(), "Reset");
        assert_eq!(doc.nodes[upper_button].element_data().unwrap().normalized_input_type(), Some("button"));
        assert_eq!(doc.nodes[upper_number].element_data().unwrap().normalized_input_type(), Some("number"));
        assert!(doc.nodes[upper_number].is_out_of_range());
    }

    #[test]
    fn progress_and_meter_state_and_regions_match_html_spec() {
        use super::{MeterRegion, ProgressState};

        let mut doc = make_doc(
            "meter:-moz-meter-optimum { color: rgb(0, 160, 0); } \
             meter:-moz-meter-sub-optimum { color: rgb(220, 160, 0); } \
             meter:-moz-meter-sub-sub-optimum { color: rgb(220, 0, 0); }",
        );
        let root_id = doc.root_node().id;
        let (p_indet, p_det, p_clamped, m_opt, m_sub, m_bad, m_rev_opt, m_rev_bad) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![]);
            let p_indet = m.create_element(qual_name!("progress", html), vec![]);
            let p_det = m.create_element(
                qual_name!("progress", html),
                vec![attr("value", "30"), attr("max", "100")],
            );
            let p_clamped = m.create_element(
                qual_name!("progress", html),
                vec![attr("value", "250"), attr("max", "100")],
            );
            // High is optimal: [0..100], low=30, high=75, optimum=90
            let m_opt = m.create_element(
                qual_name!("meter", html),
                vec![
                    attr("min", "0"),
                    attr("max", "100"),
                    attr("low", "30"),
                    attr("high", "75"),
                    attr("optimum", "90"),
                    attr("value", "85"),
                ],
            );
            let m_sub = m.create_element(
                qual_name!("meter", html),
                vec![
                    attr("min", "0"),
                    attr("max", "100"),
                    attr("low", "30"),
                    attr("high", "75"),
                    attr("optimum", "90"),
                    attr("value", "50"),
                ],
            );
            let m_bad = m.create_element(
                qual_name!("meter", html),
                vec![
                    attr("min", "0"),
                    attr("max", "100"),
                    attr("low", "30"),
                    attr("high", "75"),
                    attr("optimum", "90"),
                    attr("value", "15"),
                ],
            );
            // Low is optimal (e.g. heat/latency): optimum=10 < low=40, high=80
            let m_rev_opt = m.create_element(
                qual_name!("meter", html),
                vec![
                    attr("min", "0"),
                    attr("max", "100"),
                    attr("low", "40"),
                    attr("high", "80"),
                    attr("optimum", "10"),
                    attr("value", "25"),
                ],
            );
            let m_rev_bad = m.create_element(
                qual_name!("meter", html),
                vec![
                    attr("min", "0"),
                    attr("max", "100"),
                    attr("low", "40"),
                    attr("high", "80"),
                    attr("optimum", "10"),
                    attr("value", "95"),
                ],
            );
            m.append_children(
                body,
                &[
                    p_indet, p_det, p_clamped, m_opt, m_sub, m_bad, m_rev_opt, m_rev_bad,
                ],
            );
            m.append_children(html, &[body]);
            m.append_children(root_id, &[html]);
            (p_indet, p_det, p_clamped, m_opt, m_sub, m_bad, m_rev_opt, m_rev_bad)
        };
        doc.resolve(0.0);

        assert_eq!(
            doc.nodes[p_indet].element_data().unwrap().progress_state(),
            Some(ProgressState::Indeterminate)
        );
        assert_eq!(
            doc.nodes[p_det].element_data().unwrap().progress_state(),
            Some(ProgressState::Determinate(0.3))
        );
        assert_eq!(
            doc.nodes[p_clamped].element_data().unwrap().progress_state(),
            Some(ProgressState::Determinate(1.0))
        );

        let s_opt = doc.nodes[m_opt].element_data().unwrap().meter_state().unwrap();
        assert!((s_opt.ratio - 0.85).abs() < 1e-6);
        assert_eq!(s_opt.region, MeterRegion::Optimum);
        assert_eq!(text_color_rgb(&doc, m_opt), (0, 160, 0));

        assert_eq!(doc.nodes[m_sub].meter_region(), Some(MeterRegion::Suboptimal));
        assert_eq!(text_color_rgb(&doc, m_sub), (220, 160, 0));

        assert_eq!(doc.nodes[m_bad].meter_region(), Some(MeterRegion::EvenLessGood));
        assert_eq!(text_color_rgb(&doc, m_bad), (220, 0, 0));

        assert_eq!(doc.nodes[m_rev_opt].meter_region(), Some(MeterRegion::Optimum));
        assert_eq!(doc.nodes[m_rev_bad].meter_region(), Some(MeterRegion::EvenLessGood));
    }
}

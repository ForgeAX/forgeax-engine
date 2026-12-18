use super::{SpecialElementData, TextBrush};
use crate::layout::damage::ALL_DAMAGE;
use crate::{BaseDocument, ElementData, NodeId, local_name};
use style::dom::TElement;
use style_dom::ElementState;

/// Current option state stays on the real option nodes. These layouts and popup
/// coordinates are only a projection of that tree, rebuilt by native layout.
#[derive(Clone, Default)]
pub struct SelectInput {
    pub allow_empty: bool,
    pub open: bool,
    pub highlighted: Option<NodeId>,
    pub choices: Vec<(NodeId, parley::Layout<TextBrush>)>,
    pub line_height: f64,
    pub intrinsic_width: f64,
}

impl SelectInput {
    pub fn row_height(&self) -> f64 {
        self.line_height + 6.0
    }
}

impl ElementData {
    pub fn select_data(&self) -> Option<&SelectInput> {
        match &self.special_data {
            SpecialElementData::Select(data) => Some(data),
            _ => None,
        }
    }
    pub fn select_data_mut(&mut self) -> Option<&mut SelectInput> {
        match &mut self.special_data {
            SpecialElementData::Select(data) => Some(data),
            _ => None,
        }
    }
    /// WHATWG HTML §4.10.7: display size of a `<select>` element.
    /// Returns the parsed positive `size` attribute if valid (> 0),
    /// otherwise `4` if `multiple` is present, otherwise `1`.
    pub fn select_display_size(&self) -> u32 {
        if let Some(size) = self
            .attr(local_name!("size"))
            .and_then(|v| style::servo::attr::parse_unsigned_integer(v.chars()).ok())
            .filter(|&v| v > 0)
        {
            return size;
        }
        if self.has_attr(local_name!("multiple")) {
            4
        } else {
            1
        }
    }
    /// Whether this `<select>` element has the `multiple` attribute.
    pub fn select_is_multiple(&self) -> bool {
        self.select_data().is_some() && self.has_attr(local_name!("multiple"))
    }
    /// WHATWG HTML §15.5.10: whether this `<select>` renders as an inline list box
    /// (`multiple` attribute present or display size > 1) rather than a collapsed drop-down.
    pub fn select_is_listbox(&self) -> bool {
        self.select_data().is_some()
            && (self.has_attr(local_name!("multiple")) || self.select_display_size() > 1)
    }
    pub(crate) fn sync_option_attribute(&mut self) {
        if self.name.local != local_name!("option") {
            return;
        }
        if matches!(
            self.special_data,
            SpecialElementData::Option { dirty: true }
        ) {
            return;
        }
        self.special_data = SpecialElementData::Option { dirty: false };
        self.element_state.set(
            ElementState::CHECKED,
            self.has_attr(local_name!("selected")),
        );
    }
}

impl BaseDocument {
    pub fn select_options(&self, id: NodeId) -> Option<Vec<NodeId>> {
        self.get_node(id)?.element_data()?.select_data()?;
        let mut result = Vec::new();
        fn collect(doc: &BaseDocument, id: NodeId, result: &mut Vec<NodeId>) {
            for child in &doc.nodes[id].children {
                let Some(element) = doc.nodes[*child].element_data() else {
                    continue;
                };
                match element.name.local.as_ref() {
                    "option" => result.push(*child),
                    "optgroup" => collect(doc, *child, result),
                    _ => {}
                }
            }
        }
        collect(self, id, &mut result);
        Some(result)
    }
    pub(crate) fn option_owner(&self, id: NodeId) -> Option<NodeId> {
        if self.get_node(id)?.element_data()?.name.local != local_name!("option") {
            return None;
        }
        let parent = self.get_node(id)?.parent?;
        let parent_element = self.nodes[parent].element_data()?;
        if parent_element.name.local == local_name!("optgroup") {
            self.nodes[parent].parent.filter(|id| {
                self.nodes[*id]
                    .element_data()
                    .is_some_and(|e| e.select_data().is_some())
            })
        } else {
            parent_element.select_data().is_some().then_some(parent)
        }
    }
    pub fn option_disabled(&self, id: NodeId) -> bool {
        let node = &self.nodes[id];
        node.attr(local_name!("disabled")).is_some()
            || node.parent.is_some_and(|parent| {
                (&self.nodes[parent]).local_name() == "optgroup"
                    && self.nodes[parent].attr(local_name!("disabled")).is_some()
            })
    }
    /// Label used by both the painted control and host popup menus.
    pub fn option_display_label(&self, option: NodeId) -> String {
        let node = &self.nodes[option];
        node.attr(local_name!("label"))
            .filter(|text| !text.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                node.text_content()
                    .split_ascii_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
    }
    pub fn option_value(&self, id: NodeId) -> Option<String> {
        let node = self.get_node(id)?;
        if node.local_name() != "option" {
            return None;
        }
        Some(
            node.attr(local_name!("value"))
                .map(str::to_string)
                .unwrap_or_else(|| {
                    node.text_content()
                        .split_ascii_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                }),
        )
    }
    pub fn select_index(&self, id: NodeId) -> Option<i32> {
        let options = self.select_options(id)?;
        let select_el = self.nodes[id].element_data().unwrap();
        let is_multiple = select_el.select_is_multiple();
        let is_listbox = select_el.select_is_listbox();
        let is_checked = |option: &NodeId| {
            self.nodes[*option]
                .element_data()
                .unwrap()
                .element_state
                .contains(ElementState::CHECKED)
        };
        let selected = if is_multiple {
            // WHATWG HTML §4.10.7: `selectedIndex` returns the first selected option.
            options.iter().position(is_checked)
        } else {
            // Single-select: last marked option wins when multiple have `selected`.
            options.iter().rposition(is_checked)
        };
        let selected = selected.or_else(|| {
            // WHATWG HTML §4.10.7: only non-multiple, display-size == 1 selects
            // auto-select their first non-disabled option when none is selected.
            if is_listbox || select_el.select_data().unwrap().allow_empty {
                None
            } else {
                options
                    .iter()
                    .position(|option| !self.option_disabled(*option))
            }
        });
        Some(selected.map_or(-1, |index| index as i32))
    }
    pub fn option_selected(&self, id: NodeId) -> Option<bool> {
        self.option_value(id)?;
        if let Some(owner) = self.option_owner(id) {
            if self.nodes[owner]
                .element_data()
                .is_some_and(|e| e.select_is_multiple())
            {
                return Some(
                    self.nodes[id]
                        .element_data()?
                        .element_state
                        .contains(ElementState::CHECKED),
                );
            }
            let options = self.select_options(owner)?;
            return Some(
                self.select_index(owner)
                    .and_then(|index| options.get(index as usize).copied())
                    == Some(id),
            );
        }
        Some(
            self.nodes[id]
                .element_data()?
                .element_state
                .contains(ElementState::CHECKED),
        )
    }
    fn write_option(&mut self, id: NodeId, selected: bool, dirty: bool) {
        self.snapshot_node(id);
        let node = &mut self.nodes[id];
        let element = node.element_data_mut().unwrap();
        element.element_state.set(ElementState::CHECKED, selected);
        if dirty {
            element.special_data = SpecialElementData::Option { dirty: true };
        }
        node.insert_damage(ALL_DAMAGE);
        node.mark_ancestors_dirty();
    }
    pub(crate) fn reconcile_select(&mut self, id: NodeId) {
        let owner = if self.select_options(id).is_some() {
            Some(id)
        } else if self.nodes[id]
            .element_data()
            .is_some_and(|e| e.name.local == local_name!("optgroup"))
        {
            self.nodes[id].parent
        } else {
            self.option_owner(id)
        };
        let Some(owner) = owner else {
            return;
        };
        if self.nodes[owner]
            .element_data()
            .is_some_and(|e| e.select_is_multiple())
        {
            return;
        }
        let Some(options) = self.select_options(owner) else {
            return;
        };
        let index = self.select_index(owner).unwrap();
        for (position, option) in options.into_iter().enumerate() {
            let selected = position as i32 == index;
            if self.nodes[option]
                .element_data()
                .unwrap()
                .element_state
                .contains(ElementState::CHECKED)
                != selected
            {
                self.write_option(option, selected, false);
            }
        }
    }
    pub(crate) fn reconcile_selected_option(&mut self, id: NodeId) {
        let Some(owner) = self.option_owner(id) else {
            return;
        };
        if self.nodes[owner]
            .element_data()
            .is_some_and(|e| e.select_is_multiple())
        {
            return;
        }
        if self.nodes[id]
            .element_data()
            .unwrap()
            .element_state
            .contains(ElementState::CHECKED)
        {
            for option in self.select_options(owner).unwrap() {
                if option != id {
                    self.write_option(option, false, false);
                }
            }
        }
        self.reconcile_select(owner);
    }
    pub fn set_select_index(&mut self, id: NodeId, index: i32) -> bool {
        let Some(options) = self.select_options(id) else {
            return false;
        };
        for (position, option) in options.iter().enumerate() {
            self.write_option(*option, position as i32 == index, true);
        }
        let node = &mut self.nodes[id];
        node.element_data_mut()
            .unwrap()
            .select_data_mut()
            .unwrap()
            .allow_empty = index < 0 || index as usize >= options.len();
        node.insert_damage(ALL_DAMAGE);
        node.mark_ancestors_dirty();
        true
    }
    pub fn set_option_selected(&mut self, id: NodeId, selected: bool) -> bool {
        if self.option_value(id).is_none() {
            return false;
        }
        if let Some(owner) = self.option_owner(id) {
            let is_multiple = self.nodes[owner]
                .element_data()
                .is_some_and(|e| e.select_is_multiple());
            if selected && !is_multiple {
                for option in self.select_options(owner).unwrap() {
                    if option != id {
                        self.write_option(option, false, false);
                    }
                }
            }
            if !is_multiple {
                self.nodes[owner]
                    .element_data_mut()
                    .unwrap()
                    .select_data_mut()
                    .unwrap()
                    .allow_empty = false;
            }
        }
        self.write_option(id, selected, true);
        self.reconcile_select(id);
        true
    }
    pub fn select_value(&self, id: NodeId) -> Option<String> {
        let index = self.select_index(id)?;
        Some(
            self.select_options(id)?
                .get(index as usize)
                .and_then(|id| self.option_value(*id))
                .unwrap_or_default(),
        )
    }
    pub fn set_select_value(&mut self, id: NodeId, value: &str) -> bool {
        let Some(options) = self.select_options(id) else {
            return false;
        };
        let index = options
            .iter()
            .position(|id| self.option_value(*id).as_deref() == Some(value));
        for (position, option) in options.into_iter().enumerate() {
            let selected = Some(position) == index;
            self.write_option(option, selected, selected);
        }
        let node = &mut self.nodes[id];
        node.element_data_mut()
            .unwrap()
            .select_data_mut()
            .unwrap()
            .allow_empty = index.is_none();
        node.insert_damage(ALL_DAMAGE);
        node.mark_ancestors_dirty();
        true
    }
    pub(crate) fn prepare_select(&mut self, id: NodeId) {
        let options = self.select_options(id).unwrap();
        let style = self.nodes[id].primary_styles().unwrap();
        let mut text_style = crate::stylo_to_parley::style(id, &style);
        // A native single-line select uses the font strut, independently of
        // authored CSS line-height (as does Chromium).
        text_style.line_height = parley::style::LineHeight::NORMAL;
        drop(style);
        let scale = self.viewport.scale();
        let mut choices = Vec::with_capacity(options.len());
        let mut width = 0.0_f64;
        // Closed controls and popup rows share the font strut, not popup padding.
        // An empty select still has the same native control height.
        let line_height = {
            let mut fonts = self.font_ctx.lock().unwrap();
            let builder = self
                .layout_ctx
                .tree_builder(&mut fonts, scale, true, &text_style);
            let mut strut = builder.build().0;
            strut.break_all_lines(None);
            f64::from(strut.height() / scale)
        };
        for option in options {
            let text = self.option_display_label(option);
            let mut fonts = self.font_ctx.lock().unwrap();
            let mut builder = self
                .layout_ctx
                .tree_builder(&mut fonts, scale, true, &text_style);
            builder.push_text(&text);
            let mut layout = builder.build().0;
            layout.break_all_lines(None);
            width = width.max(f64::from(layout.width() / scale));
            choices.push((option, layout));
        }
        let data = self.nodes[id]
            .element_data_mut()
            .unwrap()
            .select_data_mut()
            .unwrap();
        data.choices = choices;
        data.line_height = line_height;
        data.intrinsic_width = width.ceil() + 20.0;
    }
    /// Popup is a viewport layer, so the same rectangle drives painting and input.
    pub fn select_popup_rect(&self, id: NodeId) -> Option<[f64; 4]> {
        let node = self.get_node(id)?;
        let elem = node.element_data()?;
        if elem.select_is_listbox() {
            return None;
        }
        let data = elem.select_data()?;
        if !data.open
            || !node.flags.is_in_document()
            || !node.has_boxes()
            || node.attr(local_name!("disabled")).is_some()
        {
            return None;
        }
        let rect = self.get_client_bounding_rect(id)?;
        let viewport = self.get_viewport();
        let height = data.row_height() * data.choices.len() as f64;
        let viewport_height = f64::from(viewport.window_size.1) / f64::from(viewport.scale());
        let viewport_width = f64::from(viewport.window_size.0) / f64::from(viewport.scale());
        let width = rect.width.max(data.intrinsic_width).min(viewport_width);
        let x = rect.x.min(viewport_width - width).max(0.0);
        let y = if rect.y + rect.height + height <= viewport_height {
            rect.y + rect.height
        } else {
            (rect.y - height).max(0.0)
        };
        Some([x, y, width, height.min(viewport_height)])
    }
    pub fn select_popup_hit(&self, x: f64, y: f64) -> Option<NodeId> {
        self.nodes.iter().find_map(|(id, _)| {
            self.select_popup_rect(id)
                .filter(|r| x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3])
                .map(|_| id)
        })
    }
    pub fn select_close(&mut self, id: NodeId) {
        if let Some(data) = self
            .nodes
            .get_mut(id)
            .and_then(|node| node.element_data_mut())
            .and_then(|element| element.select_data_mut())
        {
            data.open = false;
            data.highlighted = None;
        }
    }
    pub fn select_pointer(&mut self, id: NodeId, x: f64, y: f64, commit: bool) -> bool {
        if self.nodes[id].attr(local_name!("disabled")).is_some() {
            return false;
        }
        if self.nodes[id]
            .element_data()
            .is_some_and(|e| e.select_is_listbox())
        {
            if !commit {
                return false;
            }
            let Some(options) = self.select_options(id) else {
                return false;
            };
            let is_multiple = self.nodes[id]
                .element_data()
                .is_some_and(|e| e.select_is_multiple());
            for (index, option) in options.iter().copied().enumerate() {
                if let Some(rect) = self.get_client_bounding_rect(option) {
                    if x >= rect.x
                        && x < rect.x + rect.width
                        && y >= rect.y
                        && y < rect.y + rect.height
                    {
                        if self.option_disabled(option) {
                            return false;
                        }
                        if is_multiple {
                            let was_selected = self.option_selected(option).unwrap_or(false);
                            self.set_option_selected(option, !was_selected);
                            return true;
                        }
                        let before = self.select_index(id);
                        self.set_select_index(id, index as i32);
                        return before != self.select_index(id);
                    }
                }
            }
            return false;
        }
        let before = self.select_index(id);
        if let Some(rect) = self.select_popup_rect(id) {
            if x >= rect[0] && x < rect[0] + rect[2] && y >= rect[1] && y < rect[1] + rect[3] {
                let data = self.nodes[id]
                    .element_data()
                    .unwrap()
                    .select_data()
                    .unwrap();
                let index = ((y - rect[1]) / data.row_height()).floor() as usize;
                if let Some(option) = data.choices.get(index).map(|choice| choice.0) {
                    if !self.option_disabled(option) {
                        self.nodes[id]
                            .element_data_mut()
                            .unwrap()
                            .select_data_mut()
                            .unwrap()
                            .highlighted = Some(option);
                        if commit {
                            self.set_select_index(id, index as i32);
                            self.select_close(id);
                        }
                    }
                }
            } else {
                self.select_close(id);
            }
        } else {
            let option = self
                .select_options(id)
                .and_then(|options| options.get(before.unwrap_or(-1) as usize).copied());
            let data = self.nodes[id]
                .element_data_mut()
                .unwrap()
                .select_data_mut()
                .unwrap();
            data.open = true;
            data.highlighted = option;
        }
        before != self.select_index(id)
    }
    pub fn select_key(&mut self, id: NodeId, key: &str) -> bool {
        let Some(options) = self.select_options(id) else {
            return false;
        };
        if self.nodes[id].attr(local_name!("disabled")).is_some() {
            return false;
        }
        let is_listbox = self.nodes[id]
            .element_data()
            .is_some_and(|e| e.select_is_listbox());
        let before = self.select_index(id).unwrap();
        let open = !is_listbox
            && self.nodes[id]
                .element_data()
                .unwrap()
                .select_data()
                .unwrap()
                .open;
        if key == "Escape" && !open {
            return false;
        }
        if key == " " || key == "Enter" || key == "Escape" {
            if is_listbox {
                return false;
            }
            if open {
                let highlighted = self.nodes[id]
                    .element_data()
                    .unwrap()
                    .select_data()
                    .unwrap()
                    .highlighted;
                if let Some(index) = options
                    .iter()
                    .position(|option| {
                        Some(*option) == highlighted && !self.option_disabled(*option)
                    })
                {
                    self.set_select_index(id, index as i32);
                }
                self.select_close(id);
            } else {
                let data = self.nodes[id]
                    .element_data_mut()
                    .unwrap()
                    .select_data_mut()
                    .unwrap();
                data.open = true;
                data.highlighted = options.get(before as usize).copied();
            }
            return before != self.select_index(id).unwrap();
        }
        let active = if open {
            self.nodes[id]
                .element_data()
                .unwrap()
                .select_data()
                .unwrap()
                .highlighted
                .and_then(|id| options.iter().position(|option| *option == id))
                .map_or(before, |i| i as i32)
        } else {
            before
        };
        let (start, direction) = match key {
            "ArrowDown" | "ArrowRight" => (active + 1, 1),
            "ArrowUp" | "ArrowLeft" => (active - 1, -1),
            "Home" | "PageUp" => (0, 1),
            "End" | "PageDown" => (options.len() as i32 - 1, -1),
            _ => return false,
        };
        let mut index = start;
        while index >= 0 && (index as usize) < options.len() {
            let option = options[index as usize];
            if !self.option_disabled(option) {
                if open {
                    self.nodes[id]
                        .element_data_mut()
                        .unwrap()
                        .select_data_mut()
                        .unwrap()
                        .highlighted = Some(option);
                } else {
                    self.set_select_index(id, index);
                }
                break;
            }
            index += direction;
        }
        before != self.select_index(id).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use crate::{Attribute, BaseDocument, DocumentConfig, qual_name};
    use blitz_traits::shell::{ColorScheme, Viewport};

    fn attr(name: &str, value: &str) -> Attribute {
        Attribute {
            name: markup5ever::QualName::new(
                None,
                markup5ever::ns!(),
                markup5ever::LocalName::from(name),
            ),
            value: value.to_string(),
        }
    }

    fn make_doc() -> BaseDocument {
        BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(480, 320, 1.0, ColorScheme::Light)),
            font_ctx: Some(crate::build_single_font_ctx(include_bytes!(
                "../../tests/fonts/dejavu-sans-ascii.ttf"
            ))),
            ..Default::default()
        })
    }

    #[test]
    fn listbox_display_size_multiple_and_no_auto_select() {
        let mut doc = make_doc();
        let root = doc.root_node().id;
        let (collapsed, listbox, multi, m_opt1, m_opt2, m_opt3) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![]);

            let collapsed = m.create_element(qual_name!("select", html), vec![]);
            let c1 = m.create_element(qual_name!("option", html), vec![]);
            let ct1 = m.create_text_node("A");
            m.append_children(c1, &[ct1]);
            m.append_children(collapsed, &[c1]);

            let listbox = m.create_element(qual_name!("select", html), vec![attr("size", "4")]);
            let l1 = m.create_element(qual_name!("option", html), vec![]);
            let lt1 = m.create_text_node("Row 1");
            m.append_children(l1, &[lt1]);
            m.append_children(listbox, &[l1]);

            let multi = m.create_element(qual_name!("select", html), vec![attr("multiple", "")]);
            let m_opt1 = m.create_element(
                qual_name!("option", html),
                vec![attr("value", "a"), attr("selected", "")],
            );
            let mt1 = m.create_text_node("Alpha");
            m.append_children(m_opt1, &[mt1]);
            let m_opt2 = m.create_element(qual_name!("option", html), vec![attr("value", "b")]);
            let mt2 = m.create_text_node("Beta");
            m.append_children(m_opt2, &[mt2]);
            let m_opt3 = m.create_element(
                qual_name!("option", html),
                vec![attr("value", "c"), attr("selected", "")],
            );
            let mt3 = m.create_text_node("Gamma");
            m.append_children(m_opt3, &[mt3]);
            m.append_children(multi, &[m_opt1, m_opt2, m_opt3]);

            m.append_children(body, &[collapsed, listbox, multi]);
            m.append_children(html, &[body]);
            m.append_children(root, &[html]);
            (collapsed, listbox, multi, m_opt1, m_opt2, m_opt3)
        };

        doc.resolve(0.0);

        let c_el = doc.get_node(collapsed).unwrap().element_data().unwrap();
        assert_eq!(c_el.select_display_size(), 1);
        assert!(!c_el.select_is_listbox());
        assert_eq!(doc.select_index(collapsed), Some(0));

        let l_el = doc.get_node(listbox).unwrap().element_data().unwrap();
        assert_eq!(l_el.select_display_size(), 4);
        assert!(l_el.select_is_listbox());
        assert_eq!(
            doc.select_index(listbox),
            Some(-1),
            "size > 1 listbox must not auto-select option 0"
        );

        let m_el = doc.get_node(multi).unwrap().element_data().unwrap();
        assert_eq!(m_el.select_display_size(), 4);
        assert!(m_el.select_is_multiple());
        assert!(m_el.select_is_listbox());
        assert_eq!(doc.select_index(multi), Some(0));
        assert_eq!(doc.option_selected(m_opt1), Some(true));
        assert_eq!(doc.option_selected(m_opt2), Some(false));
        assert_eq!(doc.option_selected(m_opt3), Some(true));
    }

    #[test]
    fn listbox_layout_renders_optgroup_headers_option_label_and_auto_height() {
        let mut doc = make_doc();
        let root = doc.root_node().id;
        let (select, optgroup, opt1, opt2) = {
            let mut m = doc.mutate();
            let html = m.create_element(qual_name!("html", html), vec![]);
            let body = m.create_element(qual_name!("body", html), vec![attr("style", "margin:0")]);
            let select = m.create_element(
                qual_name!("select", html),
                vec![
                    attr("size", "4"),
                    attr(
                        "style",
                        "width:220px;padding:4px;border:1px solid #333;font:12px 'DejaVu Sans';",
                    ),
                ],
            );
            let optgroup = m.create_element(
                qual_name!("optgroup", html),
                vec![attr("label", "Group Header")],
            );
            let opt1 = m.create_element(
                qual_name!("option", html),
                vec![attr("label", "Short Override"), attr("selected", "")],
            );
            let t1 = m.create_text_node("Long inner fallback text");
            m.append_children(opt1, &[t1]);
            let opt2 = m.create_element(qual_name!("option", html), vec![]);
            let t2 = m.create_text_node("Second Option");
            m.append_children(opt2, &[t2]);
            m.append_children(optgroup, &[opt1, opt2]);
            m.append_children(select, &[optgroup]);
            m.append_children(body, &[select]);
            m.append_children(html, &[body]);
            m.append_children(root, &[html]);
            (select, optgroup, opt1, opt2)
        };

        doc.resolve(0.0);

        let sel_rect = doc.get_client_bounding_rect(select).unwrap();
        let grp_rect = doc.get_client_bounding_rect(optgroup).unwrap();
        let o1_rect = doc.get_client_bounding_rect(opt1).unwrap();
        let o2_rect = doc.get_client_bounding_rect(opt2).unwrap();

        assert!(o1_rect.height > 10.0, "option row must have positive height");
        assert!(
            o1_rect.y > grp_rect.y + 8.0,
            "first option y ({}) must sit below optgroup header (group y={})",
            o1_rect.y,
            grp_rect.y
        );
        assert!(
            o2_rect.y >= o1_rect.y + o1_rect.height - 0.5,
            "options must stack vertically inside optgroup"
        );
        let expected_h = 4.0 * o1_rect.height + 10.0; // 4 rows + 8px padding + 2px border
        assert!(
            (sel_rect.height - expected_h).abs() < 2.5,
            "listbox height {} should match ~4 rows + padding/border ({expected_h})",
            sel_rect.height
        );

        let opt1_text = &doc
            .get_node(opt1)
            .unwrap()
            .element_data()
            .unwrap()
            .inline_layout_data
            .as_ref()
            .unwrap()
            .text;
        assert_eq!(opt1_text, "Short Override");
    }
}

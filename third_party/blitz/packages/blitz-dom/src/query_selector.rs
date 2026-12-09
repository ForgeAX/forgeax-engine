use blitz_traits::node_id::NodeId;
use selectors::SelectorList;
use smallvec::SmallVec;
use style::dom::{TDocument, TNode};
use style::dom_apis::{
    MayUseInvalidation, QueryAll, QueryFirst, element_closest, element_matches, query_selector,
};
use style::selector_parser::{SelectorImpl, SelectorParser};
use style_traits::ParseError;

use crate::{BaseDocument, Node};

impl BaseDocument {
    /// Find the node with the specified id attribute (if one exists).
    /// If multiple nodes have the same id, the first in tree order is returned.
    #[inline]
    fn is_live_light_tree_node(&self, node_id: NodeId) -> bool {
        self.nodes
            .get(node_id)
            .is_some_and(|n| n.flags.is_in_document() && n.containing_shadow_id().is_none())
    }

    pub fn get_element_by_id(&self, id: &str) -> Option<NodeId> {
        match self.nodes_to_id.get(id)?.as_slice() {
            [] => None,
            [node_id] => self.is_live_light_tree_node(*node_id).then_some(*node_id),
            candidates => self.first_in_tree_order(candidates),
        }
    }

    /// Find the first of `candidates` in tree order
    fn first_in_tree_order(&self, candidates: &[NodeId]) -> Option<NodeId> {
        let mut stack = vec![self.root_node_id];
        while let Some(node_id) = stack.pop() {
            if candidates.contains(&node_id) {
                return Some(node_id);
            }
            stack.extend(self.nodes[node_id].children.iter().rev().copied());
        }
        None
    }

    /// Add a node to the id-to-node map
    pub(crate) fn add_to_id_map(&mut self, id: &str, node_id: NodeId) {
        if id.is_empty() || self.nodes[node_id].containing_shadow_id().is_some() {
            return;
        }
        let node_ids = self.nodes_to_id.entry(id.to_string()).or_default();
        if !node_ids.contains(&node_id) {
            node_ids.push(node_id);
        }
    }

    /// Remove a node from the id-to-node map
    pub(crate) fn remove_from_id_map(&mut self, id: &str, node_id: NodeId) {
        if let Some(node_ids) = self.nodes_to_id.get_mut(id) {
            node_ids.retain(|nid| *nid != node_id);
            if node_ids.is_empty() {
                self.nodes_to_id.remove(id);
            }
        }
    }

    /// Find the first node that matches the selector specified as a string
    /// Returns:
    ///   - Err(_) if parsing the selector fails
    ///   - Ok(None) if nothing matches
    ///   - Ok(Some(node_id)) with the first node ID that matches if one is found
    pub fn query_selector(&self, selector: &str) -> Result<Option<NodeId>, ParseError> {
        self.query_selector_in(self.root_node_id, selector)
    }

    /// Find the first descendant of `scope` that matches the selector specified
    /// as a string.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    ///
    /// Returns:
    ///   - `Err(_)` if parsing the selector fails
    ///   - `Ok(None)` if nothing matches
    ///   - `Ok(Some(node_id))` with the first matching descendant ID otherwise
    pub fn query_selector_in(
        &self,
        scope: NodeId,
        selector: &str,
    ) -> Result<Option<NodeId>, ParseError> {
        let selector_list = self.try_parse_selector_list(selector)?;
        Ok(self.query_selector_in_raw(scope, &selector_list))
    }

    /// Find the first descendant of the document root that matches the
    /// selector(s) specified in `selector_list`.
    ///
    /// The document root itself is never matched. Selector parts may match
    /// nodes outside the scope while evaluating relationships between
    /// descendants.
    pub fn query_selector_raw(&self, selector_list: &SelectorList<SelectorImpl>) -> Option<NodeId> {
        self.query_selector_in_raw(self.root_node_id, selector_list)
    }

    /// Find the first descendant of `scope` that matches the selector(s)
    /// specified in `selector_list`.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    pub fn query_selector_in_raw(
        &self,
        scope: NodeId,
        selector_list: &SelectorList<SelectorImpl>,
    ) -> Option<NodeId> {
        let root_node = &self.nodes[scope];
        let mut result = None;
        query_selector::<&Node, QueryFirst>(
            root_node,
            selector_list,
            &mut result,
            self.may_use_invalidation_for(scope),
        );

        result.map(|node| node.id)
    }

    /// Find all nodes that match the selector specified as a string
    /// Returns:
    ///   - `Err(_)` if parsing the selector fails
    ///   - `Ok(SmallVec<usize>)` with all matching nodes otherwise
    pub fn query_selector_all(&self, selector: &str) -> Result<SmallVec<[NodeId; 32]>, ParseError> {
        self.query_selector_all_in(self.root_node_id, selector)
    }

    /// Find all descendants of `scope` that match the selector specified as a
    /// string, in tree order.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    ///
    /// Returns:
    ///   - `Err(_)` if parsing the selector fails
    ///   - `Ok(_)` with all matching descendant IDs otherwise
    pub fn query_selector_all_in(
        &self,
        scope: NodeId,
        selector: &str,
    ) -> Result<SmallVec<[NodeId; 32]>, ParseError> {
        if let Some(fast) = self.try_fast_query_selector_all_in(scope, selector) {
            return Ok(fast);
        }
        let selector_list = self.try_parse_selector_list(selector)?;
        Ok(self.query_selector_all_in_raw(scope, &selector_list))
    }

    /// Fast path for common CSS selectors without `SelectorList::parse` or full Stylo
    /// `MatchingContext` setup:
    /// - `#id` and `[id="val"]` (O(1) via `nodes_to_id` at document root)
    /// - single `.class` (pre-tokenized `Atom` pointer compare)
    /// - single ASCII HTML `tag`
    /// - two-part descendant `A B` where `A` is `[attr="val"]`/`.class`/`#id` and `B` is `.class`
    fn try_fast_query_selector_all_in(
        &self,
        scope: NodeId,
        selector: &str,
    ) -> Option<SmallVec<[NodeId; 32]>> {
        fn is_simple_ident(s: &str) -> bool {
            let mut bytes = s.bytes();
            let Some(first) = bytes.next() else {
                return false;
            };
            let first_ok = first.is_ascii_alphabetic()
                || first == b'_'
                || (first == b'-'
                    && s.as_bytes()
                        .get(1)
                        .is_some_and(|&b| b.is_ascii_alphabetic() || b == b'_' || b == b'-'));
            first_ok && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        }

        fn parse_exact_attr(s: &str) -> Option<(&str, &str)> {
            let inner = s.strip_prefix('[')?.strip_suffix(']')?.trim();
            let (raw_name, raw_val) = inner.split_once('=')?;
            let attr_name = raw_name.trim();
            if attr_name.is_empty()
                || !attr_name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return None;
            }
            let raw_val = raw_val.trim();
            let val = if let Some(v) = raw_val.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
                if v.contains('"') || v.contains('\\') {
                    return None;
                }
                v
            } else if let Some(v) = raw_val.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
                if v.contains('\'') || v.contains('\\') {
                    return None;
                }
                v
            } else if is_simple_ident(raw_val) {
                raw_val
            } else {
                return None;
            };
            Some((attr_name, val))
        }

        let s = selector.trim();
        if s.is_empty() || self.stylist.quirks_mode() != selectors::matching::QuirksMode::NoQuirks {
            return None;
        }

        // 1. O(1) document-root ID lookup for `#ident` or `[id="val"]`.
        if scope == self.root_node_id {
            let id_target = if let Some(ident) = s.strip_prefix('#') {
                is_simple_ident(ident).then_some(ident)
            } else if let Some((attr, val)) = parse_exact_attr(s) {
                (attr.eq_ignore_ascii_case("id") && !val.is_empty()).then_some(val)
            } else {
                None
            };
            if let Some(id_val) = id_target {
                let Some(candidates) = self.nodes_to_id.get(id_val) else {
                    return Some(SmallVec::new());
                };
                let mut live_match: Option<NodeId> = None;
                for &nid in candidates {
                    if nid != scope && self.is_live_light_tree_node(nid) {
                        if live_match.is_some() {
                            // Duplicate live light-DOM IDs: fall back to Stylo traversal for exact tree order.
                            return None;
                        }
                        live_match = Some(nid);
                    }
                }
                let mut out = SmallVec::new();
                if let Some(only) = live_match {
                    out.push(only);
                }
                return Some(out);
            }
        }

        // 2. Single `.class` selector.
        if let Some(cls) = s.strip_prefix('.') {
            if is_simple_ident(cls) {
                let target = style::Atom::from(cls);
                let mut out = SmallVec::new();
                let mut stack: SmallVec<[NodeId; 64]> = SmallVec::new();
                for &c in self.nodes[scope].children.iter().rev() {
                    stack.push(c);
                }
                while let Some(id) = stack.pop() {
                    let node = &self.nodes[id];
                    if let Some(el) = node.element_data() {
                        if el.classes.iter().any(|c| *c == target) {
                            out.push(id);
                        }
                    }
                    for &c in node.children.iter().rev() {
                        stack.push(c);
                    }
                }
                return Some(out);
            }
        }

        // 3. Single ASCII HTML tag selector (e.g. `body`, `div`, `canvas`).
        if s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && s.as_bytes()[0].is_ascii_alphabetic()
        {
            let lower = s.to_ascii_lowercase();
            let target_local = markup5ever::LocalName::from(lower.as_str());
            let mut out = SmallVec::new();
            let mut stack: SmallVec<[NodeId; 64]> = SmallVec::new();
            for &c in self.nodes[scope].children.iter().rev() {
                stack.push(c);
            }
            while let Some(id) = stack.pop() {
                let node = &self.nodes[id];
                if let Some(el) = node.element_data() {
                    if el.name.ns == markup5ever::ns!(html) && el.name.local == target_local {
                        out.push(id);
                    } else if el.name.ns != markup5ever::ns!(html) {
                        // Non-HTML namespace (SVG/MathML) may require case-sensitive tag matching.
                        return None;
                    }
                }
                for &c in node.children.iter().rev() {
                    stack.push(c);
                }
            }
            return Some(out);
        }

        // 4. Two-part descendant selector `A .class` where `A` is `[attr="val"]`, `.class`, or `#id`.
        if let Some(space_idx) = s.find(|c: char| c.is_ascii_whitespace()) {
            let left = s[..space_idx].trim();
            let right = s[space_idx..].trim();
            if let Some(right_cls) = right.strip_prefix('.') {
                if is_simple_ident(right_cls) {
                    enum LeftPred {
                        Attr(markup5ever::LocalName, String),
                        Class(style::Atom),
                        Id(style::Atom),
                    }
                    let pred = if let Some((attr, val)) = parse_exact_attr(left) {
                        LeftPred::Attr(
                            markup5ever::LocalName::from(attr.to_ascii_lowercase().as_str()),
                            val.to_owned(),
                        )
                    } else if let Some(cls) = left.strip_prefix('.') {
                        if !is_simple_ident(cls) {
                            return None;
                        }
                        LeftPred::Class(style::Atom::from(cls))
                    } else if let Some(id_str) = left.strip_prefix('#') {
                        if !is_simple_ident(id_str) {
                            return None;
                        }
                        LeftPred::Id(style::Atom::from(id_str))
                    } else {
                        return None;
                    };
                    let matches_left = |el: &crate::ElementData| -> bool {
                        match &pred {
                            LeftPred::Attr(local, val) => {
                                if *local == markup5ever::local_name!("style")
                                    && el.style_attr_dirty
                                {
                                    return el
                                        .serialized_style_attr()
                                        .is_some_and(|s| s == *val);
                                }
                                el.attrs().iter().any(|a| {
                                    a.name.ns == markup5ever::ns!()
                                        && a.name.local == *local
                                        && a.value == *val
                                })
                            },
                            LeftPred::Class(atom) => el.classes.iter().any(|c| *c == *atom),
                            LeftPred::Id(atom) => el.id.as_ref().is_some_and(|id| *id == *atom),
                        }
                    };
                    // CSS `scope.querySelectorAll('A .b')` allows `A` to match `scope` or any ancestor.
                    let mut root_has_left = false;
                    let mut cur = Some(scope);
                    while let Some(cid) = cur {
                        if let Some(el) = self.nodes[cid].element_data() {
                            if matches_left(el) {
                                root_has_left = true;
                                break;
                            }
                        }
                        cur = self.nodes[cid].parent;
                    }
                    let target_right = style::Atom::from(right_cls);
                    let mut out = SmallVec::new();
                    let mut stack: SmallVec<[(NodeId, bool); 64]> = SmallVec::new();
                    for &c in self.nodes[scope].children.iter().rev() {
                        stack.push((c, root_has_left));
                    }
                    while let Some((id, anc_matched)) = stack.pop() {
                        let node = &self.nodes[id];
                        let mut next_matched = anc_matched;
                        if let Some(el) = node.element_data() {
                            if anc_matched && el.classes.iter().any(|c| *c == target_right) {
                                out.push(id);
                            }
                            if !next_matched && matches_left(el) {
                                next_matched = true;
                            }
                        }
                        for &c in node.children.iter().rev() {
                            stack.push((c, next_matched));
                        }
                    }
                    return Some(out);
                }
            }
        }

        None
    }

    /// Find all descendants of the document root that match the selector(s)
    /// specified in `selector_list`, in tree order.
    ///
    /// The document root itself is never matched. Selector parts may match
    /// nodes outside the scope while evaluating relationships between
    /// descendants.
    pub fn query_selector_all_raw(
        &self,
        selector_list: &SelectorList<SelectorImpl>,
    ) -> SmallVec<[NodeId; 32]> {
        self.query_selector_all_in_raw(self.root_node_id, selector_list)
    }

    /// Find all descendants of `scope` that match the selector(s) specified in
    /// `selector_list`, in tree order.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    pub fn query_selector_all_in_raw(
        &self,
        scope: NodeId,
        selector_list: &SelectorList<SelectorImpl>,
    ) -> SmallVec<[NodeId; 32]> {
        let root_node = &self.nodes[scope];
        let mut results = SmallVec::new();
        query_selector::<&Node, QueryAll>(
            root_node,
            selector_list,
            &mut results,
            self.may_use_invalidation_for(scope),
        );

        results.iter().map(|node| node.id).collect()
    }

    fn may_use_invalidation_for(&self, scope: NodeId) -> MayUseInvalidation {
        if scope == self.root_node_id {
            MayUseInvalidation::Yes
        } else {
            MayUseInvalidation::No
        }
    }

    /// Test whether the node identified by `node_id` matches the selector
    /// specified as a string.
    ///
    /// Non-element nodes never match.
    pub fn matches_selector(&self, node_id: NodeId, selector: &str) -> Result<bool, ParseError> {
        let selector_list = self.try_parse_selector_list(selector)?;
        Ok(self.nodes[node_id].matches_selector_raw(&selector_list))
    }

    /// Find the closest matching element at or above the node identified by
    /// `node_id`.
    ///
    /// Non-element nodes never match and return `None`.
    pub fn closest(&self, node_id: NodeId, selector: &str) -> Result<Option<NodeId>, ParseError> {
        let selector_list = self.try_parse_selector_list(selector)?;
        Ok(self.nodes[node_id].closest_raw(&selector_list))
    }

    pub fn try_parse_selector_list(
        &self,
        input: &str,
    ) -> Result<SelectorList<SelectorImpl>, ParseError> {
        let url_extra_data = self.url.url_extra_data();
        SelectorParser::parse_author_origin_no_namespace(input, &url_extra_data)
    }
}

impl Node {
    /// Find the first descendant of this node that matches the selector(s)
    /// specified in `selector_list`.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    ///
    /// Text and comment scope nodes return no matches.
    pub fn query_selector_raw(&self, selector_list: &SelectorList<SelectorImpl>) -> Option<NodeId> {
        let mut result = None;
        query_selector::<&Node, QueryFirst>(
            self,
            selector_list,
            &mut result,
            MayUseInvalidation::No,
        );
        result.map(|node| node.id)
    }

    /// Find all descendants of this node that match the selector(s) specified
    /// in `selector_list`, in tree order.
    ///
    /// The scope node itself is never matched. Selector parts may match nodes
    /// outside the scope while evaluating relationships between descendants.
    ///
    /// Text and comment scope nodes return no matches.
    pub fn query_selector_all_raw(
        &self,
        selector_list: &SelectorList<SelectorImpl>,
    ) -> SmallVec<[NodeId; 32]> {
        let mut results = SmallVec::new();
        query_selector::<&Node, QueryAll>(
            self,
            selector_list,
            &mut results,
            MayUseInvalidation::No,
        );
        results.iter().map(|node| node.id).collect()
    }

    /// Test whether this element matches the selector(s) specified in
    /// `selector_list`.
    ///
    /// Non-element nodes never match.
    pub fn matches_selector_raw(&self, selector_list: &SelectorList<SelectorImpl>) -> bool {
        if !self.is_element() {
            return false;
        }

        element_matches(&self, selector_list, self.owner_doc().quirks_mode())
    }

    /// Find the closest matching element at or above this element.
    ///
    /// Non-element nodes never match and return `None`.
    pub fn closest_raw(&self, selector_list: &SelectorList<SelectorImpl>) -> Option<NodeId> {
        if !self.is_element() {
            return None;
        }

        element_closest(self, selector_list, self.owner_doc().quirks_mode()).map(|node| node.id)
    }
}

//! Enable the dom to participate in styling by servo
//!

use blitz_traits::node_id::NodeId;
use std::ptr::NonNull;
use std::sync::Mutex;
use std::sync::atomic::Ordering;

use crate::StyleThreading;
use crate::layout::damage::compute_layout_damage;
use crate::node::Node;
use crate::node::NodeData;
use markup5ever::{LocalName, LocalNameStaticSet, Namespace, NamespaceStaticSet, local_name, ns};
use selectors::bloom::BLOOM_HASH_MASK;
use selectors::{
    Element, OpaqueElement,
    attr::{AttrSelectorOperation, NamespaceConstraint},
    matching::{ElementSelectorFlags, MatchingContext, VisitedHandlingMode},
    sink::Push,
};
use style::CaseSensitivityExt;
use style::animation::AnimationSetKey;
use style::animation::AnimationState;
use style::applicable_declarations::ApplicableDeclarationBlock;
use style::bloom::each_relevant_element_hash;
use style::color::AbsoluteColor;
use style::data::{ElementDataMut, ElementDataRef};
use style::global_style_data::STYLE_THREAD_POOL;
use style::invalidation::element::element_wrapper::ElementSnapshot;
use style::invalidation::element::invalidator::SiblingTraversalMap;
use style::invalidation::element::relative_selector::{
    DomMutationOperation, RelativeSelectorInvalidator,
};
use style::invalidation::element::restyle_hints::RestyleHint;
use style::properties::ComputedValues;
use style::properties::{Importance, PropertyDeclaration};
use style::rule_tree::CascadeLevel;
use style::rule_tree::CascadeOrigin;
use style::selector_parser::PseudoElement;
use style::selector_parser::RestyleDamage;
use style::stylesheets::layer_rule::LayerOrder;
use style::stylesheets::scope_rule::ImplicitScopeRoot;
use style::values::AtomString;
use style::values::specified::{NoCalcPercentage, XLang};
use style::{
    Atom,
    context::{
        QuirksMode, RegisteredSpeculativePainter, RegisteredSpeculativePainters,
        SharedStyleContext, StyleContext, ThreadLocalStyleContext,
    },
    dom::{LayoutIterator, NodeInfo, OpaqueNode, TDocument, TElement, TNode, TShadowRoot},
    global_style_data::GLOBAL_STYLE_DATA,
    properties::PropertyDeclarationBlock,
    selector_parser::{NonTSPseudoClass, SelectorImpl},
    servo_arc::{Arc, ArcBorrow},
    shared_lock::{Locked, SharedRwLock, StylesheetGuards},
    stylist::RuleInclusion,
    thread_state::ThreadState,
    traversal::{DomTraversal, resolve_style},
    traversal_flags::TraversalFlags,
    values::{AtomIdent, GenericAtomIdent},
};
use style_dom::ElementState;

use style::values::computed::text::TextAlign as StyloTextAlign;

impl crate::document::BaseDocument {
    fn invalidate_relative_snapshots(&self) -> (bool, bool) {
        use selectors::context::SelectorCaches;
        use selectors::matching::{
            CompoundSelectorMatchingResult, MatchingContext, MatchingForInvalidation, MatchingMode,
            NeedsSelectorFlags, matches_compound_selector_from,
        };
        use style::invalidation::element::element_wrapper::ElementWrapper;

        let mut rel_match_dirty = false;
        let mut rel_filter_dirty = false;
        let quirks = self.stylist.quirks_mode();
        let mut tmp_caches = SelectorCaches::default();

        for (opaque, snapshot) in self.snapshots.iter() {
            let id = NodeId::from_u64(opaque.id() as u64);
            let Some(element) = self
                .nodes
                .get(id)
                .filter(|node| node.flags.is_in_document())
                .and_then(|node| node.as_element())
            else {
                continue;
            };
            let state = snapshot.state().unwrap_or_else(|| element.state()) ^ element.state();
            // Precisely test whether any *changed* state/class/id/attr on this element actually
            // matches a `:has()` dependency compound selector on either the new element or old
            // snapshot. Also separate `rel_match_dirty` (match-result cache) from `rel_filter_dirty`
            // (subtree bloom filter, which only hashes tag/id/class/attr names and never needs
            // clearing on pseudo-state changes or removals).
            if (!rel_match_dirty || !rel_filter_dirty) && (!state.is_empty() || snapshot.has_attrs())
            {
                let wrapper = ElementWrapper::new(element, &self.snapshots);
                let mut check_dep = |dep: &style::invalidation::element::invalidation_map::Dependency,
                                     may_dirty_filter: bool,
                                     match_dirty: &mut bool,
                                     filter_dirty: &mut bool| {
                    if *match_dirty && (!may_dirty_filter || *filter_dirty) {
                        return;
                    }
                    // `dep.selector_offset` is in match order (right-to-left), while
                    // `matches_compound_selector_from` takes a parse-order offset. Convert
                    // by subtracting the compound's length from `len - selector_offset`.
                    let compound_len = dep.selector.iter_from(dep.selector_offset).count();
                    if compound_len == 0 {
                        return;
                    }
                    let start_parse_offset = (dep.selector.len() - dep.selector_offset) - compound_len;
                    let mut ctx = MatchingContext::new(
                        MatchingMode::Normal,
                        None,
                        &mut tmp_caches,
                        quirks,
                        NeedsSelectorFlags::No,
                        MatchingForInvalidation::Yes,
                    );
                    let new_matched = !matches!(
                        matches_compound_selector_from(&dep.selector, start_parse_offset, &mut ctx, &element),
                        CompoundSelectorMatchingResult::NotMatched
                    );
                    let old_matched = !new_matched
                        && !matches!(
                            matches_compound_selector_from(&dep.selector, start_parse_offset, &mut ctx, &wrapper),
                            CompoundSelectorMatchingResult::NotMatched
                        );
                    if new_matched || old_matched {
                        *match_dirty = true;
                        if may_dirty_filter && new_matched {
                            *filter_dirty = true;
                        }
                    }
                };
                self.stylist
                    .for_each_cascade_data_with_scope(element, |data, _| {
                        let map = data.relative_selector_invalidation_map();
                        if !state.is_empty() && !map.state_affecting_selectors.is_empty() {
                            map.state_affecting_selectors.lookup_with_additional(
                                element,
                                quirks,
                                None,
                                &[],
                                state,
                                |dep| {
                                    if dep.state.intersects(state) {
                                        // Pseudo-states are never hashed into RelativeSelectorFilterMap.
                                        check_dep(&dep.dep, false, &mut rel_match_dirty, &mut rel_filter_dirty);
                                    }
                                    !rel_match_dirty
                                },
                            );
                        }
                        if !snapshot.has_attrs() {
                            return;
                        }
                        let case_sens = quirks.classes_and_ids_case_sensitivity();
                        // Removed classes cannot cause Bloom filter false negatives.
                        snapshot.each_class(|c| {
                            if !rel_match_dirty && !element.has_class(c, case_sens) {
                                if let Some(deps) = map.class_to_selector.get(c, quirks) {
                                    for dep in deps {
                                        check_dep(dep, false, &mut rel_match_dirty, &mut rel_filter_dirty);
                                    }
                                }
                            }
                        });
                        // Added classes may dirty both match cache and Bloom filter if compound matches.
                        element.each_class(|c| {
                            if (!rel_match_dirty || !rel_filter_dirty)
                                && !snapshot.has_class(c, case_sens)
                            {
                                if let Some(deps) = map.class_to_selector.get(c, quirks) {
                                    for dep in deps {
                                        check_dep(dep, true, &mut rel_match_dirty, &mut rel_filter_dirty);
                                    }
                                }
                            }
                        });
                        if snapshot.id_attr() != element.id() {
                            if let Some(old_id) = snapshot.id_attr() {
                                if let Some(deps) =
                                    map.id_to_selector.get(AtomIdent::cast(old_id), quirks)
                                {
                                    for dep in deps {
                                        check_dep(dep, false, &mut rel_match_dirty, &mut rel_filter_dirty);
                                    }
                                }
                            }
                            if let Some(new_id) = element.id() {
                                if let Some(deps) =
                                    map.id_to_selector.get(AtomIdent::cast(new_id), quirks)
                                {
                                    for dep in deps {
                                        check_dep(dep, true, &mut rel_match_dirty, &mut rel_filter_dirty);
                                    }
                                }
                            }
                        }
                        snapshot.each_attr_changed(|name| {
                            if let Some(deps) = map.other_attribute_affecting_selectors.get(name) {
                                let had_attr = snapshot
                                    .attrs
                                    .as_deref()
                                    .is_some_and(|attrs| attrs.iter().any(|(n, _)| n.local_name == *name));
                                let has_attr = element
                                    .element_data()
                                    .is_some_and(|e| e.attrs().iter().any(|a| a.name.local == **name));
                                let attr_added = !had_attr && has_attr;
                                for dep in deps {
                                    check_dep(dep, attr_added, &mut rel_match_dirty, &mut rel_filter_dirty);
                                }
                            }
                        });
                    });
            }
            if element.relative_selector_search_direction().is_empty() {
                continue;
            }
            self.relative_invalidator(
                element,
                Some(&self.snapshots),
                SiblingTraversalMap::default(),
            )
            .invalidate_relative_selectors_for_this(
                &self.stylist,
                |element, scope, data, quirks, collector| {
                    let map = data.relative_selector_invalidation_map();
                    if !state.is_empty() {
                        map.state_affecting_selectors.lookup_with_additional(
                            *element,
                            quirks,
                            None,
                            &[],
                            state,
                            |dependency| {
                                if dependency.state.intersects(state) {
                                    collector.add_dependency(&dependency.dep, *element, scope);
                                }
                                true
                            },
                        );
                    }
                    if snapshot.has_attrs() {
                        let mut add_class = |class: &AtomIdent| {
                            if let Some(dependencies) = map.class_to_selector.get(class, quirks) {
                                for dependency in dependencies {
                                    collector.add_dependency(dependency, *element, scope);
                                }
                            }
                        };
                        snapshot.each_class(&mut add_class);
                        element.each_class(add_class);
                        for id in [snapshot.id_attr(), element.id()].into_iter().flatten() {
                            if let Some(dependencies) =
                                map.id_to_selector.get(AtomIdent::cast(id), quirks)
                            {
                                for dependency in dependencies {
                                    collector.add_dependency(dependency, *element, scope);
                                }
                            }
                        }
                        let mut add_attribute = |name: &style::LocalName| {
                            if let Some(dependencies) =
                                map.other_attribute_affecting_selectors.get(name)
                            {
                                for dependency in dependencies {
                                    collector.add_dependency(dependency, *element, scope);
                                }
                            }
                        };
                        snapshot.each_attr_changed(&mut add_attribute);
                        element.each_attr_name(add_attribute);
                    }
                },
            );
        }
        (rel_match_dirty, rel_filter_dirty)
    }

    fn relative_invalidator<'a>(
        &'a self,
        element: &'a Node,
        snapshots: Option<&'a style::selector_parser::SnapshotMap>,
        sibling_traversal_map: SiblingTraversalMap<&'a Node>,
    ) -> RelativeSelectorInvalidator<'a, 'a, &'a Node> {
        RelativeSelectorInvalidator {
            element,
            quirks_mode: self.stylist.quirks_mode(),
            snapshot_table: snapshots,
            invalidated: |element, result| {
                if result.has_invalidated_siblings() {
                    if let Some(parent) = TElement::traversal_parent(&element) {
                        parent.set_dirty_descendants();
                        parent.mark_ancestors_dirty();
                    }
                }
                if result.has_invalidated_descendants() || result.has_invalidated_self() {
                    element.mark_ancestors_dirty();
                }
            },
            sibling_traversal_map,
            _marker: std::marker::PhantomData,
        }
    }

    pub(crate) fn note_subtree_inserted_for_selector_caches(&mut self, root_id: NodeId) {
        if self.selector_caches_rel_filter_dirty {
            return;
        }
        use selectors::context::SelectorCaches;
        use selectors::matching::{
            CompoundSelectorMatchingResult, MatchingContext, MatchingForInvalidation, MatchingMode,
            NeedsSelectorFlags, matches_compound_selector_from,
        };

        let quirks = self.stylist.quirks_mode();
        let mut tmp_caches = SelectorCaches::default();
        let mut dirty = false;
        let mut stack = vec![root_id];

        while let Some(id) = stack.pop() {
            let Some(node) = self.nodes.get(id) else {
                continue;
            };
            for &child in &node.children {
                stack.push(child);
            }
            let Some(element) = node.as_element() else {
                continue;
            };
            let mut check_dep = |dep: &style::invalidation::element::invalidation_map::Dependency,
                                 dirty: &mut bool| {
                if *dirty {
                    return;
                }
                let compound_len = dep.selector.iter_from(dep.selector_offset).count();
                if compound_len == 0 {
                    return;
                }
                let start_parse_offset = (dep.selector.len() - dep.selector_offset) - compound_len;
                let mut ctx = MatchingContext::new(
                    MatchingMode::Normal,
                    None,
                    &mut tmp_caches,
                    quirks,
                    NeedsSelectorFlags::No,
                    MatchingForInvalidation::Yes,
                );
                if !matches!(
                    matches_compound_selector_from(&dep.selector, start_parse_offset, &mut ctx, &element),
                    CompoundSelectorMatchingResult::NotMatched
                ) {
                    *dirty = true;
                }
            };
            self.stylist
                .for_each_cascade_data_with_scope(element, |data, _| {
                    if dirty {
                        return;
                    }
                    let map = data.relative_selector_invalidation_map();
                    let add_map = data.relative_invalidation_map_attributes();
                    if let Some(id_atom) = element.id() {
                        if let Some(deps) = map.id_to_selector.get(AtomIdent::cast(id_atom), quirks) {
                            for dep in deps {
                                check_dep(dep, &mut dirty);
                            }
                        }
                    }
                    element.each_class(|c| {
                        if !dirty {
                            if let Some(deps) = map.class_to_selector.get(c, quirks) {
                                for dep in deps {
                                    check_dep(dep, &mut dirty);
                                }
                            }
                        }
                    });
                    element.each_attr_name(|name| {
                        if !dirty {
                            if let Some(deps) = map.other_attribute_affecting_selectors.get(name) {
                                for dep in deps {
                                    check_dep(dep, &mut dirty);
                                }
                            }
                        }
                    });
                    if !dirty {
                        if let Some(deps) = add_map.type_to_selector.get(element.local_name()) {
                            for dep in deps {
                                check_dep(dep, &mut dirty);
                            }
                        }
                    }
                });
            if dirty {
                self.selector_caches_rel_filter_dirty = true;
                return;
            }
        }
    }

    pub(crate) fn invalidate_relative_tree_change(&self, id: NodeId, removing: bool) {
        use ElementSelectorFlags as Flags;
        let Some(element) = self.nodes.get(id).and_then(|node| node.as_element()) else {
            return;
        };
        let prev = element.prev_sibling_element();
        let next = element.next_sibling_element();
        let inherited = Element::parent_element(&element).map_or(Flags::empty(), |parent| {
            parent.relative_selector_search_direction()
                & Flags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR
        }) | prev.map_or(Flags::empty(), |previous| {
            previous.relative_selector_search_direction()
                & Flags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR_SIBLING
        });
        if inherited.is_empty() {
            return;
        }
        if let (Some(prev), Some(next)) = (prev, next) {
            self.relative_invalidator(
                prev,
                None,
                SiblingTraversalMap::new(prev, prev.prev_sibling_element(), Some(next)),
            )
            .invalidate_relative_selectors_for_dom_mutation(
                false,
                &self.stylist,
                Flags::empty(),
                DomMutationOperation::SideEffectPrevSibling,
            );
            self.relative_invalidator(
                next,
                None,
                SiblingTraversalMap::new(next, Some(prev), next.next_sibling_element()),
            )
            .invalidate_relative_selectors_for_dom_mutation(
                false,
                &self.stylist,
                Flags::empty(),
                DomMutationOperation::SideEffectNextSibling,
            );
        }
        let operation = if removing {
            DomMutationOperation::Remove
        } else {
            DomMutationOperation::Insert
        };
        self.relative_invalidator(element, None, SiblingTraversalMap::default())
            .invalidate_relative_selectors_for_dom_mutation(
                true,
                &self.stylist,
                inherited,
                operation,
            );
    }

    #[inline]
    pub(crate) fn is_node_non_empty(&self, node_id: NodeId) -> bool {
        let Some(node) = self.nodes.get(node_id) else {
            return false;
        };
        node.children.iter().any(|&cid| {
            self.nodes.get(cid).is_some_and(|c| match &c.data {
                NodeData::Element(_) => true,
                NodeData::Text(t) => !t.content.is_empty(),
                _ => false,
            })
        })
    }

    /// Precisely determines whether inserting or removing `subtree_root` under `parent_id`
    /// can invalidate any cached `:has(...)` match result, avoiding unnecessary wipes of
    /// `persistent_selector_caches.relative_selector` on unrelated DOM mutations
    /// (e.g. chat lines, world markers, HUD labels).
    pub(crate) fn note_subtree_mutated_for_rel_match(
        &mut self,
        parent_id: Option<NodeId>,
        subtree_root: NodeId,
        parent_empty_toggled: bool,
    ) {
        if self.selector_caches_rel_match_dirty {
            return;
        }
        if parent_empty_toggled {
            self.selector_caches_rel_match_dirty = true;
            return;
        }
        // If the direct parent itself anchors a relative selector (e.g. `:has(> :nth-child(2))`),
        // any direct child addition/removal may affect it.
        if let Some(pid) = parent_id {
            if let Some(pel) = self.nodes.get(pid).and_then(|n| n.element_data()) {
                if pel
                    .selector_flags
                    .get()
                    .intersects(ElementSelectorFlags::ANCHORS_RELATIVE_SELECTOR)
                {
                    self.selector_caches_rel_match_dirty = true;
                    return;
                }
            }
        }
        let quirks = self.stylist.quirks_mode();
        let mut stack: smallvec::SmallVec<[NodeId; 16]> = smallvec::smallvec![subtree_root];
        let mut visited = 0usize;
        while let Some(id) = stack.pop() {
            visited += 1;
            if visited > 32 {
                self.selector_caches_rel_match_dirty = true;
                return;
            }
            let Some(node) = self.nodes.get(id) else {
                continue;
            };
            if let Some(el) = node.element_data() {
                let mut hit = false;
                let tag_key = GenericAtomIdent::cast(&el.name.local);
                for (cascade, _) in self.stylist.iter_origins() {
                    let map = cascade.relative_selector_invalidation_map();
                    if let Some(ref id_atom) = el.id {
                        if map
                            .id_to_selector
                            .get(AtomIdent::cast(id_atom), quirks)
                            .is_some()
                        {
                            hit = true;
                            break;
                        }
                    }
                    if el.classes.iter().any(|c| {
                        map.class_to_selector
                            .get(AtomIdent::cast(c), quirks)
                            .is_some()
                    }) {
                        hit = true;
                        break;
                    }
                    if !map.state_affecting_selectors.is_empty() && !node.state().is_empty() {
                        hit = true;
                        break;
                    }
                    if el.attrs().iter().any(|a| {
                        map.other_attribute_affecting_selectors
                            .contains_key(GenericAtomIdent::cast(&a.name.local))
                    }) {
                        hit = true;
                        break;
                    }
                    // Also check tag-based `:has(custom-tag)` tracked by `LiveHasTokens`.
                    if cascade.tracked_has_local_names().contains(tag_key) {
                        hit = true;
                        break;
                    }
                }
                if hit {
                    self.selector_caches_rel_match_dirty = true;
                    return;
                }
            }
            for &cid in node.children.iter() {
                stack.push(cid);
            }
        }
    }

    pub(crate) fn rebuild_live_has_tokens(&mut self) {
        self.live_has_class_counts.clear();
        self.live_has_id_counts.clear();
        self.live_has_local_name_counts.clear();
        self.live_has_attr_counts.clear();
        self.live_has_non_empty_class_counts.clear();
        for (cascade, _) in self.stylist.iter_origins() {
            for c in cascade.tracked_has_classes() {
                self.live_has_class_counts.entry(c.clone()).or_insert(0);
            }
            for id in cascade.tracked_has_ids() {
                self.live_has_id_counts.entry(id.clone()).or_insert(0);
            }
            for ln in cascade.tracked_has_local_names() {
                self.live_has_local_name_counts.entry(ln.clone()).or_insert(0);
            }
            for a in cascade.tracked_has_attrs() {
                self.live_has_attr_counts.entry(a.clone()).or_insert(0);
            }
            for nec in cascade.tracked_has_non_empty_classes() {
                self.live_has_non_empty_class_counts
                    .entry(nec.clone())
                    .or_insert(0);
            }
        }
        for &shadow_id in &self.shadow_root_nodes {
            if let Some(cascade) = self.nodes.get(shadow_id).and_then(|n| n.shadow_cascade()) {
                for c in cascade.tracked_has_classes() {
                    self.live_has_class_counts.entry(c.clone()).or_insert(0);
                }
                for id in cascade.tracked_has_ids() {
                    self.live_has_id_counts.entry(id.clone()).or_insert(0);
                }
                for ln in cascade.tracked_has_local_names() {
                    self.live_has_local_name_counts.entry(ln.clone()).or_insert(0);
                }
                for a in cascade.tracked_has_attrs() {
                    self.live_has_attr_counts.entry(a.clone()).or_insert(0);
                }
                for nec in cascade.tracked_has_non_empty_classes() {
                    self.live_has_non_empty_class_counts
                        .entry(nec.clone())
                        .or_insert(0);
                }
            }
        }

        let any_tracked = !self.live_has_class_counts.is_empty()
            || !self.live_has_id_counts.is_empty()
            || !self.live_has_local_name_counts.is_empty()
            || !self.live_has_attr_counts.is_empty()
            || !self.live_has_non_empty_class_counts.is_empty();

        {
            let live = self.stylist.live_has_tokens_mut();
            live.classes.clear();
            live.ids.clear();
            live.local_names.clear();
            live.attrs.clear();
            live.non_empty_classes.clear();
            if !any_tracked {
                live.enabled = false;
                self.live_has_tokens_need_rebuild = false;
                return;
            }
            live.enabled = true;
        }

        let track_non_empty = !self.live_has_non_empty_class_counts.is_empty();
        let track_attrs = !self.live_has_attr_counts.is_empty();
        let track_tags = !self.live_has_local_name_counts.is_empty();

        for (node_id, node) in self.nodes.iter() {
            if !node.flags.is_in_document() {
                continue;
            }
            let Some(el) = node.element_data() else {
                continue;
            };
            let non_empty = track_non_empty
                && !el.classes.is_empty()
                && self.is_node_non_empty(node_id);
            let live = self.stylist.live_has_tokens_mut();
            if let Some(ref id_atom) = el.id {
                if let Some(cnt) = self.live_has_id_counts.get_mut(id_atom) {
                    if *cnt == 0 {
                        live.ids.insert(id_atom.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                }
            }
            for cls in &el.classes {
                if let Some(cnt) = self.live_has_class_counts.get_mut(cls) {
                    if *cnt == 0 {
                        live.classes.insert(cls.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                }
                if non_empty {
                    if let Some(cnt) = self.live_has_non_empty_class_counts.get_mut(cls) {
                        if *cnt == 0 {
                            live.non_empty_classes.insert(cls.clone());
                        }
                        *cnt = cnt.saturating_add(1);
                    }
                }
            }
            if track_tags {
                let tag_key = GenericAtomIdent::cast(&el.name.local);
                if let Some(cnt) = self.live_has_local_name_counts.get_mut(tag_key) {
                    if *cnt == 0 {
                        live.local_names.insert(tag_key.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                }
            }
            if track_attrs {
                for attr in el.attrs() {
                    let attr_key = GenericAtomIdent::cast(&attr.name.local);
                    if let Some(cnt) = self.live_has_attr_counts.get_mut(attr_key) {
                        if *cnt == 0 {
                            live.attrs.insert(attr_key.clone());
                        }
                        *cnt = cnt.saturating_add(1);
                    }
                }
            }
        }
        let live = self.stylist.live_has_tokens();
        self.prev_resolve_has_classes = live.classes.clone();
        self.prev_resolve_has_ids = live.ids.clone();
        self.prev_resolve_has_local_names = live.local_names.clone();
        self.prev_resolve_has_attrs = live.attrs.clone();
        self.prev_resolve_has_non_empty_classes = live.non_empty_classes.clone();
        self.live_has_tokens_need_rebuild = false;
    }

    /// Incrementally updates `live_has_*_counts` and `self.stylist.live_has_tokens()`
    /// when an element enters/leaves the document or mutates a tracked attribute.
    #[inline]
    pub(crate) fn note_live_has_tokens_for_node(&mut self, node_id: NodeId, add: bool) {
        if self.live_has_tokens_need_rebuild || !self.stylist.live_has_tokens().enabled {
            return;
        }
        let non_empty = !self.live_has_non_empty_class_counts.is_empty()
            && self
                .nodes
                .get(node_id)
                .and_then(|n| n.element_data())
                .is_some_and(|el| !el.classes.is_empty())
            && self.is_node_non_empty(node_id);
        let Some(el) = self.nodes.get(node_id).and_then(|n| n.element_data()) else {
            return;
        };
        let live = self.stylist.live_has_tokens_mut();
        if let Some(ref id_atom) = el.id {
            if let Some(cnt) = self.live_has_id_counts.get_mut(id_atom) {
                if add {
                    if *cnt == 0 {
                        live.ids.insert(id_atom.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                } else {
                    *cnt = cnt.saturating_sub(1);
                    if *cnt == 0 {
                        live.ids.remove(id_atom);
                    }
                }
            }
        }
        for cls in &el.classes {
            if let Some(cnt) = self.live_has_class_counts.get_mut(cls) {
                if add {
                    if *cnt == 0 {
                        live.classes.insert(cls.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                } else {
                    *cnt = cnt.saturating_sub(1);
                    if *cnt == 0 {
                        live.classes.remove(cls);
                    }
                }
            }
            if non_empty {
                if let Some(cnt) = self.live_has_non_empty_class_counts.get_mut(cls) {
                    if add {
                        if *cnt == 0 {
                            live.non_empty_classes.insert(cls.clone());
                        }
                        *cnt = cnt.saturating_add(1);
                    } else {
                        *cnt = cnt.saturating_sub(1);
                        if *cnt == 0 {
                            live.non_empty_classes.remove(cls);
                        }
                    }
                }
            }
        }
        if !self.live_has_local_name_counts.is_empty() {
            let tag_key = GenericAtomIdent::cast(&el.name.local);
            if let Some(cnt) = self.live_has_local_name_counts.get_mut(tag_key) {
                if add {
                    if *cnt == 0 {
                        live.local_names.insert(tag_key.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                } else {
                    *cnt = cnt.saturating_sub(1);
                    if *cnt == 0 {
                        live.local_names.remove(tag_key);
                    }
                }
            }
        }
        if !self.live_has_attr_counts.is_empty() {
            for attr in el.attrs() {
                let attr_key = GenericAtomIdent::cast(&attr.name.local);
                if let Some(cnt) = self.live_has_attr_counts.get_mut(attr_key) {
                    if add {
                        if *cnt == 0 {
                            live.attrs.insert(attr_key.clone());
                        }
                        *cnt = cnt.saturating_add(1);
                    } else {
                        *cnt = cnt.saturating_sub(1);
                        if *cnt == 0 {
                            live.attrs.remove(attr_key);
                        }
                    }
                }
            }
        }
    }

    /// Updates `live_has_non_empty_class_counts` when an in-document element transitions
    /// between CSS `:empty` and non-`:empty`.
    #[inline]
    pub(crate) fn note_live_has_non_empty_transition(&mut self, node_id: NodeId, was_non_empty: bool) {
        if self.live_has_tokens_need_rebuild || self.live_has_non_empty_class_counts.is_empty() {
            return;
        }
        let Some(node) = self.nodes.get(node_id) else {
            return;
        };
        if !node.flags.is_in_document() {
            return;
        }
        let is_non_empty = self.is_node_non_empty(node_id);
        if was_non_empty == is_non_empty {
            return;
        }
        let Some(el) = self.nodes.get(node_id).and_then(|n| n.element_data()) else {
            return;
        };
        let live = self.stylist.live_has_tokens_mut();
        for cls in &el.classes {
            if let Some(cnt) = self.live_has_non_empty_class_counts.get_mut(cls) {
                if is_non_empty {
                    if *cnt == 0 {
                        live.non_empty_classes.insert(cls.clone());
                    }
                    *cnt = cnt.saturating_add(1);
                } else {
                    *cnt = cnt.saturating_sub(1);
                    if *cnt == 0 {
                        live.non_empty_classes.remove(cls);
                    }
                }
            }
        }
    }

    pub fn resolve_stylist(&mut self, now: f64) {
        let mut stylo_phases_us = [0u32; 6];
        let st0 = crate::util::PerfTimer::now();
        let shadow_was_dirty = self.shadow_styles_dirty;
        self.rebuild_shadow_styles();
        stylo_phases_us[0] = st0.elapsed_us_u32();
        style::thread_state::enter(ThreadState::LAYOUT);

        let st1 = crate::util::PerfTimer::now();
        let stylist_was_dirty = self.stylist_dirty;
        {
            let read_guard = self.guard.read();
            let guards = StylesheetGuards {
                author: &read_guard,
                ua_or_user: &read_guard,
            };
            let root = TDocument::as_node(&&self.nodes[self.root_node_id])
                .first_element_child()
                .unwrap()
                .as_element()
                .unwrap();
            self.stylist
                .flush(&guards)
                .process_style(root, Some(&self.snapshots));
        }
        self.stylist_dirty = false;

        if (stylist_was_dirty || shadow_was_dirty)
            && self.style_depends_on_attr(&local_name!("style"))
        {
            let guard_clone = self.guard.clone();
            for (_, node) in self.nodes.iter_mut() {
                if let Some(el) = node.element_data_mut() {
                    if el.style_attr_dirty {
                        el.ensure_style_attr_serialized(&guard_clone);
                    }
                }
            }
        }

        if stylist_was_dirty || shadow_was_dirty || self.live_has_tokens_need_rebuild {
            self.rebuild_live_has_tokens();
        } else if self.stylist.live_has_tokens().enabled {
            let live = self.stylist.live_has_tokens();
            let needs_has_restyle = live
                .classes
                .iter()
                .any(|c| !self.prev_resolve_has_classes.contains(c))
                || live.ids.iter().any(|id| !self.prev_resolve_has_ids.contains(id))
                || live
                    .local_names
                    .iter()
                    .any(|ln| !self.prev_resolve_has_local_names.contains(ln))
                || live.attrs.iter().any(|a| !self.prev_resolve_has_attrs.contains(a))
                || live
                    .non_empty_classes
                    .iter()
                    .any(|c| !self.prev_resolve_has_non_empty_classes.contains(c))
                || self
                    .prev_resolve_has_non_empty_classes
                    .iter()
                    .any(|c| !live.non_empty_classes.contains(c));
            let any_changed = needs_has_restyle
                || self.prev_resolve_has_classes.len() != live.classes.len()
                || self.prev_resolve_has_ids.len() != live.ids.len()
                || self.prev_resolve_has_local_names.len() != live.local_names.len()
                || self.prev_resolve_has_attrs.len() != live.attrs.len()
                || self.prev_resolve_has_non_empty_classes.len() != live.non_empty_classes.len();
            if needs_has_restyle {
                // A tracked positive `:has(...)` token was absent at the previous resolve
                // and is now present. Trigger a one-time subtree restyle so newly eligible
                // `:has(...)` rules match and stamp Stylo's relative-selector flags.
                // Transient 1 -> 0 -> 1 rebuilds within the same frame do not trigger this path.
                self.selector_caches_rel_match_dirty = true;
                self.selector_caches_rel_filter_dirty = true;
                let root_el_id = self.root_element().id;
                self.nodes[root_el_id].set_restyle_hint(RestyleHint::restyle_subtree());
            }
            if any_changed {
                let live = self.stylist.live_has_tokens();
                self.prev_resolve_has_classes = live.classes.clone();
                self.prev_resolve_has_ids = live.ids.clone();
                self.prev_resolve_has_local_names = live.local_names.clone();
                self.prev_resolve_has_attrs = live.attrs.clone();
                self.prev_resolve_has_non_empty_classes = live.non_empty_classes.clone();
            }
        }
        let guard = &self.guard;
        let guards = StylesheetGuards {
            author: &guard.read(),
            ua_or_user: &guard.read(),
        };

        let (snap_rel_match_dirty, snap_rel_filter_dirty) = self.invalidate_relative_snapshots();
        if stylist_was_dirty {
            self.persistent_selector_caches = selectors::context::SelectorCaches::default();
            self.selector_caches_nth_dirty = false;
            self.selector_caches_rel_match_dirty = false;
            self.selector_caches_rel_filter_dirty = false;
        } else {
            if self.selector_caches_nth_dirty {
                self.persistent_selector_caches.nth_index = Default::default();
                self.selector_caches_nth_dirty = false;
            }
            if self.selector_caches_rel_match_dirty || snap_rel_match_dirty {
                self.persistent_selector_caches.relative_selector = Default::default();
                self.selector_caches_rel_match_dirty = false;
            }
            if self.selector_caches_rel_filter_dirty || snap_rel_filter_dirty {
                self.persistent_selector_caches.relative_selector_filter_map = Default::default();
                self.selector_caches_rel_filter_dirty = false;
            }
        }
        stylo_phases_us[1] = st1.elapsed_us_u32();

        // Mark actively animating nodes as dirty, pruning animations that are currently
        // inside an already-cascaded constant keyframe plateau / delay window or belong
        // to an entirely `visibility: hidden` subtree with zero `visibility: visible` descendants.
        let mut invisible_skipped_nodes: smallvec::SmallVec<[NodeId; 4]> =
            smallvec::SmallVec::new();
        let mut sets = self.animations.sets.write();
        for (key, set) in sets.iter_mut() {
            let node_id = NodeId::from_u64(key.node.id() as u64);

            // Drop animations belonging to nodes that are no longer in the
            // document. A removed element is never restyled, so it would never
            // get a chance to cancel its own animations; an infinite animation
            // would then keep `has_active_animations` set forever and force a
            // redraw every frame. Emptying the set here lets the `retain` below
            // discard it so the flag can clear on this same pass.
            let in_document = self
                .nodes
                .get(node_id)
                .is_some_and(|node| node.flags.is_in_document());
            if !in_document {
                set.animations.clear();
                set.transitions.clear();
                continue;
            }

            if !set.needs_animation_ticks() {
                continue;
            }

            const TIME_F32_EPS_SECS: f64 = 2e-7;
            for animation in set.animations.iter_mut() {
                if animation.state == AnimationState::Pending
                    && animation.started_at <= now + TIME_F32_EPS_SECS
                {
                    animation.state = AnimationState::Running;
                }
                animation.iterate_if_necessary(now + TIME_F32_EPS_SECS);

                if animation.state == AnimationState::Running
                    && animation.has_ended(now + TIME_F32_EPS_SECS)
                {
                    animation.state = AnimationState::Finished;
                }
            }

            for transition in set.transitions.iter_mut() {
                if transition.state == AnimationState::Pending
                    && transition.start_time <= now + TIME_F32_EPS_SECS
                {
                    transition.state = AnimationState::Running;
                }
                if transition.state == AnimationState::Running
                    && transition.has_ended(now + TIME_F32_EPS_SECS)
                {
                    transition.state = AnimationState::Finished;
                }
            }

            if self.incremental_layout
                && self.nodes[node_id].primary_styles().is_some()
                && set.is_settled_at(now)
            {
                continue;
            }

            if self.incremental_layout
                && key.pseudo_element.is_none()
                && self.is_animation_target_effectively_invisible(node_id, set)
            {
                set.clear_settled_windows();
                invisible_skipped_nodes.push(node_id);
                continue;
            }

            let anim_hint = if key.pseudo_element.is_none()
                && self.nodes[node_id].primary_styles().is_some()
            {
                let mut h = RestyleHint::empty();
                if !set.animations.is_empty() {
                    h |= RestyleHint::RESTYLE_CSS_ANIMATIONS;
                }
                if !set.transitions.is_empty() {
                    h |= RestyleHint::RESTYLE_CSS_TRANSITIONS;
                }
                if h.is_empty() {
                    RestyleHint::RESTYLE_SELF
                } else {
                    h
                }
            } else {
                RestyleHint::RESTYLE_SELF
            };
            self.nodes[node_id].set_restyle_hint(anim_hint);
        }
        drop(sets);

        let st2 = crate::util::PerfTimer::now();
        let mut persistent_caches = std::mem::take(&mut self.persistent_selector_caches);
        let use_parallel =
            matches!(self.style_threading, StyleThreading::Parallel) && !self.initial_layout_done;
        let pool_guard = use_parallel.then(|| STYLE_THREAD_POOL.pool());
        let rayon_pool = pool_guard.as_ref().and_then(|g| g.as_ref());
        // Build the style context used by the style traversal
        let context = SharedStyleContext {
            traversal_flags: TraversalFlags::empty(),
            stylist: &self.stylist,
            options: GLOBAL_STYLE_DATA.options.clone(),
            guards,
            visited_styles_enabled: false,
            animations: self.animations.clone(),
            current_time_for_animations: now,
            snapshot_map: &self.snapshots,
            registered_speculative_painters: &RegisteredPaintersImpl,
        };

        // components/layout_2020/lib.rs:983
        let root = self.root_element();
        // dbg!(root);
        let token = RecalcStyle::pre_traverse(root, &context);

        let mut nodes_needing_style_image_flush = Vec::new();
        if token.should_traverse() {
            // Style the elements, resolving their data
            let mut traverser = RecalcStyle::new(context);
            // `Sequential` bypasses Stylo's global pool. Use parallel Rayon traversal for the
            // initial full-document cascade, and stay sequential on incremental per-frame
            // updates to avoid multi-core thread wakeup/barrier latency for small dirty subtrees.
            style::driver::traverse_dom_with_selector_caches(
                &traverser,
                token,
                rayon_pool,
                if rayon_pool.is_none() {
                    Some(&mut persistent_caches)
                } else {
                    None
                },
            );
            stylo_phases_us[4] = traverser.visited_elements.load(Ordering::Relaxed);
            stylo_phases_us[5] = traverser.damaged_elements.load(Ordering::Relaxed);
            nodes_needing_style_image_flush =
                std::mem::take(traverser.nodes_needing_style_image_flush.get_mut().unwrap());

            // If a descendant inside a previously `visibility: hidden` animated subtree was just
            // restyled to `visibility: visible` on this pass, immediately catch up the skipped
            // ancestor animation so the newly visible child renders with zero frame lag.
            if !invisible_skipped_nodes.is_empty() {
                let mut newly_visible: smallvec::SmallVec<[NodeId; 4]> = smallvec::SmallVec::new();
                {
                    let sets_read = self.animations.sets.read();
                    for &nid in &invisible_skipped_nodes {
                        let key = AnimationSetKey::new_for_non_pseudo(TNode::opaque(&&self.nodes[nid]));
                        if let Some(set) = sets_read.get(&key) {
                            if !self.is_animation_target_effectively_invisible(nid, set) {
                                newly_visible.push(nid);
                            }
                        }
                    }
                }
                if !newly_visible.is_empty() {
                    invisible_skipped_nodes.retain(|id| !newly_visible.contains(id));
                    for nid in newly_visible {
                        self.nodes[nid].set_restyle_hint(
                            RestyleHint::RESTYLE_CSS_ANIMATIONS
                                | RestyleHint::RESTYLE_CSS_TRANSITIONS,
                        );
                    }
                    let catchup_guards = StylesheetGuards {
                        author: &guard.read(),
                        ua_or_user: &guard.read(),
                    };
                    let catchup_ctx = SharedStyleContext {
                        traversal_flags: TraversalFlags::empty(),
                        stylist: &self.stylist,
                        options: GLOBAL_STYLE_DATA.options.clone(),
                        guards: catchup_guards,
                        visited_styles_enabled: false,
                        animations: self.animations.clone(),
                        current_time_for_animations: now,
                        snapshot_map: &self.snapshots,
                        registered_speculative_painters: &RegisteredPaintersImpl,
                    };
                    let catchup_root = self.root_element();
                    let catchup_tok = RecalcStyle::pre_traverse(catchup_root, &catchup_ctx);
                    if catchup_tok.should_traverse() {
                        let mut catchup_trav = RecalcStyle::new(catchup_ctx);
                        style::driver::traverse_dom_with_selector_caches(
                            &catchup_trav,
                            catchup_tok,
                            None,
                            Some(&mut persistent_caches),
                        );
                        stylo_phases_us[4] = stylo_phases_us[4]
                            .saturating_add(catchup_trav.visited_elements.load(Ordering::Relaxed));
                        stylo_phases_us[5] = stylo_phases_us[5]
                            .saturating_add(catchup_trav.damaged_elements.load(Ordering::Relaxed));
                        nodes_needing_style_image_flush.extend(std::mem::take(
                            catchup_trav.nodes_needing_style_image_flush.get_mut().unwrap(),
                        ));
                    }
                }
            }
        }
        self.persistent_selector_caches = persistent_caches;
        self.pending_style_image_nodes
            .extend(nodes_needing_style_image_flush);
        stylo_phases_us[2] = st2.elapsed_us_u32();

        let st3 = crate::util::PerfTimer::now();
        for opaque in self.snapshots.keys() {
            let id = NodeId::from_u64(opaque.id() as u64);
            if let Some(node) = self.nodes.get_mut(id) {
                node.set_has_snapshot(false);
            }
        }
        self.snapshots.clear();

        let mut sets = self.animations.sets.write();
        for set in sets.values_mut() {
            set.clear_canceled_animations();
            for animation in set.animations.iter_mut() {
                animation.is_new = false;
            }
            for transition in set.transitions.iter_mut() {
                transition.is_new = false;
            }
        }
        sets.retain(|key, state| {
            if state.is_empty() {
                return false;
            }
            // display:none cancels animations throughout its flattened subtree.
            // The style traversal skips those descendants, so they cannot cancel
            // their own sets. Check the newly resolved ancestors before deciding
            // whether another animation tick is needed; showing the subtree lets
            // Stylo start its authored animations again.
            let mut current = self.nodes.get(NodeId::from_u64(key.node.id() as u64));
            while let Some(node) = current {
                if node
                    .display_style()
                    .is_some_and(|display| display.is_none())
                {
                    return false;
                }
                current = node.flat_parent().and_then(|id| self.nodes.get(id));
            }
            true
        });
        for (key, set) in sets.iter_mut() {
            let node_id = NodeId::from_u64(key.node.id() as u64);
            if key.pseudo_element.is_none() && invisible_skipped_nodes.contains(&node_id) {
                continue;
            }
            set.mark_settled_at(now);
        }
        self.has_active_animations = sets.values().any(|state| state.needs_animation_ticks());

        // Maybe run garbage collection. Stylo has internal to determine whether to run or not.
        self.stylist.rule_tree().maybe_gc();
        stylo_phases_us[3] = st3.elapsed_us_u32();
        self.last_stylo_phases_us = stylo_phases_us;

        style::thread_state::exit(ThreadState::LAYOUT);
    }

    /// Compute the style of an element which the regular style traversal
    /// skipped because it lives inside a `display: none` subtree.
    ///
    /// The style traversal culls `display: none` subtrees, so such elements
    /// never have styles stored on them, but `getComputedStyle()` must still
    /// return their computed values. This resolves the style on demand
    /// (styling any unstyled ancestors along the way) without storing it on the
    /// node. Returns `None` for non-elements and elements outside the document.
    pub fn resolve_undisplayed_style(&self, node_id: NodeId) -> Option<Arc<ComputedValues>> {
        let node = self.nodes.get(node_id)?;
        if !node.is_element() || !node.flags.is_in_document() {
            return None;
        }

        style::thread_state::enter(ThreadState::LAYOUT);

        let guard = &self.guard;
        let guards = StylesheetGuards {
            author: &guard.read(),
            ua_or_user: &guard.read(),
        };
        let shared = SharedStyleContext {
            traversal_flags: TraversalFlags::empty(),
            stylist: &self.stylist,
            options: GLOBAL_STYLE_DATA.options.clone(),
            guards,
            visited_styles_enabled: false,
            animations: self.animations.clone(),
            current_time_for_animations: 0.0,
            snapshot_map: &self.snapshots,
            registered_speculative_painters: &RegisteredPaintersImpl,
        };
        let mut thread_local = ThreadLocalStyleContext::new();
        let mut context = StyleContext {
            shared: &shared,
            thread_local: &mut thread_local,
        };
        let styles = resolve_style(&mut context, node, RuleInclusion::All, None, None);
        // Queued style tasks must retire while the layout thread flag is set.
        drop(thread_local);

        style::thread_state::exit(ThreadState::LAYOUT);

        Some(styles.primary().clone())
    }

    /// Resolve the backdrop of a modal after its originating element is styled.
    pub fn modal_backdrop_color(&self, id: NodeId) -> Option<AbsoluteColor> {
        let node = self.nodes.get(id)?;
        let styles = node.primary_styles()?;
        style::thread_state::enter(ThreadState::LAYOUT);
        let guard = self.guard.read();
        let guards = StylesheetGuards {
            author: &guard,
            ua_or_user: &guard,
        };
        let backdrop = self.stylist.lazily_compute_pseudo_element_style(
            &guards,
            node,
            &PseudoElement::Backdrop,
            RuleInclusion::All,
            &styles,
            true,
            None,
        );
        style::thread_state::exit(ThreadState::LAYOUT);
        backdrop
            .filter(|styles| !styles.clone_display().is_none())
            .map(|styles| styles.clone_background_color().resolve_to_absolute(&styles.clone_color()))
    }

    /// Resolve the `::placeholder` pseudo-element color and opacity for a text input, if authored.
    pub fn placeholder_color(&self, id: NodeId) -> Option<(AbsoluteColor, f32)> {
        let node = self.nodes.get(id)?;
        let styles = node.primary_styles()?;
        style::thread_state::enter(ThreadState::LAYOUT);
        let guard = self.guard.read();
        let guards = StylesheetGuards {
            author: &guard,
            ua_or_user: &guard,
        };
        let placeholder = self.stylist.lazily_compute_pseudo_element_style(
            &guards,
            node,
            &PseudoElement::Placeholder,
            RuleInclusion::All,
            &styles,
            true,
            None,
        );
        style::thread_state::exit(ThreadState::LAYOUT);
        placeholder.map(|ph| (ph.clone_color(), ph.get_effects().opacity))
    }
}

/// A handle to a node that Servo's style traits are implemented against
///
/// Since BlitzNodes are not persistent (IE we don't keep the pointers around between frames), we choose to just implement
/// the tree structure in the nodes themselves, and temporarily give out pointers during the layout phase.
type BlitzNode<'a> = &'a Node;

impl<'a> TDocument for BlitzNode<'a> {
    type ConcreteNode = BlitzNode<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        self
    }

    fn is_html_document(&self) -> bool {
        true
    }

    fn quirks_mode(&self) -> QuirksMode {
        QuirksMode::NoQuirks
    }

    fn shared_lock(&self) -> &SharedRwLock {
        self.guard()
    }
}

impl NodeInfo for BlitzNode<'_> {
    fn is_element(&self) -> bool {
        Node::is_element(self)
    }

    fn is_text_node(&self) -> bool {
        Node::is_text_node(self)
    }
}

impl<'a> TShadowRoot for BlitzNode<'a> {
    type ConcreteNode = BlitzNode<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        self
    }

    fn host(&self) -> <Self::ConcreteNode as TNode>::ConcreteElement {
        self.with(self.shadow_host_id().expect("expected a shadow root"))
    }

    fn style_data<'b>(&self) -> Option<&'b style::stylist::CascadeData>
    where
        Self: 'b,
    {
        self.shadow_cascade()
    }
}

// components/styleaapper.rs:
impl<'a> TNode for BlitzNode<'a> {
    type ConcreteElement = BlitzNode<'a>;
    type ConcreteDocument = BlitzNode<'a>;
    type ConcreteShadowRoot = BlitzNode<'a>;

    fn parent_node(&self) -> Option<Self> {
        self.parent.map(|id| self.with(id))
    }

    fn first_child(&self) -> Option<Self> {
        self.children.first().map(|id| self.with(*id))
    }

    fn last_child(&self) -> Option<Self> {
        self.children.last().map(|id| self.with(*id))
    }

    fn prev_sibling(&self) -> Option<Self> {
        self.backward(1)
    }

    fn next_sibling(&self) -> Option<Self> {
        self.forward(1)
    }

    fn owner_doc(&self) -> Self::ConcreteDocument {
        // Walk up the (layout-)parent chain to the root Document node.
        let mut node = *self;
        while let Some(parent_id) = node.flat_parent() {
            node = node.with(parent_id);
        }
        node
    }

    fn is_in_document(&self) -> bool {
        true
    }

    // I think this is the same as parent_node only in the cases when the direct parent is not a real element, forcing us
    // to travel upwards
    //
    // For the sake of this demo, we're just going to return the parent node ann
    fn traversal_parent(&self) -> Option<Self::ConcreteElement> {
        self.flat_parent().and_then(|id| self.with(id).as_element())
    }

    fn opaque(&self) -> OpaqueNode {
        OpaqueNode(self.id.as_u64() as usize)
    }

    fn debug_id(self) -> usize {
        self.id.as_u64() as usize
    }

    fn as_element(&self) -> Option<Self::ConcreteElement> {
        match self.data {
            NodeData::Element { .. } => Some(self),
            _ => None,
        }
    }

    fn as_document(&self) -> Option<Self::ConcreteDocument> {
        match self.data {
            NodeData::Document(_) => Some(self),
            _ => None,
        }
    }

    fn as_shadow_root(&self) -> Option<Self::ConcreteShadowRoot> {
        self.shadow_host_id().map(|_| *self)
    }
}

impl selectors::Element for BlitzNode<'_> {
    type Impl = SelectorImpl;

    fn opaque(&self) -> selectors::OpaqueElement {
        // This correctly uses a unique id for the OpaqueElement (unlike using a pointer to the "slot")
        // However, it makes it impossible for us to "rehydrate" the OpaqueElement back into an actual Element
        // which is required to implement the `implicit_scope_for_sheet_in_shadow_root` method below
        //
        // We should see if selectors will accept a PR that allows us to use 128bits for the OpaqueElement. Or
        // find some other solution that will enable "rehydration". This is required to enable and use the
        // Shadow DOM functionality in Stylo.
        let non_null =
            NonNull::new((self.id.as_u64() as usize).wrapping_add(1) as *mut ()).unwrap();
        OpaqueElement::from_non_null_ptr(non_null)
    }

    fn parent_element(&self) -> Option<Self> {
        self.parent_node().and_then(|node| node.as_element())
    }

    fn parent_node_is_shadow_root(&self) -> bool {
        self.parent
            .is_some_and(|id| self.with(id).shadow_host_id().is_some())
    }

    fn containing_shadow_host(&self) -> Option<Self> {
        let shadow = self.with(self.containing_shadow_id()?);
        Some(self.with(shadow.shadow_host_id()?))
    }

    fn is_pseudo_element(&self) -> bool {
        matches!(self.data, NodeData::AnonymousBlock(_))
    }

    // These methods are implemented naively since we only threaded real nodes and not fake nodes
    // we should try and use `find` instead of this foward/backward stuff since its ugly and slow
    fn prev_sibling_element(&self) -> Option<Self> {
        let parent = &self.tree()[self.parent?];
        let idx = parent.children.iter().position(|&id| id == self.id)?;
        parent.children[..idx].iter().rev().find_map(|&id| {
            let node = self.with(id);
            node.is_element().then_some(node)
        })
    }

    fn next_sibling_element(&self) -> Option<Self> {
        let parent = &self.tree()[self.parent?];
        let idx = parent.children.iter().position(|&id| id == self.id)?;
        parent.children[idx + 1..].iter().find_map(|&id| {
            let node = self.with(id);
            node.is_element().then_some(node)
        })
    }

    fn first_element_child(&self) -> Option<Self> {
        let mut children = self.dom_children();
        children.find(|child| child.is_element())
    }

    fn is_html_element_in_html_document(&self) -> bool {
        true // self.has_namespace(ns!(html))
    }

    fn has_local_name(&self, local_name: &LocalName) -> bool {
        self.data.is_element_with_tag_name(local_name)
    }

    fn has_namespace(&self, ns: &Namespace) -> bool {
        self.element_data().expect("Not an element").name.ns == *ns
    }

    fn is_same_type(&self, other: &Self) -> bool {
        self.local_name() == other.local_name() && self.namespace() == other.namespace()
    }

    fn attr_matches(
        &self,
        ns: &NamespaceConstraint<&GenericAtomIdent<NamespaceStaticSet>>,
        local_name: &GenericAtomIdent<LocalNameStaticSet>,
        operation: &AttrSelectorOperation<&AtomString>,
    ) -> bool {
        if local_name.0 == local_name!("style") {
            if let Some(el) = self.element_data() {
                if el.style_attr_dirty {
                    let ns_ok = match ns {
                        NamespaceConstraint::Any => true,
                        NamespaceConstraint::Specific(ns) => ns.0 == ns!(),
                    };
                    if !ns_ok {
                        return false;
                    }
                    return el
                        .serialized_style_attr()
                        .is_some_and(|val| operation.eval_str(&val));
                }
            }
        }
        let Some(attrs) = self.data.attrs() else {
            return false;
        };
        attrs.iter().any(|attr| {
            attr.name.local == local_name.0
                && match ns {
                    NamespaceConstraint::Any => true,
                    NamespaceConstraint::Specific(ns) => attr.name.ns == ns.0,
                }
                && operation.eval_str(&attr.value)
        })
    }

    fn match_non_ts_pseudo_class(
        &self,
        pseudo_class: &<Self::Impl as selectors::SelectorImpl>::NonTSPseudoClass,
        _context: &mut MatchingContext<Self::Impl>,
    ) -> bool {
        match *pseudo_class {
            NonTSPseudoClass::Active => self.element_state().contains(ElementState::ACTIVE),
            NonTSPseudoClass::AnyLink => self
                .element_state()
                .intersects(ElementState::VISITED_OR_UNVISITED),
            NonTSPseudoClass::Checked => self.element_state().contains(ElementState::CHECKED),
            NonTSPseudoClass::Valid => self.constraint_validity() == Some(true),
            NonTSPseudoClass::Invalid => self.constraint_validity() == Some(false),
            NonTSPseudoClass::Defined => {
                self.element_data().is_some_and(|el| el.is_defined_element())
            }
            NonTSPseudoClass::Disabled => self.is_actually_disabled(),
            NonTSPseudoClass::Enabled => self.is_actually_enabled(),
            NonTSPseudoClass::Focus => self.element_state().contains(ElementState::FOCUS),
            NonTSPseudoClass::FocusWithin => self.is_focus_within(),
            NonTSPseudoClass::FocusVisible => {
                self.element_state().contains(ElementState::FOCUSRING)
            }
            NonTSPseudoClass::Fullscreen => false,
            NonTSPseudoClass::Hover => self.element_state().contains(ElementState::HOVER),
            NonTSPseudoClass::Indeterminate => self.is_indeterminate(),
            NonTSPseudoClass::Lang(ref lang) => self.match_element_lang(None, lang),
            NonTSPseudoClass::CustomState(_) => false,
            NonTSPseudoClass::Link => self.element_state().contains(ElementState::UNVISITED),
            NonTSPseudoClass::PlaceholderShown => self.is_placeholder_shown(),
            NonTSPseudoClass::ReadWrite => self.is_read_write(),
            NonTSPseudoClass::ReadOnly => self.is_read_only(),
            NonTSPseudoClass::ServoNonZeroBorder => false,
            NonTSPseudoClass::Target => false,
            NonTSPseudoClass::Visited => false,
            NonTSPseudoClass::Autofill => false,
            NonTSPseudoClass::Default => false,

            NonTSPseudoClass::InRange => self.is_in_range(),
            NonTSPseudoClass::Modal => self.is_modal_dialog(),
            NonTSPseudoClass::Open => self.is_open_state(),
            NonTSPseudoClass::Optional => self.is_optional(),
            NonTSPseudoClass::OutOfRange => self.is_out_of_range(),
            NonTSPseudoClass::PopoverOpen => false,
            NonTSPseudoClass::Required => self.is_required(),
            NonTSPseudoClass::UserInvalid => false,
            NonTSPseudoClass::UserValid => false,
            NonTSPseudoClass::MozMeterOptimum => {
                self.meter_region() == Some(crate::node::MeterRegion::Optimum)
            }
            NonTSPseudoClass::MozMeterSubOptimum => {
                self.meter_region() == Some(crate::node::MeterRegion::Suboptimal)
            }
            NonTSPseudoClass::MozMeterSubSubOptimum => {
                self.meter_region() == Some(crate::node::MeterRegion::EvenLessGood)
            }
        }
    }

    fn match_pseudo_element(
        &self,
        pe: &PseudoElement,
        _context: &mut MatchingContext<Self::Impl>,
    ) -> bool {
        let pseudo = match self.try_stylo_element_data().and_then(|s| s.get()) {
            Some(el) => el
                .styles
                .get_primary()
                .and_then(|s| s.pseudo())
                .or(match &self.data {
                    NodeData::AnonymousBlock(_) => Some(PseudoElement::ServoAnonymousBox),
                    _ => None,
                }),
            None => None,
        };

        pseudo.is_some_and(|psuedo| psuedo == *pe)
    }

    fn apply_selector_flags(&self, flags: ElementSelectorFlags) {
        // Handle flags that apply to the element.
        let self_flags = flags.for_self();
        if !self_flags.is_empty() {
            self.selector_flags()
                .set(self.selector_flags().get() | self_flags);
        }

        // Handle flags that apply to the parent.
        let parent_flags = flags.for_parent();
        if !parent_flags.is_empty() {
            if let Some(parent) = self.parent_node() {
                parent
                    .selector_flags()
                    .set(parent.selector_flags().get() | parent_flags);
            }
        }
    }

    fn is_link(&self) -> bool {
        self.data.is_element_with_tag_name(&local_name!("a"))
    }

    fn is_html_slot_element(&self) -> bool {
        false
    }

    fn has_id(
        &self,
        id: &<Self::Impl as selectors::SelectorImpl>::Identifier,
        case_sensitivity: selectors::attr::CaseSensitivity,
    ) -> bool {
        self.element_data()
            .and_then(|data| data.id.as_ref())
            .map(|id_attr| case_sensitivity.eq_atom(id_attr, id))
            .unwrap_or(false)
    }

    fn has_class(
        &self,
        search_name: &<Self::Impl as selectors::SelectorImpl>::Identifier,
        case_sensitivity: selectors::attr::CaseSensitivity,
    ) -> bool {
        self.element_data().is_some_and(|data| {
            data.classes
                .iter()
                .any(|atom| case_sensitivity.eq_atom(atom, search_name))
        })
    }

    fn imported_part(
        &self,
        _name: &<Self::Impl as selectors::SelectorImpl>::Identifier,
    ) -> Option<<Self::Impl as selectors::SelectorImpl>::Identifier> {
        None
    }

    fn is_part(&self, _name: &<Self::Impl as selectors::SelectorImpl>::Identifier) -> bool {
        false
    }

    fn is_empty(&self) -> bool {
        self.dom_children().next().is_none()
    }

    fn is_root(&self) -> bool {
        self.parent_node()
            .is_some_and(|parent| parent.as_document().is_some())
    }

    fn has_custom_state(
        &self,
        _name: &<Self::Impl as selectors::SelectorImpl>::Identifier,
    ) -> bool {
        false
    }

    fn add_element_unique_hashes(&self, filter: &mut selectors::bloom::BloomFilter) -> bool {
        each_relevant_element_hash(*self, |hash| filter.insert_hash(hash & BLOOM_HASH_MASK));
        true
    }
}

impl<'a> TElement for BlitzNode<'a> {
    type ConcreteNode = BlitzNode<'a>;

    type TraversalChildrenIterator = Traverser<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        self
    }

    fn implicit_scope_for_sheet_in_shadow_root(
        _opaque_host: OpaqueElement,
        _sheet_index: usize,
    ) -> Option<ImplicitScopeRoot> {
        // Implicit @scope is outside the supported shadow stylesheet subset.
        None
    }

    fn traversal_children(&self) -> style::dom::LayoutIterator<Self::TraversalChildrenIterator> {
        LayoutIterator(Traverser {
            // dom: self.tree(),
            parent: self,
            child_index: 0,
        })
    }

    fn is_html_element(&self) -> bool {
        self.is_element()
    }

    // not implemented.....
    fn is_mathml_element(&self) -> bool {
        false
    }

    // need to check the namespace
    fn is_svg_element(&self) -> bool {
        false
    }

    fn style_attribute(&self) -> Option<ArcBorrow<'_, Locked<PropertyDeclarationBlock>>> {
        self.element_data()
            .expect("Not an element")
            .style_attribute
            .as_ref()
            .map(|f| f.borrow_arc())
    }

    fn state(&self) -> ElementState {
        self.computed_element_state()
    }

    fn has_part_attr(&self) -> bool {
        false
    }

    fn exports_any_part(&self) -> bool {
        false
    }

    fn id(&self) -> Option<&style::Atom> {
        self.element_data().and_then(|data| data.id.as_ref())
    }

    fn each_class<F>(&self, mut callback: F)
    where
        F: FnMut(&style::values::AtomIdent),
    {
        if let Some(data) = self.element_data() {
            for atom in &data.classes {
                callback(AtomIdent::cast(atom));
            }
        }
    }

    fn each_attr_name<F>(&self, mut callback: F)
    where
        F: FnMut(&style::LocalName),
    {
        if let Some(attrs) = self.data.attrs() {
            for attr in attrs.iter() {
                callback(&GenericAtomIdent(attr.name.local.clone()));
            }
        }
    }

    fn has_dirty_descendants(&self) -> bool {
        Node::has_dirty_descendants(self)
    }

    fn has_snapshot(&self) -> bool {
        Node::has_snapshot(self)
    }

    fn handled_snapshot(&self) -> bool {
        self.snapshot_handled().load(Ordering::SeqCst)
    }

    unsafe fn set_handled_snapshot(&self) {
        self.snapshot_handled().store(true, Ordering::SeqCst);
    }

    // Stylo calls this on elements it is already traversing (or has already
    // reached via invalidation), so the ancestor chain must not be re-marked:
    // ancestors visited earlier in the preorder traversal have had their bits
    // cleared, and re-flagging them leaves stale `dirty_descendants` bits that
    // break the early-out invariant of `Node::mark_ancestors_dirty` (a set bit
    // implies all ancestors are set).
    unsafe fn set_dirty_descendants(&self) {
        Node::set_dirty_descendants(self);
    }

    unsafe fn unset_dirty_descendants(&self) {
        Node::unset_dirty_descendants(self);
    }

    fn store_children_to_process(&self, _n: isize) {
        unimplemented!()
    }

    fn did_process_child(&self) -> isize {
        unimplemented!()
    }

    unsafe fn ensure_data(&self) -> ElementDataMut<'_> {
        // SAFETY: stylo traversal has exclusive access to nodes
        unsafe { self.stylo_element_data().ensure_init() }
    }

    unsafe fn clear_data(&self) {
        // SAFETY: stylo traversal has exclusive access to nodes
        unsafe { self.stylo_element_data().clear() }
    }

    fn has_data(&self) -> bool {
        self.try_stylo_element_data().is_some_and(|s| s.has_data())
    }

    fn borrow_data(&self) -> Option<ElementDataRef<'_>> {
        self.try_stylo_element_data().and_then(|s| s.get())
    }

    fn mutate_data(&self) -> Option<ElementDataMut<'_>> {
        unsafe { self.stylo_element_data().unsafe_stylo_only_mut() }
    }

    fn skip_item_display_fixup(&self) -> bool {
        false
    }

    fn may_have_animations(&self) -> bool {
        true
    }

    fn has_animations(&self, context: &SharedStyleContext) -> bool {
        self.has_css_animations(context, None) || self.has_css_transitions(context, None)
    }

    fn has_css_animations(
        &self,
        context: &SharedStyleContext,
        pseudo_element: Option<PseudoElement>,
    ) -> bool {
        let key = AnimationSetKey::new(TNode::opaque(&TElement::as_node(self)), pseudo_element);
        context.animations.has_active_animations(&key)
    }

    fn has_css_transitions(
        &self,
        context: &SharedStyleContext,
        pseudo_element: Option<PseudoElement>,
    ) -> bool {
        let key = AnimationSetKey::new(TNode::opaque(&TElement::as_node(self)), pseudo_element);
        context.animations.has_active_transitions(&key)
    }

    fn animation_rule(
        &self,
        context: &SharedStyleContext,
    ) -> Option<Arc<Locked<PropertyDeclarationBlock>>> {
        let opaque = TNode::opaque(&TElement::as_node(self));
        context.animations.get_animation_declarations(
            &AnimationSetKey::new_for_non_pseudo(opaque),
            context.current_time_for_animations,
            self.guard(),
        )
    }

    fn transition_rule(
        &self,
        context: &SharedStyleContext,
    ) -> Option<Arc<Locked<PropertyDeclarationBlock>>> {
        let opaque = TNode::opaque(&TElement::as_node(self));
        context.animations.get_transition_declarations(
            &AnimationSetKey::new_for_non_pseudo(opaque),
            context.current_time_for_animations,
            self.guard(),
        )
    }

    fn shadow_root(&self) -> Option<<Self::ConcreteNode as TNode>::ConcreteShadowRoot> {
        self.shadow_root_id().map(|id| self.with(id))
    }

    fn inheritance_parent(&self) -> Option<Self> {
        // CSS inheritance follows the flattened tree, while selector combinators
        // continue to observe DOM parent_element and stop at the shadow boundary.
        self.flat_parent().and_then(|id| self.with(id).as_element())
    }

    fn containing_shadow(&self) -> Option<<Self::ConcreteNode as TNode>::ConcreteShadowRoot> {
        self.containing_shadow_id().map(|id| self.with(id))
    }

    fn get_attr(&self, attr: &style::LocalName, ns: &style::Namespace) -> Option<String> {
        // TODO: case-insensitive matching for HTML-ns attrs
        self.attrs()?
            .iter()
            .find(|a| a.name.local == attr.0 && a.name.ns == ns.0)
            .map(|a| a.value.clone())
    }

    fn lang_attr(&self) -> Option<style::selector_parser::AttrValue> {
        self.own_lang_attr()
            .map(style::selector_parser::AttrValue::from)
    }

    fn match_element_lang(
        &self,
        override_lang: Option<Option<style::selector_parser::AttrValue>>,
        value: &style::selector_parser::Lang,
    ) -> bool {
        let override_str = override_lang
            .as_ref()
            .and_then(|opt| opt.as_ref().map(|v| v.as_ref()));
        let elem_lang = match override_lang {
            Some(_) => override_str.filter(|s| !s.is_empty()),
            None => self.resolved_lang(),
        };
        let Some(elem_lang) = elem_lang else {
            return false;
        };
        crate::node::form_state::matches_lang_tag(elem_lang, value.as_ref())
    }

    fn is_html_document_body_element(&self) -> bool {
        // Check node is a <body> element
        let is_body_element = self.data.is_element_with_tag_name(&local_name!("body"));

        // If it isn't then return early
        if !is_body_element {
            return false;
        }

        // If it is then check if it is a child of the root (<html>) element
        let root_node = TNode::owner_doc(self);
        let root_element = TDocument::as_node(&root_node)
            .first_element_child()
            .unwrap();
        root_element.children.contains(&self.id)
    }

    fn synthesize_presentational_hints_for_legacy_attributes<V>(
        &self,
        _visited_handling: VisitedHandlingMode,
        hints: &mut V,
    ) where
        V: Push<style::applicable_declarations::ApplicableDeclarationBlock>,
    {
        let Some(elem) = self.data.downcast_element() else {
            return;
        };

        let tag = &elem.name.local;

        let mut push_style = |decl: PropertyDeclaration| {
            hints.push(ApplicableDeclarationBlock::from_declarations(
                Arc::new(
                    self.guard()
                        .wrap(PropertyDeclarationBlock::with_one(decl, Importance::Normal)),
                ),
                CascadeLevel::new(CascadeOrigin::PresHints),
                LayerOrder::root(),
            ));
        };

        fn parse_color_attr(value: &str) -> Option<(u8, u8, u8, f32)> {
            if !value.starts_with('#') {
                return None;
            }

            let value = &value[1..];
            if value.len() == 3 {
                let r = u8::from_str_radix(&value[0..1], 16).ok()?;
                let g = u8::from_str_radix(&value[1..2], 16).ok()?;
                let b = u8::from_str_radix(&value[2..3], 16).ok()?;
                return Some((r, g, b, 1.0));
            }

            if value.len() == 6 {
                let r = u8::from_str_radix(&value[0..2], 16).ok()?;
                let g = u8::from_str_radix(&value[2..4], 16).ok()?;
                let b = u8::from_str_radix(&value[4..6], 16).ok()?;
                return Some((r, g, b, 1.0));
            }

            None
        }

        /// The HTML "rules for parsing dimension values" -- Stylo's
        /// implementation of them -- packaged as a specified
        /// `<length-percentage>`. `ignoring_zero` selects the spec's separate
        /// "maps to the dimension property (ignoring zero)" mapping, where a
        /// zero value is dropped rather than honoured.
        ///
        /// https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#rules-for-parsing-dimension-values
        fn parse_size_attr(
            value: &str,
            ignoring_zero: bool,
        ) -> Option<style::values::specified::LengthPercentage> {
            use style::servo::attr::{
                LengthOrPercentageOrAuto, parse_length, parse_nonzero_length,
            };
            use style::values::specified::{LengthPercentage, NoCalcLength};
            let parsed = if ignoring_zero {
                parse_nonzero_length(value)
            } else {
                parse_length(value)
            };
            match parsed {
                LengthOrPercentageOrAuto::Length(length) => Some(LengthPercentage::Length(
                    NoCalcLength::from_px(length.to_f32_px()),
                )),
                LengthOrPercentageOrAuto::Percentage(fraction) => Some(
                    LengthPercentage::Percentage(NoCalcPercentage::new(fraction)),
                ),
                LengthOrPercentageOrAuto::Auto => None,
            }
        }

        /// Parse the value of an SVG `width`/`height` presentation attribute.
        /// Unlike the legacy HTML dimension attributes, these accept any CSS
        /// <length-percentage> (e.g. `1em`), and a unitless number means user
        /// units, which map to CSS px.
        fn parse_svg_size_attr(value: &str) -> Option<style::values::specified::LengthPercentage> {
            use style::values::specified::{LengthPercentage, NoCalcLength};
            use style_traits::ParsingMode;

            let value = value.trim();
            if let Some(number) = value.strip_suffix('%') {
                let val: f32 = number.trim().parse().ok()?;
                return (val >= 0.0)
                    .then(|| LengthPercentage::Percentage(NoCalcPercentage::new(val / 100.0)));
            }

            // Split into number and unit: the unit is the trailing run of
            // ASCII alphabetic characters (this never eats into a scientific
            // exponent such as `1e3`, which ends in a digit).
            let number_len = value
                .trim_end_matches(|c: char| c.is_ascii_alphabetic())
                .len();
            let (number, unit) = value.split_at(number_len);
            let val: f32 = number.trim().parse().ok().filter(|v| *v >= 0.0)?;
            let length = if unit.is_empty() {
                NoCalcLength::from_px(val)
            } else {
                NoCalcLength::parse_dimension_with_flags(ParsingMode::DEFAULT, false, val, unit)
                    .ok()?
            };
            Some(LengthPercentage::Length(length))
        }

        // `<input type=image>` is the only input type that is replaced
        // content, and it is the only one that takes the embedded-content
        // presentational attributes. The type attribute is matched ASCII
        // case-insensitively, as attribute keywords always are.
        let is_image_input = elem.normalized_input_type() == Some("image");

        // https://html.spec.whatwg.org/multipage/#the-lang-and-xml:lang-attributes
        let accepts_lang = elem.name.ns == ns!(html) || elem.name.ns == ns!(svg);
        let mut lang = None;

        for attr in elem.attrs() {
            let name = &attr.name.local;
            let value = attr.value.as_str();

            if *name == local_name!("lang") {
                if attr.name.ns == ns!(xml) {
                    lang = Some(value);
                } else if attr.name.ns == ns!() && accepts_lang {
                    lang = lang.or(Some(value));
                }
            }

            if *name == local_name!("align") {
                use style::values::specified::TextAlign;
                let keyword = match value {
                    "left" => Some(StyloTextAlign::MozLeft),
                    "right" => Some(StyloTextAlign::MozRight),
                    "center" => Some(StyloTextAlign::MozCenter),
                    _ => None,
                };

                if let Some(keyword) = keyword {
                    push_style(PropertyDeclaration::TextAlign(TextAlign::Keyword(keyword)));
                }
            }

            // The width/height attributes on these elements map to the
            // corresponding dimension properties (percentages allowed):
            // https://html.spec.whatwg.org/multipage/rendering.html#dimRendering
            // https://html.spec.whatwg.org/multipage/rendering.html#attributes-for-embedded-content-and-images
            let is_width = *name == local_name!("width");
            let is_height = *name == local_name!("height");
            // The elements whose width/height attributes map to the dimension
            // properties. `input` only joins them as type=image, which is the
            // one replaced input type.
            let is_embedded = *tag == local_name!("iframe")
                || *tag == local_name!("embed")
                || *tag == local_name!("video")
                || *tag == local_name!("object")
                || *tag == local_name!("img")
                || *tag == local_name!("marquee")
                || is_image_input;
            let maps_to_dimension = if is_width {
                is_embedded
                    || *tag == local_name!("table")
                    || *tag == local_name!("col")
                    || *tag == local_name!("colgroup")
                    || *tag == local_name!("tr")
                    || *tag == local_name!("td")
                    || *tag == local_name!("th")
                    || *tag == local_name!("hr")
            } else if is_height {
                is_embedded
                    || *tag == local_name!("table")
                    || *tag == local_name!("thead")
                    || *tag == local_name!("tbody")
                    || *tag == local_name!("tfoot")
                    || *tag == local_name!("tr")
                    || *tag == local_name!("td")
                    || *tag == local_name!("th")
            } else {
                false
            };
            if maps_to_dimension {
                // Three of these use the "(ignoring zero)" variant of the
                // mapping, where a zero is dropped instead of honoured:
                // `table width`, and `td`/`th` in both axes.
                let is_cell = *tag == local_name!("td") || *tag == local_name!("th");
                let ignoring_zero = is_cell || (is_width && *tag == local_name!("table"));
                if let Some(size) = parse_size_attr(value, ignoring_zero) {
                    use style::values::generics::{NonNegative, length::Size};
                    let size = Size::LengthPercentage(NonNegative(size));
                    push_style(if is_width {
                        PropertyDeclaration::Width(size)
                    } else {
                        PropertyDeclaration::Height(size)
                    });
                }
            }

            // hspace/vspace map to the horizontal and vertical margins as
            // dimension properties. This is a *smaller* set than the one that
            // takes width/height: `iframe` and `video` take width and height
            // but not hspace/vspace, and html/rendering/unmapped-attributes
            // checks exactly that -- browsers have got it wrong before.
            let takes_spacing = *tag == local_name!("embed")
                || *tag == local_name!("img")
                || *tag == local_name!("object")
                || *tag == local_name!("marquee")
                || is_image_input;
            if takes_spacing {
                let is_hspace = *name == local_name!("hspace");
                let is_vspace = *name == local_name!("vspace");
                if is_hspace || is_vspace {
                    if let Some(size) = parse_size_attr(value, false) {
                        use style::values::generics::length::GenericMargin;
                        let margin = GenericMargin::LengthPercentage(size);
                        if is_hspace {
                            push_style(PropertyDeclaration::MarginLeft(margin.clone()));
                            push_style(PropertyDeclaration::MarginRight(margin));
                        } else {
                            push_style(PropertyDeclaration::MarginTop(margin.clone()));
                            push_style(PropertyDeclaration::MarginBottom(margin));
                        }
                    }
                }
            }

            // https://svgwg.org/svg2-draft/geometry.html#Sizing
            // The `width` and `height` attributes on an `<svg>` element are
            // presentation attributes that map to the CSS `width`/`height`
            // properties, so e.g. `width="1em"` must resolve against the
            // element's font-size like any other CSS length.
            if *tag == local_name!("svg")
                && (*name == local_name!("width") || *name == local_name!("height"))
            {
                if let Some(size) = parse_svg_size_attr(value) {
                    use style::values::generics::{NonNegative, length::Size};
                    let size = Size::LengthPercentage(NonNegative(size));
                    push_style(if *name == local_name!("width") {
                        PropertyDeclaration::Width(size)
                    } else {
                        PropertyDeclaration::Height(size)
                    });
                }
            }

            // The `border` attribute maps to the four border widths as a
            // pixel length, plus the four border styles as `solid` -- width
            // alone would compute back to zero against the default
            // border-style of `none`. It is only these three elements:
            // `embed`, `iframe`, `marquee` and non-image `input` all have a
            // `border` attribute that must stay unmapped.
            if *name == local_name!("border")
                && (*tag == local_name!("img") || *tag == local_name!("object") || is_image_input)
            {
                if let Ok(px) = style::servo::attr::parse_unsigned_integer(value.chars()) {
                    use style::values::specified::{BorderSideWidth, BorderStyle};
                    let width = BorderSideWidth::from_px(px as f32);
                    push_style(PropertyDeclaration::BorderTopWidth(width.clone()));
                    push_style(PropertyDeclaration::BorderRightWidth(width.clone()));
                    push_style(PropertyDeclaration::BorderBottomWidth(width.clone()));
                    push_style(PropertyDeclaration::BorderLeftWidth(width));
                    push_style(PropertyDeclaration::BorderTopStyle(BorderStyle::Solid));
                    push_style(PropertyDeclaration::BorderRightStyle(BorderStyle::Solid));
                    push_style(PropertyDeclaration::BorderBottomStyle(BorderStyle::Solid));
                    push_style(PropertyDeclaration::BorderLeftStyle(BorderStyle::Solid));
                }
            }

            // `body` carries four legacy margin attributes, as pixel lengths:
            // marginwidth and marginheight set both sides of an axis, and
            // leftmargin and topmargin set one side each.
            //
            // There is deliberately no `rightmargin` or `bottommargin`. They
            // look like the obvious counterparts to the two that exist, but
            // the spec does not define them and browsers ignore them in both
            // standards and quirks mode -- body-margin-3a/3b assert exactly
            // that.
            if *tag == local_name!("body") {
                // Matched as strings: these are not in the static atom set,
                // so `local_name!` will not compile for them.
                let sides: &[u8] = match &**name {
                    "marginwidth" => b"lr",
                    "marginheight" => b"tb",
                    "leftmargin" => b"l",
                    "topmargin" => b"t",
                    _ => b"",
                };
                if !sides.is_empty() {
                    if let Ok(px) = style::servo::attr::parse_unsigned_integer(value.chars()) {
                        use style::values::generics::length::GenericMargin;
                        use style::values::specified::{LengthPercentage, NoCalcLength};
                        let margin = GenericMargin::LengthPercentage(LengthPercentage::Length(
                            NoCalcLength::from_px(px as f32),
                        ));
                        for side in sides {
                            push_style(match side {
                                b'l' => PropertyDeclaration::MarginLeft(margin.clone()),
                                b'r' => PropertyDeclaration::MarginRight(margin.clone()),
                                b't' => PropertyDeclaration::MarginTop(margin.clone()),
                                b'b' => PropertyDeclaration::MarginBottom(margin.clone()),
                                _ => unreachable!("side table above only yields lrtb"),
                            });
                        }
                    }
                }
            }

            if *name == local_name!("bgcolor") {
                use style::values::specified::Color;
                if let Some((r, g, b, a)) = parse_color_attr(value) {
                    push_style(PropertyDeclaration::BackgroundColor(
                        Color::from_absolute_color(AbsoluteColor::srgb_legacy(r, g, b, a)),
                    ));
                }
            }

            if *name == local_name!("hidden") {
                use style::values::specified::Display;
                push_style(PropertyDeclaration::Display(Display::None));
            }
        }

        if let Some(lang) = lang {
            push_style(PropertyDeclaration::XLang(XLang(Atom::from(lang))));
        }

        // WHATWG HTML §15.5.10: `<select>` with `multiple` or display size > 1
        // renders as an inline list box whose `<optgroup>` and `<option>`
        // children are block-level items rather than hidden popup entries.
        // Emitting these at `PresHints` origin overrides the UA `display: none`
        // rule for collapsed selects while allowing Author CSS to override them.
        if *tag == local_name!("select") && elem.select_is_listbox() {
            use style::computed_values::overflow_x::T as Overflow;
            push_style(PropertyDeclaration::OverflowX(Overflow::Hidden));
            push_style(PropertyDeclaration::OverflowY(Overflow::Scroll));
        } else if *tag == local_name!("optgroup") {
            let in_listbox = self.parent.is_some_and(|pid| {
                self.with(pid)
                    .element_data()
                    .is_some_and(|e| e.select_is_listbox())
            });
            if in_listbox {
                use style::values::specified::Display;
                push_style(PropertyDeclaration::Display(Display::Block));
            }
        } else if *tag == local_name!("option") {
            let in_listbox = self.parent.is_some_and(|pid| {
                let parent = self.with(pid);
                if let Some(pel) = parent.element_data() {
                    if pel.select_is_listbox() {
                        return true;
                    }
                    if pel.name.local == local_name!("optgroup") {
                        return parent.parent.is_some_and(|gpid| {
                            self.with(gpid)
                                .element_data()
                                .is_some_and(|e| e.select_is_listbox())
                        });
                    }
                }
                false
            });
            if in_listbox {
                use style::values::specified::Display;
                push_style(PropertyDeclaration::Display(Display::Block));
            }
        }
    }

    fn local_name(&self) -> &LocalName {
        &self.element_data().expect("Not an element").name.local
    }

    fn namespace(&self) -> &Namespace {
        &self.element_data().expect("Not an element").name.ns
    }

    fn query_container_size(
        &self,
        _display: &style::values::specified::Display,
    ) -> euclid::default::Size2D<Option<app_units::Au>> {
        // FIXME: Implement container queries. For now this effectively disables them without panicking.
        Default::default()
    }

    fn each_custom_state<F>(&self, _callback: F)
    where
        F: FnMut(&AtomIdent),
    {
        // Blitz does not attach ElementInternals custom states to elements.
    }

    fn has_selector_flags(&self, flags: ElementSelectorFlags) -> bool {
        self.selector_flags().get().contains(flags)
    }

    fn relative_selector_search_direction(&self) -> ElementSelectorFlags {
        let flags = self.selector_flags().get();
        if flags.contains(ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR_SIBLING)
        {
            ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR_SIBLING
        } else if flags.contains(ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR)
        {
            ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR
        } else if flags.contains(ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_SIBLING) {
            ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_SIBLING
        } else {
            ElementSelectorFlags::empty()
        }
    }

    fn compute_layout_damage(old: &ComputedValues, new: &ComputedValues) -> RestyleDamage {
        compute_layout_damage(old, new)
        // ALL_DAMAGE
    }

    // fn update_animations(
    //     &self,
    //     before_change_style: Option<Arc<ComputedValues>>,
    //     tasks: style::context::UpdateAnimationsTasks,
    // ) {
    //     todo!()
    // }

    // fn process_post_animation(&self, tasks: style::context::PostAnimationTasks) {
    //     todo!()
    // }

    // fn needs_transitions_update(
    //     &self,
    //     before_change_style: &ComputedValues,
    //     after_change_style: &ComputedValues,
    // ) -> bool {
    //     todo!()
    // }
}

pub struct Traverser<'a> {
    // dom: &'a Slab<Node>,
    parent: BlitzNode<'a>,
    child_index: usize,
}

impl<'a> Iterator for Traverser<'a> {
    type Item = BlitzNode<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        let node_id = self.parent.flat_children().get(self.child_index)?;
        let node = self.parent.with(*node_id);

        self.child_index += 1;

        Some(node)
    }
}

impl std::hash::Hash for BlitzNode<'_> {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        state.write_u64(self.id.as_u64())
    }
}

/// Handle custom painters like images for layouting
///
/// todo: actually implement this
pub struct RegisteredPaintersImpl;
impl RegisteredSpeculativePainters for RegisteredPaintersImpl {
    fn get(&self, _name: &Atom) -> Option<&dyn RegisteredSpeculativePainter> {
        None
    }
}

use style::traversal::recalc_style_at;

pub struct RecalcStyle<'a> {
    context: SharedStyleContext<'a>,
    /// Nodes whose `background-image`/`mask-image` layers need flushing to
    /// dedicated storage on the node (see `flush_image_layers_from_style`)
    /// because their style changed during this traversal.
    nodes_needing_style_image_flush: Mutex<Vec<NodeId>>,
    visited_elements: std::sync::atomic::AtomicU32,
    damaged_elements: std::sync::atomic::AtomicU32,
}

impl<'a> RecalcStyle<'a> {
    pub fn new(context: SharedStyleContext<'a>) -> Self {
        RecalcStyle {
            context,
            nodes_needing_style_image_flush: Mutex::new(Vec::new()),
            visited_elements: std::sync::atomic::AtomicU32::new(0),
            damaged_elements: std::sync::atomic::AtomicU32::new(0),
        }
    }
}

#[allow(unsafe_code)]
impl<'dom> DomTraversal<BlitzNode<'dom>> for RecalcStyle<'_> {
    fn process_preorder<F: FnMut(BlitzNode<'dom>)>(
        &self,
        context: &mut StyleContext<BlitzNode<'dom>>,
        node: BlitzNode<'dom>,
        note_child: F,
    ) {
        if let Some(el) = node.as_element() {
            self.visited_elements.fetch_add(1, Ordering::Relaxed);
            // let mut data = el.mutate_data().unwrap();
            let mut data = unsafe { el.ensure_data() };
            recalc_style_at(self, context, el, &mut data, note_child);

            sync_pseudo_element_styles(el, &data, &self.nodes_needing_style_image_flush);

            if !data.damage.is_empty() {
                self.damaged_elements.fetch_add(1, Ordering::Relaxed);
                // Mark the ancestor chain so that the damage propagation pass
                // visits this element.
                el.mark_damaged();

                if data
                    .styles
                    .get_primary()
                    .is_some_and(|style| needs_style_image_flush(el, style))
                {
                    self.nodes_needing_style_image_flush
                        .lock()
                        .unwrap()
                        .push(el.id);
                }
            }

            // Gets set later on
            el.unset_dirty_descendants();
        }
    }

    #[inline]
    fn needs_postorder_traversal() -> bool {
        false
    }

    fn process_postorder(
        &self,
        _style_context: &mut StyleContext<BlitzNode<'dom>>,
        _node: BlitzNode<'dom>,
    ) {
        panic!("this should never be called")
    }

    #[inline]
    fn shared_context(&self) -> &SharedStyleContext<'_> {
        &self.context
    }
}

/// Flush updated pseudo-element (`::before`/`::after`) styles from the owning
/// element's freshly-computed stylo data to the pseudo-element's anonymous node.
///
/// Pseudo-element styles are normally flushed to the pseudo-element's node
/// during box construction (see `flush_pseudo_elements`), but in incremental
/// mode box construction only runs for nodes with construction damage.
/// Pseudo-element style changes which don't require reconstruction (e.g.
/// animations/transitions of repaint- or relayout-only properties) must still
/// be flushed to the pseudo-element's node - along with the damage they imply -
/// so that layout and paint see the new style.
///
/// This runs during the style traversal, immediately after the owning element
/// has been restyled, because that is where the old and new pseudo styles can
/// be diffed precisely (the pseudo node's stored primary style is the "old"
/// style; the owner's just-computed pseudo styles are the "new" ones).
///
/// SAFETY: the style traversal has exclusive access to the tree, and each
/// pseudo-element node is only ever accessed from its owning element's
/// `process_preorder` (pseudo nodes are not part of the DOM child list and are
/// not themselves visited by the traversal), so mutating the pseudo node's
/// stylo data here cannot race with any other traversal thread.
#[allow(unsafe_code)]
fn sync_pseudo_element_styles(
    el: &Node,
    data: &style::data::ElementData,
    nodes_needing_style_image_flush: &Mutex<Vec<NodeId>>,
) {
    let before_node_id = el.before();
    let after_node_id = el.after();
    if before_node_id.is_none() && after_node_id.is_none() {
        return;
    }

    // Note: yes these are kinda backwards (see `flush_pseudo_elements`)
    let pseudos = data.styles.pseudos.as_array();
    let before_style = pseudos[1].clone();
    let after_style = pseudos[0].clone();

    // Creation and removal of pseudo-elements is handled during box construction
    // (Stylo generates construction damage for those cases), so only the case
    // where the pseudo-element both was and remains present is handled here.
    for (pe_node_id, pe_style) in [(before_node_id, before_style), (after_node_id, after_style)] {
        let (Some(pe_node_id), Some(pe_style)) = (pe_node_id, pe_style) else {
            continue;
        };
        let pe_node = el.with(pe_node_id);
        let Some(stylo_data) = pe_node.try_stylo_element_data() else {
            continue;
        };
        let mut pe_data = match unsafe { stylo_data.unsafe_stylo_only_mut() } {
            Some(data) => data,
            None => continue,
        };
        let Some(old_style) = pe_data.styles.primary.clone() else {
            continue;
        };
        if std::ptr::eq(&*old_style, &*pe_style) {
            continue;
        }

        let diff = RestyleDamage::compute_style_difference::<&Node>(&old_style, &pe_style);
        if !diff.damage.is_empty() {
            pe_data.damage.insert(diff.damage);
            pe_node.mark_damaged();

            if needs_style_image_flush(pe_node, &pe_style) {
                nodes_needing_style_image_flush
                    .lock()
                    .unwrap()
                    .push(pe_node_id);
            }
        }
        pe_data.styles.primary = Some(pe_style);
        pe_data.set_restyled();
    }
}

/// Whether a node's `background-image`/`mask-image` layers need flushing to
/// dedicated storage on the node: the URLs referenced by the new style differ
/// from the image data currently stored on the node.
fn needs_style_image_flush(node: &Node, style: &ComputedValues) -> bool {
    use crate::node::ImageResourceData;
    use style::url::ComputedUrl;
    use style::values::computed::image::Image;

    fn out_of_sync(style_images: &[Image], stored: &[Option<ImageResourceData>]) -> bool {
        if style_images.len() != stored.len() {
            // Differing lengths only matter if either side references an image
            // (a style list of `none` layers and empty storage are in sync).
            return style_images
                .iter()
                .any(|image| matches!(image, Image::Url(_)))
                || stored.iter().any(Option::is_some);
        }
        std::iter::zip(style_images, stored).any(|(style_image, stored)| {
            match (style_image, stored) {
                (Image::Url(ComputedUrl::Valid(url)), Some(data)) => **url != *data.url,
                (Image::Url(ComputedUrl::Valid(_)), None) => true,
                (_, Some(_)) => true,
                (_, None) => false,
            }
        })
    }

    node.data.downcast_element().is_some_and(|el| {
        let content_out_of_sync = match (
            crate::layout::damage::content_replacement_image_url(style),
            el.content_image.as_ref(),
        ) {
            (Some(url), Some(data)) => **url != *data.url,
            (Some(_), None) | (None, Some(_)) => true,
            (None, None) => false,
        };
        content_out_of_sync
            || out_of_sync(
                &style.get_background().background_image.0,
                &el.background_images,
            )
            || out_of_sync(&style.get_svg().mask_image.0, &el.mask_images)
    })
}

#[test]
fn assert_size_of_equals() {
    // use std::mem;

    // fn assert_layout<E>() {
    //     assert_eq!(
    //         mem::size_of::<SharingCache<E>>(),
    //         mem::size_of::<TypelessSharingCache>()
    //     );
    //     assert_eq!(
    //         mem::align_of::<SharingCache<E>>(),
    //         mem::align_of::<TypelessSharingCache>()
    //     );
    // }

    // let size = mem::size_of::<StyleSharingCandidate<BlitzNode>>();
    // dbg!(size);
}

#[test]
fn parse_inline() {
    // let attrs = style::attr::AttrValue::from_serialized_tokenlist(
    //     r#"visibility: hidden; left: 1306.5px; top: 50px; display: none;"#.to_string(),
    // );

    // let val = CSSInlineStyleDeclaration();
}

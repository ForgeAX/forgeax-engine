//! Golden Reference Differential Oracle full-tree invalidation entry point for `BaseDocument`.

use crate::layout::damage::ALL_DAMAGE;
use crate::BaseDocument;
use style::invalidation::element::restyle_hints::RestyleHint;

impl BaseDocument {
    /// Forces a non-incremental full-tree Stylo cascade, flushes any deferred lazy `style`
    /// attribute serializations, clears persistent selector & `:has()` caches, clears per-node
    /// Taffy layout caches, and marks every element damaged so Taffy layout, transforms, and
    /// `paint_bounds` recompute from scratch (Golden Reference path).
    pub fn invalidate_all_for_oracle(&mut self) {
        self.incremental_layout = false;
        self.live_has_tokens_need_rebuild = true;
        self.persistent_selector_caches = Default::default();
        self.selector_caches_nth_dirty = true;
        self.selector_caches_rel_match_dirty = true;
        self.selector_caches_rel_filter_dirty = true;
        let guard_clone = self.guard.clone();
        for (_, node) in self.nodes.iter_mut() {
            node.invalidate_layout_cache();
            if let Some(el) = node.element_data_mut() {
                if el.style_attr_dirty {
                    el.ensure_style_attr_serialized(&guard_clone);
                }
                node.insert_damage(ALL_DAMAGE);
            }
        }
        let root_el_id = self.root_element().id;
        self.nodes[root_el_id].set_restyle_hint(RestyleHint::restyle_subtree());
        self.mark_all_damaged();
    }
}

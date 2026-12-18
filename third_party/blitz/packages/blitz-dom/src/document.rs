use crate::NodeTree;
use crate::events::{DragMode, handle_dom_event};
use crate::layout::construct::ConstructionTask;
use crate::layout::damage::ALL_DAMAGE;
use crate::mutator::ViewportMut;
use crate::net::{
    Resource, ResourceHandler, ResourceLoadResponse, StylesheetHandler, StylesheetLoader,
};
use crate::node::{ImageData, NodeFlags, RasterImageData, SpecialElementData, Status, TextBrush};
use crate::scrolling::ScrollAnimationState;
use crate::selection::TextSelection;
use crate::stylo_device::{DeviceChanges, make_device};
use crate::stylo_to_cursor_icon::stylo_to_cursor_icon;
use crate::traversal::TreeTraverser;
use crate::url::DocumentUrl;
use crate::util::ImageType;
use crate::{
    DEFAULT_CSS, DocumentConfig, DocumentMutator, DummyHtmlParserProvider, ElementData,
    EventDriver, HtmlParserProvider, Node, NodeData, NoopEventHandler, StyleThreading,
    TextNodeData,
};
use blitz_traits::devtools::DevtoolSettings;
use blitz_traits::events::{DomEvent, HitResult, UiEvent};
use blitz_traits::navigation::{DummyNavigationProvider, NavigationProvider};
use blitz_traits::net::{AbortSignal, DummyNetProvider, NetProvider, Request};
use blitz_traits::node_id::NodeId;
use blitz_traits::shell::{DummyShellProvider, ShellProvider, Viewport};
use cursor_icon::CursorIcon;
use linebender_resource_handle::Blob;
use markup5ever::{LocalName, local_name};
use parley::{FontContext, PlainEditorDriver};
use selectors::{Element, matching::QuirksMode};
use smallvec::SmallVec;
use std::any::Any;
use std::cell::RefCell;
use std::collections::{BTreeMap, Bound, HashMap, HashSet};
use std::ops::{Deref, DerefMut};
use std::rc::Rc;
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLockReadGuard, RwLockWriteGuard};
use std::task::{Context as TaskContext, Waker};
use style::Atom;
use style::animation::DocumentAnimationSet;
use style::attr::{AttrIdentifier, AttrValue};
use style::computed_value_flags::ComputedValueFlags;
use style::data::{ElementData as StyloElementData, ElementStyles};
use style::invalidation::element::restyle_hints::RestyleHint;
use style::media_queries::MediaType;
use style::properties::ComputedValues;
use style::properties::style_structs::Font;
use style::selector_parser::ServoElementSnapshot;
use style::servo_arc::Arc as ServoArc;
use style::values::GenericAtomIdent;
use style::values::computed::UserSelect;
use style::values::computed::ui::CursorKind;
use style::{
    device::Device,
    dom::{TDocument, TNode},
    media_queries::MediaList,
    selector_parser::SnapshotMap,
    shared_lock::{SharedRwLock, StylesheetGuards},
    stylesheets::{AllowImportRules, DocumentStyleSheet, Origin, Stylesheet},
    stylist::Stylist,
};
use style_dom::ElementState;
use thin_vec::ThinVec;
use url::Url;
use web_time::Instant;

#[cfg(feature = "parallel-construct")]
use thread_local::ThreadLocal;

pub enum DocGuard<'a> {
    Ref(&'a BaseDocument),
    RefCell(std::cell::Ref<'a, BaseDocument>),
    RwLock(RwLockReadGuard<'a, BaseDocument>),
    Mutex(MutexGuard<'a, BaseDocument>),
}

impl Deref for DocGuard<'_> {
    type Target = BaseDocument;
    #[inline(always)]
    fn deref(&self) -> &Self::Target {
        match self {
            Self::Ref(base_document) => base_document,
            Self::RefCell(refcell_guard) => refcell_guard,
            Self::RwLock(rw_lock_read_guard) => rw_lock_read_guard,
            Self::Mutex(mutex_guard) => mutex_guard,
        }
    }
}

pub enum DocGuardMut<'a> {
    Ref(&'a mut BaseDocument),
    RefCell(std::cell::RefMut<'a, BaseDocument>),
    RwLock(RwLockWriteGuard<'a, BaseDocument>),
    Mutex(MutexGuard<'a, BaseDocument>),
}

impl Deref for DocGuardMut<'_> {
    type Target = BaseDocument;
    #[inline(always)]
    fn deref(&self) -> &Self::Target {
        match self {
            Self::Ref(base_document) => base_document,
            Self::RefCell(refcell_guard) => refcell_guard,
            Self::RwLock(rw_lock_read_guard) => rw_lock_read_guard,
            Self::Mutex(mutex_guard) => mutex_guard,
        }
    }
}

impl DerefMut for DocGuardMut<'_> {
    #[inline(always)]
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Self::Ref(base_document) => base_document,
            Self::RefCell(refcell_guard) => &mut *refcell_guard,
            Self::RwLock(rw_lock_read_guard) => &mut *rw_lock_read_guard,
            Self::Mutex(mutex_guard) => &mut *mutex_guard,
        }
    }
}

/// Abstraction over wrappers around [`BaseDocument`] to allow for them all to
/// be driven by [`blitz-shell`](https://docs.rs/blitz-shell)
pub trait Document: Any + 'static {
    fn inner(&self) -> DocGuard<'_>;
    fn inner_mut(&mut self) -> DocGuardMut<'_>;

    /// Update the [`Document`] in response to a [`UiEvent`] (click, keypress, etc)
    fn handle_ui_event(&mut self, event: UiEvent) {
        let mut doc = self.inner_mut();
        let mut driver = EventDriver::new(&mut *doc, NoopEventHandler);
        driver.handle_ui_event(event);
    }

    /// Poll any pending async operations, and flush changes to the underlying [`BaseDocument`]
    fn poll(&mut self, task_context: Option<TaskContext>) -> bool {
        // Default implementation does nothing
        let _ = task_context;
        false
    }

    /// Get the [`Document`]'s id
    fn id(&self) -> usize {
        self.inner().id
    }
}

pub struct PlainDocument(pub BaseDocument);
impl Document for PlainDocument {
    fn inner(&self) -> DocGuard<'_> {
        DocGuard::Ref(&self.0)
    }
    fn inner_mut(&mut self) -> DocGuardMut<'_> {
        DocGuardMut::Ref(&mut self.0)
    }
}

impl Document for BaseDocument {
    fn inner(&self) -> DocGuard<'_> {
        DocGuard::Ref(self)
    }
    fn inner_mut(&mut self) -> DocGuardMut<'_> {
        DocGuardMut::Ref(self)
    }
}

impl Document for Rc<RefCell<BaseDocument>> {
    fn inner(&self) -> DocGuard<'_> {
        DocGuard::RefCell(self.borrow())
    }

    fn inner_mut(&mut self) -> DocGuardMut<'_> {
        DocGuardMut::RefCell(self.borrow_mut())
    }
}

pub enum DocumentEvent {
    ResourceLoad(ResourceLoadResponse),
    /// A navigation originating from within an iframe's sub-document
    /// (e.g. a link click), to be applied to the iframe identified by `node_id`.
    NavigateIframe {
        node_id: NodeId,
        url: Url,
    },
}

pub struct BaseDocument {
    /// ID of the document
    id: usize,

    // Config
    /// Base url for resolving linked resources (stylesheets, images, fonts, etc)
    pub(crate) url: DocumentUrl,
    // Devtool settings. Currently used to render debug overlays
    pub(crate) devtool_settings: DevtoolSettings,
    // Viewport details such as the dimensions, HiDPI scale, and zoom factor,
    pub(crate) viewport: Viewport,
    /// CSS media type used to evaluate `@media` rules.
    pub(crate) media_type: MediaType,
    /// Changes to the stylist [`Device`] that have been requested since the
    /// last [`resolve`](Self::resolve), to be applied (coalesced into a single
    /// device rebuild) at the start of the next resolve.
    pub(crate) pending_device_changes: DeviceChanges,
    /// Strategy for Stylo's style traversal during `resolve`.
    pub(crate) style_threading: StyleThreading,
    /// Whether incremental layout is enabled for this document. When disabled,
    /// every node is treated as damaged on every `resolve`, so the same damage
    /// pipeline reconstructs and relays out the whole tree.
    pub(crate) incremental_layout: bool,
    /// Whether at least one full Taffy layout pass has completed since creation
    /// or the last device/viewport change.
    pub(crate) initial_layout_done: bool,
    /// Monotonic generation bumped each time `resolve_with_repaint` propagates damage.
    pub(crate) paint_generation: u64,
    /// Monotonic generation bumped only when `resolve_layout` (Taffy) actually changes boxes.
    pub(crate) layout_generation: u64,
    /// Monotonic per-node geometry version generator for incremental `paint_bounds` and
    /// `HoistedPaintChild::position` invalidation without full-tree rebuilds.
    pub(crate) geometry_version_gen: u64,
    /// Per-phase microsecond breakdown of the last `resolve_with_repaint` call:
    /// `[style, damage, construct, deferred, layout, transform, paint_tree]`.
    pub(crate) last_resolve_phases_us: [u32; 7],
    /// Per-subphase microsecond breakdown + element counters of the last `resolve_stylist` call:
    /// `[shadow_us, flush_rel_us, traverse_us, anim_gc_us, visited_elems, damaged_elems]`.
    pub(crate) last_stylo_phases_us: [u32; 6],
    /// Tracked shadow root nodes to avoid O(N_dom) slab scans in `rebuild_shadow_styles`
    /// and `style_depends_on_state`.
    pub(crate) shadow_root_nodes: Vec<NodeId>,
    /// Tracked elements with non-zero scroll offsets to avoid O(N_dom) slab scans in
    /// `clamp_scroll_offsets_after_layout`.
    pub(crate) scrolled_nodes: Vec<NodeId>,
    /// Persistent Stylo `SelectorCaches` (`nth_index`, `:has()` results, and `:has()` subtree
    /// bloom filters) reused across sequential incremental style traversals so `:has()` filters
    /// on root containers (`html`, `#ui`) are not rebuilt from scratch on every frame.
    pub(crate) persistent_selector_caches: selectors::context::SelectorCaches,
    pub(crate) selector_caches_nth_dirty: bool,
    pub(crate) selector_caches_rel_match_dirty: bool,
    pub(crate) selector_caches_rel_filter_dirty: bool,
    /// Document-wide refcounts for the small subset of tokens referenced inside positive
    /// `:has(...)` rules, kept in sync with `self.stylist.live_has_tokens()` for O(1) fast-reject.
    pub(crate) live_has_class_counts: style::selector_map::PrecomputedHashMap<style::Atom, u32>,
    pub(crate) live_has_id_counts: style::selector_map::PrecomputedHashMap<style::Atom, u32>,
    pub(crate) live_has_local_name_counts:
        style::selector_map::PrecomputedHashMap<style::LocalName, u32>,
    pub(crate) live_has_attr_counts:
        style::selector_map::PrecomputedHashMap<style::LocalName, u32>,
    pub(crate) live_has_non_empty_class_counts:
        style::selector_map::PrecomputedHashMap<style::Atom, u32>,
    pub(crate) prev_resolve_has_classes: style::selector_map::PrecomputedHashSet<style::Atom>,
    pub(crate) prev_resolve_has_ids: style::selector_map::PrecomputedHashSet<style::Atom>,
    pub(crate) prev_resolve_has_local_names:
        style::selector_map::PrecomputedHashSet<style::LocalName>,
    pub(crate) prev_resolve_has_attrs:
        style::selector_map::PrecomputedHashSet<style::LocalName>,
    pub(crate) prev_resolve_has_non_empty_classes:
        style::selector_map::PrecomputedHashSet<style::Atom>,
    pub(crate) live_has_tokens_need_rebuild: bool,
    pub(crate) shadow_styles_dirty: bool,
    pub(crate) stylist_dirty: bool,
    /// How deeply this document is nested within other documents
    /// (0 for a root document). Used to limit `<iframe>` nesting depth.
    pub(crate) subdocument_depth: usize,

    // Events
    pub(crate) tx: Sender<DocumentEvent>,
    // rx will always be Some, except temporarily while processing events
    pub(crate) rx: Option<Receiver<DocumentEvent>>,

    /// A slotmap-backed tree of nodes
    ///
    /// We pin the tree to a guarantee to the nodes it creates that the tree is stable in memory.
    /// There is no way to create the tree - publicly or privately - that would invalidate that invariant.
    pub(crate) nodes: Box<NodeTree>,

    /// The id of the root node (a Document node)
    pub(crate) root_node_id: NodeId,
    modal_dialogs: Vec<NodeId>,

    // Stylo
    /// The Stylo engine
    pub(crate) stylist: Stylist,
    pub(crate) animations: DocumentAnimationSet,
    /// Stylo shared lock
    pub(crate) guard: SharedRwLock,
    /// Stylo invalidation map. We insert into this map prior to mutating nodes.
    pub(crate) snapshots: SnapshotMap,

    // Parley contexts
    /// A Parley font context
    pub(crate) font_ctx: Arc<Mutex<parley::FontContext>>,
    #[cfg(feature = "parallel-construct")]
    /// Thread-and-document-local copies to the font context
    pub(crate) thread_font_contexts: ThreadLocal<RefCell<Box<FontContext>>>,
    /// A Parley layout context
    pub(crate) layout_ctx: parley::LayoutContext<TextBrush>,

    /// The real (non-anonymous) node which is currently hovered (if any).
    /// This is never a layout-generated (anonymous) node, so it remains valid
    /// across box-tree reconstruction.
    pub(crate) hover_node_id: Option<NodeId>,
    /// The precise (may be anonymous) layout node under the pointer (if any).
    /// This can be invalidated by box-tree reconstruction, and is re-resolved against
    /// fresh layout at the end of every `resolve` pass.
    pub(crate) hover_hit_node_id: Option<NodeId>,
    /// Whether the node which is currently hovered is a text node/span
    pub(crate) hover_node_is_text: bool,
    /// The last known pointer position in client coordinates (viewport-relative, unscrolled).
    pub(crate) last_client_pointer_position: Option<taffy::Point<f32>>,
    /// The node which is currently focussed (if any)
    pub(crate) focus_node_id: Option<NodeId>,
    pub(crate) focus_navigation_start: Option<crate::focus_navigation::FocusNavigationStart>,
    /// Scripted focus retains the last accepted focus modality; text controls
    /// independently require a visible focus indicator.
    keyboard_focus: bool,
    pub(crate) validation_message: Option<crate::validation::ValidationMessage>,
    /// The node which is currently active (if any)
    pub(crate) active_node_id: Option<NodeId>,
    hovered_number_stepper: Option<(NodeId, i32)>,
    pressed_number_stepper: Option<(NodeId, i32)>,
    /// The node which recieved a mousedown event (if any)
    pub(crate) mousedown_node_id: Option<NodeId>,
    /// The last time a mousedown was made (for double-click detection)
    pub(crate) last_mousedown_time: Option<Instant>,
    /// The position where mousedown occurred (for selection drags and double-click detection)
    pub(crate) mousedown_position: taffy::Point<f32>,
    /// How many clicks have been made in quick succession
    pub(crate) click_count: u16,
    /// Whether we're currently in a text selection drag (moved 2px+ from mousedown)
    pub(crate) drag_mode: DragMode,
    /// The visible scrollbar under the pointer, including its track.
    pub(crate) hovered_scrollbar: Option<crate::node::ScrollbarHit>,
    /// Last activity and expanded track for each scroll container.
    scrollbar_activity: HashMap<NodeId, (Instant, Option<taffy::AbsoluteAxis>)>,
    /// Whether and what kind of scroll animation is currently in progress
    pub(crate) scroll_animation: ScrollAnimationState,

    /// Text selection state (for non-input text)
    pub(crate) text_selection: TextSelection,

    // TODO: collapse animating state into a bitflags
    /// Whether there are active CSS animations/transitions (so we should re-render every frame)
    pub(crate) has_active_animations: bool,
    /// Whether there is a `<canvas>` element in the DOM (so we should re-render every frame)
    pub(crate) has_canvas: bool,
    /// Whether there are subdocuments that are animating (so we should re-render every frame)
    pub(crate) subdoc_is_animating: bool,

    /// Map of id attribute values to node IDs for fast lookups.
    /// May contain multiple nodes for the same id: `get_element_by_id`
    /// returns the first in tree order.
    pub(crate) nodes_to_id: HashMap<String, SmallVec<[NodeId; 1]>>,
    /// Map of `<style>` and `<link>` node IDs to their associated stylesheet
    pub(crate) nodes_to_stylesheet: BTreeMap<NodeId, DocumentStyleSheet>,
    /// Incremented whenever `nodes_to_stylesheet` changes (a stylesheet is
    /// added, replaced or removed), so that CSSOM wrappers can detect that
    /// their cached rule data is stale.
    pub(crate) stylesheet_generation: u64,
    /// Stylesheets added by the useragent
    /// where the key is the hashed CSS
    pub(crate) ua_stylesheets: HashMap<String, DocumentStyleSheet>,
    /// Map from form control node ID's to their associated forms node ID's
    pub(crate) controls_to_form: HashMap<NodeId, NodeId>,
    /// Nodes that contain sub documents
    pub(crate) sub_document_nodes: HashSet<NodeId>,
    /// Load state (abort controller and in-flight request id) for each
    /// `<iframe>` element whose sub-document is loaded automatically
    pub(crate) iframe_loads: HashMap<NodeId, crate::iframe::IframeLoad>,
    /// Set of changed nodes for updating the accessibility tree
    pub(crate) changed_nodes: HashSet<NodeId>,
    /// Set of changed nodes for updating the accessibility tree
    pub(crate) deferred_construction_nodes: Vec<ConstructionTask>,

    /// Nodes that contain custom widgets
    #[cfg(feature = "custom-widget")]
    pub(crate) custom_widget_nodes: HashSet<NodeId>,
    /// Rendering resources allocated by custom widgets that should be deallocated during the next render
    #[cfg(feature = "custom-widget")]
    pub(crate) pending_resource_deallocations: Vec<anyrender::ResourceId>,

    /// Cache of loaded images, keyed by URL. Allows reusing images across multiple
    /// elements without re-fetching from the network.
    pub(crate) image_cache: HashMap<String, ImageData>,

    /// Tracks in-flight image requests. When an image is being fetched, additional
    /// requests for the same URL are queued here instead of starting new fetches.
    /// Value is a list of (node_id, image_type) pairs waiting for the image.
    pub(crate) pending_images: HashMap<String, Vec<(NodeId, ImageType)>>,

    /// Nodes whose `background-image`/`mask-image` layers need flushing to
    /// dedicated storage on the node because their style changed (populated by
    /// the style traversal and by pseudo-element box construction).
    pub(crate) pending_style_image_nodes: Vec<NodeId>,

    /// Raw encoded image bytes cached by resolved URL for `<image href="...">`
    /// elements inside inline `<svg>` subtrees.
    #[cfg(feature = "svg")]
    pub(crate) svg_external_images: HashMap<String, Arc<Vec<u8>>>,
    /// In-flight inline `<svg>` external image fetches mapped to waiting `<svg>` nodes.
    #[cfg(feature = "svg")]
    pub(crate) svg_external_image_waiters: HashMap<String, Vec<NodeId>>,
    /// Whether style/SVG image flushing initiated a fetch during the current resolve pass
    /// whose synchronous response (e.g. `data:` URL) should be drained before layout.
    pub(crate) pending_sync_image_fetches: bool,

    // Tracks in-flight "critical" resources (e.g. stylesheets linked from the `<head>`),
    // keyed by request id
    pub(crate) pending_critical_resources: HashSet<usize>,
    /// Failures awaiting observation by an embedding host.
    resource_errors: Vec<(Option<String>, String)>,

    // Service providers
    /// Network provider. Can be used to fetch assets.
    pub net_provider: Arc<dyn NetProvider>,
    /// Navigation provider. Can be used to navigate to a new page (bubbles up the event
    /// on e.g. clicking a Link)
    pub navigation_provider: Arc<dyn NavigationProvider>,
    /// Shell provider. Can be used to request a redraw or set the cursor icon
    pub shell_provider: Arc<dyn ShellProvider>,
    /// HTML parser provider. Used to parse HTML for setInnerHTML
    pub html_parser_provider: Arc<dyn HtmlParserProvider>,
    /// Carried on every sub-resource `Request` this document issues; aborting
    /// it cancels all in-flight fetches tied to this document. Set via
    /// [`DocumentConfig::abort_signal`].
    pub(crate) abort_signal: Option<AbortSignal>,
}

impl BaseDocument {
    /// Create a new (empty) [`BaseDocument`] with the specified configuration
    pub fn new(config: DocumentConfig) -> Self {
        static ID_GENERATOR: AtomicUsize = AtomicUsize::new(1);

        let id = ID_GENERATOR.fetch_add(1, Ordering::SeqCst);

        let mut font_ctx = config
            .font_ctx
            .map(|mut font_ctx| {
                font_ctx.source_cache.make_shared();
                // font_ctx.collection.make_shared();
                font_ctx
            })
            .unwrap_or_else(|| {
                use parley::fontique::{Collection, CollectionOptions, SourceCache};
                FontContext {
                    source_cache: SourceCache::new_shared(),
                    collection: Collection::new(CollectionOptions {
                        shared: false,
                        system_fonts: cfg!(all(
                            feature = "system-fonts",
                            not(target_arch = "wasm32")
                        )),
                    }),
                }
            });
        // Generated list/disclosure markers belong to the document, including
        // when a host supplies a prepared font context with no system fonts.
        font_ctx
            .collection
            .register_fonts(Blob::new(Arc::new(crate::BULLET_FONT) as _), None);
        let font_ctx = Arc::new(Mutex::new(font_ctx));

        // Make sure we turn on stylo features *before* creating the Stylist
        style_config::set_pref!("layout.grid.enabled", true);
        style_config::set_pref!("layout.css.has-selector.enabled", true);
        style_config::set_pref!("layout.css.at-scope.enabled", true);
        style_config::set_pref!("layout.css.calc-typed-arithmetic.enabled", true);
        style_config::set_pref!("layout.css.nth-child-of.enabled", true);
        style_config::set_pref!("layout.css.line-clamp.enabled", true);
        style_config::set_pref!("layout.css.starting-style-at-rules.enabled", true);
        style_config::set_pref!("layout.css.content.alt-text.enabled", true);
        style_config::set_pref!("layout.flexbox.balance", true);
        style_config::set_pref!("layout.unimplemented", true);
        style_config::set_pref!("layout.columns.enabled", true);
        style_config::set_pref!("layout.css.basic-shape-shape.enabled", true);
        style_config::set_pref!("layout.css.tree-counting-functions.enabled", true);
        style_config::set_pref!("layout.css.progress-function.enabled", true);
        style_config::set_pref!("layout.variable_fonts.enabled", true);
        #[cfg(feature = "writing-mode")]
        style_config::set_pref!("layout.writing-mode.enabled", true);
        style_config::set_pref!("layout.threads", -1);

        let viewport = config.viewport.unwrap_or_default();
        let media_type = config.media_type.unwrap_or_else(MediaType::screen);
        let device = make_device(
            &viewport,
            media_type.clone(),
            font_ctx.clone(),
            config.scripting_enabled,
        );
        let stylist = Stylist::new(device, QuirksMode::NoQuirks);
        let snapshots = SnapshotMap::new();
        let nodes = Box::new(NodeTree::new(config.scripting_enabled));
        let guard = SharedRwLock::new();
        let nodes_to_id = HashMap::new();

        let base_url = config
            .base_url
            .and_then(|url| DocumentUrl::from_str(&url).ok())
            .unwrap_or_default();

        let net_provider = config
            .net_provider
            .unwrap_or_else(|| Arc::new(DummyNetProvider));
        let navigation_provider = config
            .navigation_provider
            .unwrap_or_else(|| Arc::new(DummyNavigationProvider));
        let shell_provider = config
            .shell_provider
            .unwrap_or_else(|| Arc::new(DummyShellProvider));
        let html_parser_provider = config
            .html_parser_provider
            .unwrap_or_else(|| Arc::new(DummyHtmlParserProvider));

        let (tx, rx) = channel();

        let mut doc = Self {
            id,
            tx,
            rx: Some(rx),

            guard,
            nodes,
            root_node_id: NodeId::default(),
            stylist,
            animations: DocumentAnimationSet::default(),
            snapshots,
            nodes_to_id,
            viewport,
            media_type,
            pending_device_changes: DeviceChanges::empty(),
            style_threading: config.style_threading,
            incremental_layout: config.incremental.unwrap_or(true),
            initial_layout_done: false,
            paint_generation: 1,
            layout_generation: 1,
            geometry_version_gen: 1,
            last_resolve_phases_us: [0; 7],
            last_stylo_phases_us: [0; 6],
            shadow_root_nodes: Vec::new(),
            scrolled_nodes: Vec::new(),
            persistent_selector_caches: selectors::context::SelectorCaches::default(),
            selector_caches_nth_dirty: true,
            selector_caches_rel_match_dirty: true,
            selector_caches_rel_filter_dirty: true,
            live_has_class_counts: style::selector_map::PrecomputedHashMap::default(),
            live_has_id_counts: style::selector_map::PrecomputedHashMap::default(),
            live_has_local_name_counts: style::selector_map::PrecomputedHashMap::default(),
            live_has_attr_counts: style::selector_map::PrecomputedHashMap::default(),
            live_has_non_empty_class_counts: style::selector_map::PrecomputedHashMap::default(),
            prev_resolve_has_classes: style::selector_map::PrecomputedHashSet::default(),
            prev_resolve_has_ids: style::selector_map::PrecomputedHashSet::default(),
            prev_resolve_has_local_names: style::selector_map::PrecomputedHashSet::default(),
            prev_resolve_has_attrs: style::selector_map::PrecomputedHashSet::default(),
            prev_resolve_has_non_empty_classes: style::selector_map::PrecomputedHashSet::default(),
            live_has_tokens_need_rebuild: true,
            shadow_styles_dirty: false,
            stylist_dirty: true,
            subdocument_depth: config.subdocument_depth,
            devtool_settings: DevtoolSettings::default(),
            url: base_url,
            ua_stylesheets: HashMap::new(),
            nodes_to_stylesheet: BTreeMap::new(),
            stylesheet_generation: 0,
            font_ctx,
            #[cfg(feature = "parallel-construct")]
            thread_font_contexts: ThreadLocal::new(),
            layout_ctx: parley::LayoutContext::new(),

            modal_dialogs: Vec::new(),
            hover_node_id: None,
            hover_hit_node_id: None,
            hover_node_is_text: false,
            last_client_pointer_position: None,
            focus_node_id: None,
            focus_navigation_start: None,
            keyboard_focus: true,
            validation_message: None,
            active_node_id: None,
            hovered_number_stepper: None,
            pressed_number_stepper: None,
            mousedown_node_id: None,
            has_active_animations: false,
            subdoc_is_animating: false,
            has_canvas: false,
            sub_document_nodes: HashSet::new(),
            iframe_loads: HashMap::new(),

            #[cfg(feature = "custom-widget")]
            custom_widget_nodes: HashSet::new(),
            #[cfg(feature = "custom-widget")]
            pending_resource_deallocations: Vec::new(),

            changed_nodes: HashSet::new(),
            deferred_construction_nodes: Vec::new(),
            image_cache: HashMap::new(),
            pending_images: HashMap::new(),
            pending_style_image_nodes: Vec::new(),
            #[cfg(feature = "svg")]
            svg_external_images: HashMap::new(),
            #[cfg(feature = "svg")]
            svg_external_image_waiters: HashMap::new(),
            pending_sync_image_fetches: false,
            pending_critical_resources: HashSet::new(),
            resource_errors: Vec::new(),
            controls_to_form: HashMap::new(),
            net_provider,
            navigation_provider,
            shell_provider,
            html_parser_provider,
            abort_signal: config.abort_signal,
            last_mousedown_time: None,
            mousedown_position: taffy::Point::ZERO,
            click_count: 0,
            drag_mode: DragMode::None,
            hovered_scrollbar: None,
            scrollbar_activity: HashMap::new(),
            scroll_animation: ScrollAnimationState::None,
            text_selection: TextSelection::default(),
        };

        // Initialise document with root Document node
        doc.root_node_id = doc.create_node(NodeData::Document(Box::default()));
        doc.root_node_mut().flags.insert(NodeFlags::IS_IN_DOCUMENT);

        match config.ua_stylesheets {
            Some(stylesheets) => {
                for ss in &stylesheets {
                    doc.add_user_agent_stylesheet(ss);
                }
            }
            None => doc.add_user_agent_stylesheet(DEFAULT_CSS),
        }

        // Stylo data on the root node container is needed to render the node
        let stylo_element_data = StyloElementData {
            styles: ElementStyles {
                primary: Some(
                    ComputedValues::initial_values_with_font_override(Font::initial_values())
                        .to_arc(),
                ),
                ..Default::default()
            },
            ..Default::default()
        };
        let stylo_data = doc.root_node_mut().stylo_element_data_mut();
        *stylo_data.ensure_init_mut() = stylo_element_data;

        doc
    }

    /// Set the Document's networking provider
    pub fn set_net_provider(&mut self, net_provider: Arc<dyn NetProvider>) {
        self.net_provider = net_provider;
    }

    /// Set the Document's navigation provider
    pub fn set_navigation_provider(&mut self, navigation_provider: Arc<dyn NavigationProvider>) {
        self.navigation_provider = navigation_provider;
    }

    /// Set the Document's shell provider
    pub fn set_shell_provider(&mut self, shell_provider: Arc<dyn ShellProvider>) {
        self.shell_provider = shell_provider;
    }

    /// Set the Document's html parser provider
    pub fn set_html_parser_provider(&mut self, html_parser_provider: Arc<dyn HtmlParserProvider>) {
        self.html_parser_provider = html_parser_provider;
    }

    /// Set base url for resolving linked resources (stylesheets, images, fonts, etc)
    pub fn set_base_url(&mut self, url: &str) {
        self.url = DocumentUrl::from(Url::parse(url).unwrap());
    }

    /// The base url used for resolving linked resources (stylesheets, images, fonts, etc)
    pub fn base_url(&self) -> &Url {
        &self.url
    }

    pub fn guard(&self) -> &SharedRwLock {
        &self.guard
    }

    pub fn tree(&self) -> &NodeTree {
        &self.nodes
    }

    pub fn id(&self) -> usize {
        self.id
    }

    /// Wrapper around [`crate::net::stamped_request`]. Use the free function
    /// when `&self` would conflict with a held `&mut` borrow on a field.
    pub(crate) fn build_request(&self, url: url::Url) -> Request {
        crate::net::stamped_request(url, self.abort_signal.as_ref())
    }

    pub fn favicon_url(&self) -> Option<String> {
        self.tree().iter().find_map(|(_, node)| {
            let data = &node.data;
            if !data.is_element_with_tag_name(&local_name!("link")) {
                return None;
            }
            let rel = data.attr(local_name!("rel"))?;
            if !rel
                .split_ascii_whitespace()
                .any(|v| v.eq_ignore_ascii_case("icon"))
            {
                return None;
            }
            data.attr(local_name!("href")).map(|s| s.to_string())
        })
    }

    pub fn get_node(&self, node_id: NodeId) -> Option<&Node> {
        self.nodes.get(node_id)
    }

    pub fn get_node_mut(&mut self, node_id: NodeId) -> Option<&mut Node> {
        self.nodes.get_mut(node_id)
    }

    pub fn get_focussed_node_id(&self) -> Option<NodeId> {
        self.focus_node_id
            .or(self.try_root_element().map(|el| el.id))
    }

    pub fn mutate<'doc>(&'doc mut self) -> DocumentMutator<'doc> {
        DocumentMutator::new(self)
    }

    pub fn handle_dom_event<F: FnMut(DomEvent)>(
        &mut self,
        event: &mut DomEvent,
        dispatch_event: F,
    ) {
        handle_dom_event(self, event, dispatch_event)
    }

    pub fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }

    /// Find the label's bound input elements:
    /// the element id referenced by the "for" attribute of a given label element
    /// or the first input element which is nested in the label
    /// Note that although there should only be one bound element,
    /// we return all possibilities instead of just the first
    /// in order to allow the caller to decide which one is correct
    pub fn label_bound_input_element(&self, label_node_id: NodeId) -> Option<&Node> {
        let label_element = self.nodes[label_node_id].element_data()?;
        if let Some(target_element_dom_id) = label_element.attr(local_name!("for")) {
            TreeTraverser::new(self)
                .filter_map(|id| {
                    let node = self.get_node(id)?;
                    let element_data = node.element_data()?;
                    if element_data.name.local != local_name!("input") {
                        return None;
                    }
                    let id = element_data.id.as_ref()?;
                    if *id == *target_element_dom_id {
                        Some(node)
                    } else {
                        None
                    }
                })
                .next()
        } else {
            TreeTraverser::new_with_root(self, label_node_id)
                .filter_map(|child_id| {
                    let node = self.get_node(child_id)?;
                    let element_data = node.element_data()?;
                    if element_data.name.local == local_name!("input") {
                        Some(node)
                    } else {
                        None
                    }
                })
                .next()
        }
    }

    pub fn toggle_checkbox(el: &mut ElementData) -> bool {
        let Some(is_checked) = el.checkbox_input_checked() else {
            return false;
        };
        let checked = !is_checked;
        el.set_checkbox_input_checked(checked);

        checked
    }

    pub fn input_checked(&self, node_id: NodeId) -> Option<bool> {
        self.get_node(node_id)?
            .element_data()?
            .checkbox_input_checked()
    }

    /// Radios share checkedness only with radios in the same DOM tree and form,
    /// with the same nonempty name. No host-side group catalogue is needed.
    pub fn radio_group(&self, node_id: NodeId) -> Vec<NodeId> {
        let Some(node) = self.get_node(node_id) else {
            return Vec::new();
        };
        if !node
            .element_data()
            .is_some_and(|el| el.normalized_input_type() == Some("radio"))
        {
            return Vec::new();
        }
        let name = node.attr(local_name!("name")).unwrap_or("");
        if name.is_empty() {
            return vec![node_id];
        }
        let form = self.form_owner(node_id);
        TreeTraverser::new_with_root(self, node.tree_root_id())
            .filter(|id| {
                let peer = &self.nodes[*id];
                peer.element_data()
                    .is_some_and(|el| el.normalized_input_type() == Some("radio"))
                    && peer.attr(local_name!("name")) == Some(name)
                    && self.form_owner(*id) == form
            })
            .collect()
    }

    pub(crate) fn reconcile_radio_group(&mut self, node_id: NodeId) {
        if self.input_checked(node_id) != Some(true) {
            return;
        }
        for peer in self.radio_group(node_id) {
            if peer == node_id || self.input_checked(peer) != Some(true) {
                continue;
            }
            self.snapshot_node_and(peer, ElementState::CHECKED, |node| {
                node.element_data_mut()
                    .unwrap()
                    .set_checkbox_checkedness(false);
                node.mark_ancestors_dirty();
            });
        }
    }

    pub fn set_input_checked(&mut self, node_id: NodeId, checked: bool) -> bool {
        if self.input_checked(node_id).is_none() {
            return false;
        }
        self.snapshot_node_and(node_id, ElementState::CHECKED, |node| {
            node.element_data_mut()
                .unwrap()
                .set_checkbox_input_checked(checked);
            node.mark_ancestors_dirty();
        });
        self.reconcile_radio_group(node_id);
        true
    }

    /// Toggle the `open` attribute of a `<details>` element, expanding or
    /// collapsing it. This is the default action triggered when the element's
    /// first `<summary>` child is activated.
    pub fn toggle_details_open(&mut self, details_id: NodeId) {
        use crate::qual_name;

        let node = &self.nodes[details_id];
        if !node.data.is_element_with_tag_name(&local_name!("details")) {
            return;
        }
        let is_open = node.data.has_attr(local_name!("open"));

        // Note: HTML attributes are in the empty (null) namespace, so the
        // QualName must not use the html namespace here, else it won't match
        // an `open` attribute created by the HTML parser.
        let mut mutator = self.mutate();
        if is_open {
            mutator.clear_attribute(details_id, qual_name!("open"));
        } else {
            mutator.set_attribute(details_id, qual_name!("open"), "");
        }
        drop(mutator);

        self.shell_provider.request_redraw();
    }

    pub fn set_style_property(&mut self, node_id: NodeId, name: &str, value: &str) {
        let _ = self.set_style_property_in_place(node_id, name, value, false);
    }

    pub fn remove_style_property(&mut self, node_id: NodeId, name: &str) {
        let _ = self.remove_style_property_in_place(node_id, name);
    }

    /// Reads a single CSS property's canonical inline value directly from the element's
    /// `PropertyDeclarationBlock` without serializing or reparsing the `style` attribute.
    pub fn get_style_property_value(&self, node_id: NodeId, name: &str) -> String {
        let Some(el) = self.nodes.get(node_id).and_then(|n| n.element_data()) else {
            return String::new();
        };
        el.get_style_property_value(name, &self.guard, &self.url.url_extra_data())
    }

    /// Reads a single CSS property's inline priority (`"important"` or `""`).
    pub fn get_style_property_priority(&self, node_id: NodeId, name: &str) -> &'static str {
        let Some(el) = self.nodes.get(node_id).and_then(|n| n.element_data()) else {
            return "";
        };
        el.get_style_property_priority(name, &self.guard, &self.url.url_extra_data())
    }

    /// Mutates a single inline CSS property in-place on `PropertyDeclarationBlock` with lazy
    /// `style` attribute string serialization and exact `[style...]` / `:has([style])` selector
    /// invalidation.
    pub fn set_style_property_in_place(
        &mut self,
        node_id: NodeId,
        name: &str,
        value: &str,
        important: bool,
    ) -> crate::node::StyleMutationResult {
        use crate::node::StyleMutationResult;

        let (in_doc, had_style_attr) = {
            let Some(node) = self.nodes.get(node_id) else {
                return StyleMutationResult::Invalid;
            };
            let Some(el) = node.element_data() else {
                return StyleMutationResult::Invalid;
            };
            (
                node.flags.is_in_document(),
                el.has_attr(local_name!("style")),
            )
        };

        let style_local = local_name!("style");
        let depends_on_style_attr = in_doc && self.style_depends_on_attr(&style_local);
        let tracks_live_has_style = in_doc
            && !had_style_attr
            && self
                .live_has_attr_counts
                .contains_key(style::values::GenericAtomIdent::cast(&style_local));

        if depends_on_style_attr {
            let guard_clone = self.guard.clone();
            if let Some(el) = self.nodes[node_id].element_data_mut() {
                el.ensure_style_attr_serialized(&guard_clone);
            }
            self.snapshot_node_for_attr(node_id, &style_local);
        }
        if tracks_live_has_style {
            self.note_live_has_tokens_for_node(node_id, false);
        }

        let url_data = self.url.url_extra_data();
        let guard_clone = self.guard.clone();
        let result = self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .set_style_property_with_importance(name, value, important, &guard_clone, &url_data);

        if tracks_live_has_style {
            self.note_live_has_tokens_for_node(node_id, true);
        }

        if result == StyleMutationResult::Changed {
            if depends_on_style_attr {
                if let Some(el) = self.nodes[node_id].element_data_mut() {
                    el.ensure_style_attr_serialized(&guard_clone);
                }
            }
            let node = &mut self.nodes[node_id];
            let hint = if depends_on_style_attr {
                RestyleHint::RESTYLE_SELF | RestyleHint::RESTYLE_STYLE_ATTRIBUTE
            } else {
                RestyleHint::RESTYLE_STYLE_ATTRIBUTE
            };
            node.set_restyle_hint(hint);
            if in_doc {
                node.mark_damaged();
                node.mark_ancestors_dirty();
            }
        }
        result
    }

    /// Removes a CSS property (or shorthand's longhands) in-place and returns `(result, old_value)`.
    pub fn remove_style_property_in_place(
        &mut self,
        node_id: NodeId,
        name: &str,
    ) -> (crate::node::StyleMutationResult, String) {
        use crate::node::StyleMutationResult;

        let in_doc = match self.nodes.get(node_id) {
            Some(node) if node.is_element() => node.flags.is_in_document(),
            _ => return (StyleMutationResult::Invalid, String::new()),
        };
        let style_local = local_name!("style");
        let depends_on_style_attr = in_doc && self.style_depends_on_attr(&style_local);
        if depends_on_style_attr {
            let guard_clone = self.guard.clone();
            if let Some(el) = self.nodes[node_id].element_data_mut() {
                el.ensure_style_attr_serialized(&guard_clone);
            }
            self.snapshot_node_for_attr(node_id, &style_local);
        }

        let url_data = self.url.url_extra_data();
        let guard_clone = self.guard.clone();
        let (result, old_val) = self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .remove_style_property_returning_old(name, &guard_clone, &url_data);

        if result == StyleMutationResult::Changed {
            if depends_on_style_attr {
                if let Some(el) = self.nodes[node_id].element_data_mut() {
                    el.ensure_style_attr_serialized(&guard_clone);
                }
            }
            let node = &mut self.nodes[node_id];
            let hint = if depends_on_style_attr {
                RestyleHint::RESTYLE_SELF | RestyleHint::RESTYLE_STYLE_ATTRIBUTE
            } else {
                RestyleHint::RESTYLE_STYLE_ATTRIBUTE
            };
            node.set_restyle_hint(hint);
            if in_doc {
                node.mark_damaged();
                node.mark_ancestors_dirty();
            }
        }
        (result, old_val)
    }

    #[inline]
    pub fn has_custom_widgets_or_subdocs(&self) -> bool {
        #[cfg(feature = "custom-widget")]
        if !self.custom_widget_nodes.is_empty() {
            return true;
        }
        !self.sub_document_nodes.is_empty()
    }

    pub fn sub_document_node_ids(&self) -> Vec<NodeId> {
        self.sub_document_nodes.iter().copied().collect()
    }

    pub fn set_sub_document(&mut self, node_id: NodeId, sub_document: Box<dyn Document>) {
        self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .set_sub_document(sub_document);
        self.sub_document_nodes.insert(node_id);
        self.bump_paint_version_ancestors(node_id);
    }

    pub fn remove_sub_document(&mut self, node_id: NodeId) {
        self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .remove_sub_document();
        self.sub_document_nodes.remove(&node_id);
        if let Some(load) = self.iframe_loads.remove(&node_id) {
            load.abort_controller.abort();
        }
        self.bump_paint_version_ancestors(node_id);
    }

    /// Poll all sub-documents (see [`Document::poll`]), allowing them to make progress
    /// on any pending async operations (e.g. JavaScript timers). Hosts which poll a
    /// wrapper around a [`BaseDocument`] should call this from their `poll` implementation.
    ///
    /// Returns `true` if any sub-document reported changes.
    pub fn poll_subdocuments(&mut self, waker: Option<&Waker>) -> bool {
        let mut has_changes = false;
        for node_id in self.sub_document_nodes.iter().copied() {
            let Some(sub_doc) = self
                .nodes
                .get_mut(node_id)
                .and_then(|node| node.subdoc_mut())
            else {
                continue;
            };
            let task_context = waker.map(TaskContext::from_waker);
            has_changes |= sub_doc.poll(task_context);
        }
        has_changes
    }

    #[cfg(feature = "custom-widget")]
    pub fn custom_widget_node_ids(&self) -> Vec<NodeId> {
        self.custom_widget_nodes.iter().copied().collect()
    }

    #[cfg(feature = "custom-widget")]
    pub fn take_pending_resource_deallocations(&mut self) -> Vec<anyrender::ResourceId> {
        std::mem::take(&mut self.pending_resource_deallocations)
    }

    #[cfg(feature = "custom-widget")]
    pub fn set_custom_widget(&mut self, node_id: NodeId, widget: Box<dyn crate::Widget>) {
        self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .set_custom_widget(widget);
        self.custom_widget_nodes.insert(node_id);
    }

    #[cfg(feature = "custom-widget")]
    pub fn remove_custom_widget(&mut self, node_id: NodeId) {
        let resources_to_deallocate = self.nodes[node_id]
            .element_data_mut()
            .unwrap()
            .remove_custom_widget();
        self.pending_resource_deallocations
            .extend_from_slice(&resources_to_deallocate);
        self.custom_widget_nodes.remove(&node_id);
    }

    pub fn root_node(&self) -> &Node {
        &self.nodes[self.root_node_id]
    }

    pub fn root_node_mut(&mut self) -> &mut Node {
        &mut self.nodes[self.root_node_id]
    }

    pub fn try_root_element(&self) -> Option<&Node> {
        TDocument::as_node(&self.root_node()).first_element_child()
    }

    pub fn root_element(&self) -> &Node {
        TDocument::as_node(&self.root_node())
            .first_element_child()
            .unwrap()
            .as_element()
            .unwrap()
    }

    pub fn create_node(&mut self, node_data: NodeData) -> NodeId {
        let tree_ptr = self.nodes.as_mut() as *mut NodeTree;
        let guard = self.guard.clone();

        let id = self
            .nodes
            .insert_with_key(|id| Node::new(tree_ptr, id, guard, node_data));

        // Mark the new node as changed.
        self.changed_nodes.insert(id);
        id
    }

    /// Remove a node from the node tree, clearing any interaction state
    /// (hover/active/focus/mousedown/selection/drag/scrollbar) and cached layout/
    /// hoisted/paint child references to it so that stale NodeIds are never
    /// dereferenced after the slot is freed.
    pub(crate) fn remove_node_from_tree(&mut self, node_id: NodeId) -> Option<Node> {
        self.clear_interaction_state_for_removed_node(node_id);
        let node = self.nodes.remove(node_id)?;
        if let Some(cb_id) = node.oof_containing_block.get() {
            if let Some(cb) = self.nodes.get_mut(cb_id) {
                cb.hoisted_children.get_mut().retain(|&id| id != node_id);
            }
        }
        if let Some(lp_id) = node.layout_parent.get() {
            if let Some(lp) = self.nodes.get_mut(lp_id) {
                if let Some(children) = lp.layout_children.get_mut().as_mut() {
                    children.retain(|&id| id != node_id);
                }
                if let Some(children) = lp.paint_children.get_mut().as_mut() {
                    children.retain(|&id| id != node_id);
                }
            }
        }
        Some(node)
    }

    /// The nearest element ancestor of `node_id` that is still in the
    /// document. Used to retarget hover/active state when the node they
    /// reference is removed. Tolerates already-removed ancestors (subtree
    /// teardown proceeds root-first) by giving up and returning `None`.
    fn nearest_surviving_element_ancestor(&self, node_id: NodeId) -> Option<NodeId> {
        let mut current = self.get_node(node_id)?.parent;
        while let Some(id) = current {
            let node = self.get_node(id)?;
            if node.is_element() && node.flags.is_in_document() {
                return Some(id);
            }
            current = node.parent;
        }
        None
    }

    /// Clear any interaction state (hover/active/focus/mousedown/selection/
    /// drag/scrollbar) that references `node_id`, which is being removed from
    /// the document, running the usual teardown steps. `node_id` must still be
    /// present in the slab.
    ///
    /// This matches browser semantics (WebKit `hoveredElementDidDetach` /
    /// `elementInActiveChainDidDetach`, Blink `HoveredElementDetached` /
    /// `ActiveChainNodeDetached`):
    /// - Hover and active retarget to the nearest surviving element ancestor
    ///   as a *transient bridge*: the HOVER/ACTIVE element-state bits along
    ///   the surviving chain stay lit (no one-frame gap in `:hover`/`:active`
    ///   styling), and the subsequent hover diff can unset exactly the right
    ///   bits. Hover is then re-resolved against the pointer position by
    ///   [`Self::refresh_hover`] at the end of the next resolve pass (the
    ///   analogue of WebKit's "fake mouse move"), which corrects the bridge
    ///   value — including cases where the removed node overflowed its
    ///   ancestor's box, so the ancestor was never truly under the pointer.
    /// - Focus resets to the body (encoded as `None`), running blur
    ///   side-effects (clearing focus element state and disabling IME for
    ///   text inputs).
    pub(crate) fn clear_interaction_state_for_removed_node(&mut self, node_id: NodeId) {
        if !self.nodes.contains_key(node_id) {
            return;
        }

        if self.hover_node_id == Some(node_id) {
            self.hover_node_id = self.nearest_surviving_element_ancestor(node_id);
            self.hover_node_is_text = false;
        }
        if self.hover_hit_node_id == Some(node_id) {
            self.hover_hit_node_id = None;
        }
        if self.active_node_id == Some(node_id) {
            self.active_node_id = self.nearest_surviving_element_ancestor(node_id);
        }
        if self.hovered_number_stepper.is_some_and(|(id, _)| id == node_id) {
            self.hovered_number_stepper = None;
        }
        if self.pressed_number_stepper.is_some_and(|(id, _)| id == node_id) {
            self.pressed_number_stepper = None;
        }
        if self.focus_node_id == Some(node_id) {
            let shell_provider = self.shell_provider.clone();
            self.nodes[node_id].blur(shell_provider);
            self.focus_node_id = None;
        }
        if self.mousedown_node_id == Some(node_id) {
            self.mousedown_node_id = None;
        }
        if self.text_selection.anchor.node_or_parent == Some(node_id)
            || self.text_selection.focus.node_or_parent == Some(node_id)
        {
            self.text_selection.clear();
        }
        if self
            .hovered_scrollbar
            .is_some_and(|hit| hit.scrollbar.node_id == node_id)
        {
            self.hovered_scrollbar = None;
        }
        let drag_references_node = match &self.drag_mode {
            DragMode::Panning(state) => state.target == node_id,
            DragMode::ScrollbarDrag(state) => state.scrollbar.node_id == node_id,
            DragMode::Selecting | DragMode::None => false,
        };
        if drag_references_node {
            self.drag_mode = DragMode::None;
        }
        self.scrollbar_activity.remove(&node_id);
    }

    pub(crate) fn drop_node_ignoring_parent(&mut self, node_id: NodeId) -> Option<Node> {
        self.drop_node_ignoring_parent_with(node_id, &mut |_| {})
    }

    /// Like [`Self::drop_node_ignoring_parent`], but calls `on_drop` with the id of
    /// every dropped node (the node itself and all of its descendants).
    pub(crate) fn drop_node_ignoring_parent_with(
        &mut self,
        node_id: NodeId,
        on_drop: &mut dyn FnMut(NodeId),
    ) -> Option<Node> {
        let mut node = self.remove_node_from_tree(node_id);
        if let Some(node) = &mut node {
            if node.shadow_host_id().is_some() {
                self.shadow_root_nodes.retain(|&id| id != node_id);
            }
            if !self.scrolled_nodes.is_empty() {
                self.scrolled_nodes.retain(|&id| id != node_id);
            }
            on_drop(node_id);
            if let Some(before) = node.before() {
                self.drop_node_ignoring_parent_with(before, on_drop);
            }
            if let Some(after) = node.after() {
                self.drop_node_ignoring_parent_with(after, on_drop);
            }

            if let Some(shadow) = node.shadow_root_id() {
                self.drop_node_ignoring_parent_with(shadow, on_drop);
            }
            if let Some(contents) = node.element_data().and_then(|data| data.template_contents) {
                self.drop_node_ignoring_parent_with(contents, on_drop);
            }
            for &child in &node.children {
                self.drop_node_ignoring_parent_with(child, on_drop);
            }

            // Anonymous blocks live only in the slab, so deallocate the ones this
            // node owns rather than leaking them.
            for &anon_id in &node.anonymous_blocks {
                self.deallocate_anonymous_block(anon_id);
            }
        }
        node
    }

    /// Deallocate an anonymous block created in a previous construction
    /// round, along with any anonymous blocks nested within it.
    pub(crate) fn deallocate_anonymous_block(&mut self, anon_id: NodeId) {
        // The block may already have been removed from the slab (e.g. a
        // whitespace-only anonymous block dropped during construction).
        if !self.nodes.contains_key(anon_id) {
            return;
        }

        // Free any anonymous blocks that this block owns before removing it.
        let nested = std::mem::take(&mut self.nodes[anon_id].anonymous_blocks);
        for nested_id in nested {
            self.deallocate_anonymous_block(nested_id);
        }

        self.remove_node_from_tree(anon_id);
    }

    /// Whether the document has been mutated
    pub fn has_changes(&self) -> bool {
        self.changed_nodes.is_empty()
    }

    /// Whether this document's host enables scripting.
    pub fn scripting_enabled(&self) -> bool {
        self.nodes.scripting_enabled
    }

    pub fn create_text_node(&mut self, text: &str) -> NodeId {
        let content = text.to_string();
        let data = NodeData::Text(TextNodeData::new(content));
        self.create_node(data)
    }

    pub fn deep_clone_node(&mut self, node_id: NodeId) -> NodeId {
        self.clone_node(node_id, true)
    }

    /// Clone DOM content, including an independent template content fragment.
    /// Shadow roots and live interaction state never transfer to the clone.
    pub fn clone_node(&mut self, node_id: NodeId, deep: bool) -> NodeId {
        // Load existing node
        let node = &self.nodes[node_id];
        let mut data = node.data.clone();

        match &mut data {
            NodeData::Element(elem) | NodeData::AnonymousBlock(elem) => {
                if elem.style_attr_dirty {
                    elem.ensure_style_attr_serialized(self.guard());
                }
                if let Some(arc) = elem.style_attribute.as_mut() {
                    let read_guard = self.guard().read();
                    let block = arc.read_with(&read_guard);
                    *arc = ServoArc::new(self.guard().wrap(block.clone()));
                }
            }
            _ => {}
        }

        let in_template_document = node.flags.contains(NodeFlags::IS_IN_TEMPLATE_DOCUMENT);
        let children = node.children.clone();
        let template = node.element_data().and_then(|data| data.template_contents);

        // Create new node
        let new_node_id = self.create_node(data);
        self.nodes[new_node_id]
            .flags
            .set(NodeFlags::IS_IN_TEMPLATE_DOCUMENT, in_template_document);

        // Recursively clone children
        let new_children: ThinVec<NodeId> = children
            .into_iter()
            .filter(|_| deep)
            .map(|child_id| self.deep_clone_node(child_id))
            .collect();
        for &child_id in &new_children {
            self.nodes[child_id].parent = Some(new_node_id);
        }
        self.nodes[new_node_id].children = new_children;
        if let Some(template) = template {
            let content = self.clone_node(template, deep);
            self.nodes[new_node_id]
                .element_data_mut()
                .unwrap()
                .template_contents = Some(content);
        }

        new_node_id
    }

    pub(crate) fn remove_and_drop_pe(&mut self, node_id: NodeId) -> Option<Node> {
        fn remove_pe_ignoring_parent(doc: &mut BaseDocument, node_id: NodeId) -> Option<Node> {
            let mut node = doc.remove_node_from_tree(node_id);
            if let Some(node) = &mut node {
                for &child in &node.children {
                    remove_pe_ignoring_parent(doc, child);
                }
                for &anon_id in &node.anonymous_blocks {
                    doc.deallocate_anonymous_block(anon_id);
                }
            }
            node
        }

        let node = remove_pe_ignoring_parent(self, node_id);

        // Update child_idx values
        if let Some(parent_id) = node.as_ref().and_then(|node| node.parent) {
            let parent = &mut self.nodes[parent_id];
            parent.children.retain(|id| *id != node_id);
        }

        node
    }

    pub(crate) fn resolve_url(&self, raw: &str) -> url::Url {
        self.url.resolve_relative(raw).unwrap_or_else(|| {
            panic!(
                "to be able to resolve {raw} with the base_url: {:?}",
                *self.url
            )
        })
    }

    pub fn print_tree(&self) {
        crate::util::walk_tree(0, self.root_node());
    }

    pub fn print_subtree(&self, node_id: NodeId) {
        crate::util::walk_tree(0, &self.nodes[node_id]);
    }

    /// Parse (or re-parse) an inline `<svg>` element, fetching any external
    /// `<image href="...">` / `<image xlink:href="...">` sub-resources through
    /// the document's `NetProvider` and resolving cached bytes via a custom
    /// `usvg::ImageHrefResolver`.
    #[cfg(feature = "svg")]
    pub(crate) fn reparse_inline_svg(&mut self, svg_node_id: NodeId) {
        let Some(node) = self.get_node(svg_node_id) else {
            return;
        };
        let (outer_html, node_id_map) = node.svg_source_with_node_ids();

        // Collect external `<image>` hrefs from the inline `<svg>` DOM subtree.
        let mut external_hrefs: Vec<String> = Vec::new();
        let mut stack: Vec<NodeId> = vec![svg_node_id];
        while let Some(id) = stack.pop() {
            let Some(n) = self.nodes.get(id) else {
                continue;
            };
            if let Some(el) = n.element_data() {
                if &*el.name.local == "image" {
                    for attr in el.attrs.iter() {
                        let local: &str = &attr.name.local;
                        if local == "href" || local == "xlink:href" {
                            let val = attr.value.trim();
                            if !val.is_empty()
                                && !val.starts_with("data:")
                                && !val.starts_with("DATA:")
                            {
                                external_hrefs.push(val.to_string());
                                break;
                            }
                        }
                    }
                }
            }
            stack.extend(n.children.iter().copied());
        }

        for raw_href in external_hrefs {
            let Some(resolved_url) = self.url.resolve_relative(&raw_href) else {
                continue;
            };
            let key = resolved_url.to_string();
            if self.svg_external_images.contains_key(&key) {
                continue;
            }
            let waiters = self
                .svg_external_image_waiters
                .entry(key.clone())
                .or_default();
            let should_fetch = waiters.is_empty();
            if !waiters.contains(&svg_node_id) {
                waiters.push(svg_node_id);
            }
            if should_fetch {
                self.pending_sync_image_fetches = true;
                self.net_provider.fetch(
                    self.id(),
                    self.build_request(resolved_url),
                    ResourceHandler::boxed(
                        self.tx.clone(),
                        self.id,
                        Some(svg_node_id),
                        self.shell_provider.clone(),
                        crate::net::SvgExternalImageHandler { url: key },
                    ),
                );
            }
        }

        let base_url = self.url.clone();
        let cache = &self.svg_external_images;
        let resolver = usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(move |href: &str, opts: &usvg::Options| {
                let resolved = base_url.resolve_relative(href)?;
                let bytes = cache.get(resolved.as_str())?;
                crate::util::sniff_usvg_image_kind(Arc::clone(bytes), opts)
            }),
        };

        match crate::util::parse_svg_image_with_resolver(outer_html.as_bytes(), resolver) {
            Ok(svg) => {
                let svg = svg.with_node_id_map(node_id_map);
                if let Some(el) = self
                    .get_node_mut(svg_node_id)
                    .and_then(|n| n.element_data_mut())
                {
                    el.special_data =
                        SpecialElementData::Image(Box::new(crate::node::ImageData::Svg(svg)));
                }
            }
            Err(err) => {
                #[cfg(feature = "tracing")]
                tracing::warn!(
                    node_id = ?svg_node_id,
                    html = outer_html,
                    error = ?err,
                    "SVG parse failed",
                );
                #[cfg(not(feature = "tracing"))]
                let _ = err;
            }
        }
    }

    pub fn reload_resource_by_href(&mut self, href_to_reload: &str) {
        for &node_id in self.nodes_to_stylesheet.keys() {
            let node = &self.nodes[node_id];
            let Some(element) = node.element_data() else {
                continue;
            };

            if element.name.local == local_name!("link") {
                if let Some(href) = element.attr(local_name!("href")) {
                    // println!("Node {node_id} {href} {href_to_reload} {} {}", resolved_href.as_str(), resolved_href.as_str() == url_to_reload);
                    if href == href_to_reload {
                        let resolved_href = self.resolve_url(href);
                        self.net_provider.fetch(
                            self.id(),
                            self.build_request(resolved_href.clone()),
                            ResourceHandler::boxed(
                                self.tx.clone(),
                                self.id,
                                Some(node_id),
                                self.shell_provider.clone(),
                                StylesheetHandler {
                                    source_url: resolved_href,
                                    guard: self.guard.clone(),
                                    net_provider: self.net_provider.clone(),
                                    abort_signal: self.abort_signal.clone(),
                                },
                            ),
                        );
                    }
                }
            }
        }
    }

    pub fn process_style_element(&mut self, target_id: NodeId) {
        let css = self.nodes[target_id].text_content();
        let css = html_escape::decode_html_entities(&css);
        let sheet = self.make_stylesheet(&css, Origin::Author);
        self.add_stylesheet_for_node(sheet, target_id);
    }

    pub fn remove_user_agent_stylesheet(&mut self, contents: &str) {
        if let Some(sheet) = self.ua_stylesheets.remove(contents) {
            self.stylist.remove_stylesheet(sheet, &self.guard.read());
        }
    }

    /// The document's base URL
    pub fn url(&self) -> &url::Url {
        &self.url
    }

    /// Iterate over the author stylesheets (from `<style>` and `<link>` nodes)
    /// currently associated with this document
    pub fn author_stylesheets(&self) -> impl Iterator<Item = &DocumentStyleSheet> {
        self.nodes_to_stylesheet.values()
    }

    /// Iterate over the user-agent stylesheets currently associated with this document
    pub fn useragent_stylesheets(&self) -> impl Iterator<Item = &DocumentStyleSheet> {
        self.ua_stylesheets.values()
    }

    pub fn add_user_agent_stylesheet(&mut self, css: &str) {
        let sheet = self.make_stylesheet(css, Origin::UserAgent);
        self.ua_stylesheets.insert(css.to_string(), sheet.clone());
        self.stylist.append_stylesheet(sheet, &self.guard.read());
    }

    pub fn make_stylesheet(&self, css: impl AsRef<str>, origin: Origin) -> DocumentStyleSheet {
        let data = Stylesheet::from_str(
            css.as_ref(),
            self.url.url_extra_data(),
            origin,
            ServoArc::new(self.guard.wrap(MediaList::empty())),
            self.guard.clone(),
            Some(&StylesheetLoader {
                tx: self.tx.clone(),
                doc_id: self.id,
                net_provider: self.net_provider.clone(),
                shell_provider: self.shell_provider.clone(),
                abort_signal: self.abort_signal.clone(),
                import_depth: 0,
            }),
            None,
            QuirksMode::NoQuirks,
            AllowImportRules::Yes,
        );

        DocumentStyleSheet(ServoArc::new(data))
    }

    pub fn upsert_stylesheet_for_node(&mut self, node_id: NodeId) {
        let raw_styles = self.nodes[node_id].text_content();
        let sheet = self.make_stylesheet(raw_styles, Origin::Author);
        self.add_stylesheet_for_node(sheet, node_id);
    }

    pub fn add_stylesheet_for_node(&mut self, stylesheet: DocumentStyleSheet, node_id: NodeId) {
        let old = self.nodes_to_stylesheet.insert(node_id, stylesheet.clone());
        self.stylesheet_generation += 1;
        self.stylist_dirty = true;

        if let Some(old) = old {
            if self.nodes[node_id].containing_shadow_id().is_none() {
                self.stylist.remove_stylesheet(old, &self.guard.read());
            }
        }

        // Resolve `@font-face` `local(...)` sources synchronously and fetch remote URLs
        let font_plans = {
            let read_guard = self.guard.read();
            crate::net::collect_font_face_plans(
                stylesheet
                    .0
                    .contents
                    .read_with(&read_guard)
                    .rules(&read_guard)
                    .iter(),
                &read_guard,
            )
        };
        self.process_font_face_rules(font_plans, Some(node_id));

        // Store data on element
        let element = &mut self.nodes[node_id].element_data_mut().unwrap();
        element.special_data = SpecialElementData::Stylesheet(stylesheet.clone());

        self.invalidate_shadow_styles();
        if self.nodes[node_id].containing_shadow_id().is_some() {
            return;
        }

        // TODO: Nodes could potentially get reused so ordering by node_id might be wrong.
        let insertion_point = self
            .nodes_to_stylesheet
            .range((Bound::Excluded(node_id), Bound::Unbounded))
            .find(|(id, _)| self.nodes[**id].containing_shadow_id().is_none())
            .map(|(_, sheet)| sheet);

        if let Some(insertion_point) = insertion_point {
            self.stylist.insert_stylesheet_before(
                stylesheet,
                insertion_point.clone(),
                &self.guard.read(),
            )
        } else {
            self.stylist
                .append_stylesheet(stylesheet, &self.guard.read())
        }
    }

    pub fn handle_messages(&mut self) {
        // Remove event Reciever from the Document so that we can process events
        // without holding a borrow to the Document
        let rx = self.rx.take().unwrap();

        while let Ok(msg) = rx.try_recv() {
            self.handle_message(msg);
        }

        // Put Reciever back
        self.rx = Some(rx);

        // Drain messages queued for attached iframe sub-documents (e.g. stylesheets,
        // images, fonts, or nested iframes fetched via the shared NetProvider).
        if !self.sub_document_nodes.is_empty() {
            let subdoc_ids: Vec<NodeId> = self.sub_document_nodes.iter().copied().collect();
            for node_id in subdoc_ids {
                if let Some(mut sub_doc) = self
                    .nodes
                    .get_mut(node_id)
                    .and_then(|node| node.subdoc_mut())
                    .map(|doc| doc.inner_mut())
                {
                    sub_doc.handle_messages();
                }
            }
        }
    }

    pub fn handle_message(&mut self, msg: DocumentEvent) {
        match msg {
            DocumentEvent::ResourceLoad(resource) => self.load_resource(resource),
            DocumentEvent::NavigateIframe { node_id, url } => self.navigate_iframe(node_id, url),
        }
    }

    /// Whether the Document has pending requests for "critical" resources (that should block rendering)
    pub fn has_pending_critical_resources(&self) -> bool {
        !self.pending_critical_resources.is_empty()
    }

    /// Drain transport, decoding and font-registration failures without retaining
    /// a second resource catalogue in the embedding host.
    pub fn take_resource_errors(&mut self) -> Vec<(Option<String>, String)> {
        std::mem::take(&mut self.resource_errors)
    }

    pub fn load_resource(&mut self, res: ResourceLoadResponse) {
        self.pending_critical_resources.remove(&res.request_id);

        // Stylesheet/font publications belong to their source node. A late
        // response from a removed UI instance must not register old fonts or CSS.
        if matches!(
            &res.result,
            Ok(Resource::Font(..) | Resource::LocalFont { .. } | Resource::Css(..))
        )
            && res.node_id.is_some_and(|id| {
                self.get_node(id)
                    .is_none_or(|node| !node.flags.is_in_document())
            })
        {
            return;
        }
        let resource = match res.result {
            Ok(resource) => resource,
            Err(err) => {
                self.resource_errors
                    .push((res.resolved_url.clone(), err.clone()));
                if let Some(url) = res.resolved_url.as_ref() {
                    let waiting_nodes = self.pending_images.remove(url).unwrap_or_default();
                    #[cfg(feature = "svg")]
                    let svg_waiters = self
                        .svg_external_image_waiters
                        .remove(url)
                        .unwrap_or_default();
                    #[cfg(feature = "tracing")]
                    tracing::warn!(
                        url = url.as_str(),
                        waiting_nodes = waiting_nodes.len(),
                        error = err.as_str(),
                        "Resource load failed"
                    );
                    #[cfg(not(feature = "tracing"))]
                    {
                        let _ = (waiting_nodes, err);
                        #[cfg(feature = "svg")]
                        let _ = svg_waiters;
                    }
                    #[cfg(all(feature = "tracing", feature = "svg"))]
                    let _ = svg_waiters;
                } else {
                    #[cfg(feature = "tracing")]
                    tracing::warn!(error = err.as_str(), "Resource load failed (no url)");
                    #[cfg(not(feature = "tracing"))]
                    let _ = err;
                }
                return;
            }
        };

        match resource {
            Resource::Css(css) => {
                let node_id = res.node_id.unwrap();
                self.add_stylesheet_for_node(css, node_id);
            }
            Resource::ImportedCss(import_rule, sheet) => {
                let mut guard = self.guard.write();
                import_rule.write_with(&mut guard).stylesheet =
                    style::stylesheets::import_rule::ImportSheet::Sheet(sheet);
                drop(guard);
                self.stylist
                    .force_stylesheet_origins_dirty(style::stylesheets::OriginSet::all());
            }
            Resource::Image(_kind, width, height, image_data) => {
                // Create the ImageData and cache it
                let image = ImageData::Raster(RasterImageData::new(width, height, image_data));

                let Some(url) = res.resolved_url.as_ref() else {
                    return;
                };

                self.apply_loaded_image(url, image);
            }
            #[cfg(feature = "svg")]
            Resource::Svg(_kind, svg) => {
                // Create the ImageData and cache it
                let image = ImageData::Svg(svg);

                let Some(url) = res.resolved_url.as_ref() else {
                    return;
                };

                self.apply_loaded_image(url, image);
            }
            #[cfg(feature = "svg")]
            Resource::SvgExternalImage(url, bytes) => {
                self.svg_external_images.insert(url.clone(), bytes);
                if let Some(waiters) = self.svg_external_image_waiters.remove(&url) {
                    for svg_node_id in waiters {
                        if self.nodes.get(svg_node_id).is_some() {
                            self.reparse_inline_svg(svg_node_id);
                            self.bump_paint_version_ancestors(svg_node_id);
                        }
                    }
                    self.shell_provider.request_redraw();
                }
            }
            Resource::DocumentSrc(html) => {
                let Some(node_id) = res.node_id else {
                    return;
                };
                self.apply_iframe_html(node_id, res.request_id, res.resolved_url, &html);
            }
            Resource::Font(bytes, overrides) => {
                if !self.register_font_bytes(bytes, &overrides) {
                    self.resource_errors
                        .push((res.resolved_url, "Invalid font data".into()));
                }
            }
            Resource::LocalFont {
                local_names,
                fallback_url,
                overrides,
            } => {
                if !self.register_local_font(&local_names, &overrides)
                    && let Some((url, format)) = fallback_url
                {
                    crate::net::dispatch_font_url_fetch(
                        self.tx.clone(),
                        self.id,
                        res.node_id,
                        url,
                        format,
                        overrides,
                        &self.net_provider,
                        &self.shell_provider,
                        self.abort_signal.as_ref(),
                    );
                }
            }
            Resource::None => {
                // Do nothing
            }
        }
    }

    /// Process extracted `@font-face` source plans on the document thread:
    /// resolve leading `local(...)` sources synchronously against `font_ctx`
    /// and fall back to fetching the first supported `url(...)` source if none match.
    pub(crate) fn process_font_face_rules(
        &mut self,
        plans: Vec<crate::net::FontFacePlan>,
        node_id: Option<NodeId>,
    ) {
        for plan in plans {
            let resolved_local = !plan.local_names.is_empty()
                && self.register_local_font(&plan.local_names, &plan.overrides);
            if !resolved_local
                && let Some((url, format)) = plan.fallback_url
            {
                crate::net::dispatch_font_url_fetch(
                    self.tx.clone(),
                    self.id,
                    node_id,
                    url,
                    format,
                    plan.overrides,
                    &self.net_provider,
                    &self.shell_provider,
                    self.abort_signal.as_ref(),
                );
            }
        }
    }

    /// Resolve the first matching `local(<name>)` candidate against the document's
    /// `font_ctx` collection (W3C CSS Fonts 4 §4.3) and register that face under the
    /// `@font-face` descriptors.
    fn register_local_font(
        &mut self,
        local_names: &[String],
        overrides: &crate::net::FontFaceOverrides,
    ) -> bool {
        let matched = {
            let mut font_ctx = self.font_ctx.lock().unwrap();
            find_local_font_bytes(&mut font_ctx, local_names)
        };
        let Some(bytes) = matched else {
            return false;
        };
        self.register_font_bytes(blitz_traits::net::Bytes::from(bytes), overrides)
    }

    /// Register raw SFNT font bytes into the document's font collection (and
    /// parallel worker thread collections when enabled), applying any CSS Fonts 5
    /// metric overrides and `@font-face` weight-range descriptors.
    fn register_font_bytes(
        &mut self,
        bytes: blitz_traits::net::Bytes,
        overrides: &crate::net::FontFaceOverrides,
    ) -> bool {
        let bytes = if overrides.ascent_override.is_some()
            || overrides.descent_override.is_some()
            || overrides.line_gap_override.is_some()
        {
            apply_sfnt_metric_overrides(&bytes, overrides)
                .map(blitz_traits::net::Bytes::from)
                .unwrap_or(bytes)
        } else {
            bytes
        };
        let font = Blob::new(Arc::new(bytes));

        // Build `FontInfoOverride`s from the `@font-face` descriptors
        // captured during stylesheet parsing. When CSS declares a weight
        // range (e.g. `font-weight: 100 599` or `100 900`), register the
        // covered weight stops against the same zero-copy `Arc`-backed
        // `Blob` so fontique matches every weight in `[min, max]` without
        // truncating to the lower bound or triggering spurious faux-bold
        // synthesis (`weight > self.weight + 200`).
        let weight_stops = font_weight_stops(overrides.weight, overrides.weight_max);

        // TODO: Investigate eliminating double-box
        let mut global_font_ctx = self.font_ctx.lock().unwrap();
        let mut any_registered = false;
        for &weight_override in &weight_stops {
            let info_override = parley::fontique::FontInfoOverride {
                family_name: overrides.family_name.as_deref(),
                weight: weight_override,
                style: overrides.style,
                ..Default::default()
            };
            let registered = crate::register_font_with_fallback(
                &mut global_font_ctx.collection,
                font.clone(),
                Some(info_override),
            );
            if !registered.is_empty() {
                any_registered = true;
            }
        }
        if !any_registered {
            return false;
        }

        #[cfg(feature = "parallel-construct")]
        {
            rayon::broadcast(|_ctx| {
                let mut font_ctx = self
                    .thread_font_contexts
                    .get_or(|| RefCell::new(Box::new(global_font_ctx.clone())))
                    .borrow_mut();
                for &weight_override in &weight_stops {
                    let info_override = parley::fontique::FontInfoOverride {
                        family_name: overrides.family_name.as_deref(),
                        weight: weight_override,
                        style: overrides.style,
                        ..Default::default()
                    };
                    crate::register_font_with_fallback(
                        &mut font_ctx.collection,
                        font.clone(),
                        Some(info_override),
                    );
                }
            });
        }
        drop(global_font_ctx);

        // TODO: see if we can only invalidate if resolved fonts may have changed
        self.invalidate_inline_contexts();
        true
    }

    /// Cache a loaded image and apply it to all nodes waiting on it
    /// (`<img>` elements, `background-image` layers and `mask-image` layers).
    fn apply_loaded_image(&mut self, url: &str, image: ImageData) {
        // Get all nodes waiting for this image
        let waiting_nodes = self.pending_images.remove(url).unwrap_or_default();

        #[cfg(feature = "tracing")]
        tracing::info!(
            "Image {url} loaded, applying to {} nodes",
            waiting_nodes.len()
        );

        // Cache the image
        self.image_cache.insert(url.to_string(), image.clone());

        // Apply to all waiting nodes
        for (node_id, image_type) in waiting_nodes {
            let Some(node) = self.get_node_mut(node_id) else {
                continue;
            };

            match image_type {
                ImageType::Image => {
                    let element = node.element_data_mut().unwrap();
                    #[cfg(feature = "custom-widget")]
                    if element.custom_widget_data().is_some() {
                        continue;
                    }
                    element.special_data = SpecialElementData::Image(Box::new(image.clone()));

                    // Clear layout cache
                    node.clear_layout_cache();
                    node.insert_damage(ALL_DAMAGE);
                }
                ImageType::Background(idx) | ImageType::Mask(idx) => {
                    let layer_image = node.element_data_mut().and_then(|el| {
                        let images = match image_type {
                            ImageType::Background(_) => &mut el.background_images,
                            ImageType::Mask(_) => &mut el.mask_images,
                            ImageType::Image | ImageType::Content => unreachable!(),
                        };
                        images.get_mut(idx)
                    });
                    if let Some(Some(layer_image)) = layer_image {
                        layer_image.status = Status::Ok;
                        layer_image.image = image.clone();
                    }
                }
                ImageType::Content => {
                    if let Some(el) = node.element_data_mut() {
                        if let Some(content_image) = el.content_image.as_mut() {
                            content_image.status = Status::Ok;
                            content_image.image = image.clone();
                        }
                    }
                    node.clear_layout_cache();
                    node.insert_damage(ALL_DAMAGE);
                }
            }
        }
    }

    /// Snapshot the node's pre-mutation state (element state and attributes) ahead of
    /// an attribute mutation, so that the next style traversal can diff selector matches
    /// then-vs-now and invalidate the affected elements.
    pub fn snapshot_node(&mut self, node_id: NodeId) {
        self.snapshot_node_impl(node_id, true, None)
    }

    /// Snapshot the node ahead of mutating a specific attribute `attr_name`.
    /// Unlike [`Self::snapshot_node`], only the mutated attribute is recorded in
    /// `changed_attrs` / `class_changed` / `id_changed`, avoiding redundant scans of
    /// unrelated attribute selectors (e.g. hundreds of `[data-*]` rules when only `class`
    /// changes) and ensuring newly added attributes are included in `changed_attrs`.
    pub fn snapshot_node_for_attr(&mut self, node_id: NodeId, attr_name: &markup5ever::LocalName) {
        self.snapshot_node_impl(node_id, true, Some(attr_name))
    }

    /// Snapshot only the node's pre-change [`ElementState`] ahead of a state change
    /// (hover/focus/active/etc). Cheaper than [`Self::snapshot_node`] as it does not
    /// copy attributes or trigger attribute/class/id invalidation work.
    pub fn snapshot_node_state_only(&mut self, node_id: NodeId) {
        self.snapshot_node_impl(node_id, false, None)
    }

    fn snapshot_node_impl(
        &mut self,
        node_id: NodeId,
        capture_attrs: bool,
        specific_attr: Option<&markup5ever::LocalName>,
    ) {
        let node = &mut self.nodes[node_id];

        // Do not snapshot nodes that have never been styled. A snapshot records an element's
        // pre-mutation state so a restyle can diff selector matches then-vs-now. An element
        // that has never been styled has no "then" to diff against. Snapshotting it anyway
        // makes Stylo's invalidation unwrap its (absent) primary style and panic.
        let has_been_styled = node.primary_styles().is_some();
        if !has_been_styled {
            return;
        }

        let opaque_node_id = TNode::opaque(&&*node);
        node.set_has_snapshot(true);
        node.snapshot_handled()
            .store(false, std::sync::atomic::Ordering::SeqCst);

        // A snapshot records the element's state/attributes as they were *before the first
        // mutation* since the last style flush (matching Gecko's ServoElementSnapshot
        // semantics): state is captured at most once, and attributes are captured at most
        // once, but a state-only snapshot is upgraded to also capture attributes if an
        // attribute mutation follows.
        let needs_attrs = capture_attrs
            && self
                .snapshots
                .get_mut(&opaque_node_id)
                .is_none_or(|snapshot| snapshot.attrs.is_none());

        if needs_attrs
            && self.nodes[node_id]
                .element_data()
                .is_some_and(|el| el.style_attr_dirty)
        {
            let guard_clone = self.guard.clone();
            if let Some(el) = self.nodes[node_id].element_data_mut() {
                el.ensure_style_attr_serialized(&guard_clone);
            }
        }

        let attrs = if needs_attrs {
            let node = &self.nodes[node_id];
            node.attrs().map(|attrs| {
                attrs
                    .iter()
                    .map(|attr| {
                        let ident = AttrIdentifier {
                            local_name: GenericAtomIdent(attr.name.local.clone()),
                            name: GenericAtomIdent(attr.name.local.clone()),
                            namespace: GenericAtomIdent(attr.name.ns.clone()),
                            prefix: None,
                        };

                        let value = if attr.name.local == local_name!("id") {
                            AttrValue::Atom(Atom::from(&*attr.value))
                        } else if attr.name.local == local_name!("class") {
                            let classes = attr
                                .value
                                .split_ascii_whitespace()
                                .map(Atom::from)
                                .collect();
                            AttrValue::TokenList(OnceLock::from(attr.value.clone()), classes)
                        } else {
                            AttrValue::String(attr.value.clone())
                        };

                        (ident, value)
                    })
                    .collect::<Vec<_>>()
            })
        } else {
            None
        };

        let (mark_class, mark_id, mark_other, specific_other) = if !capture_attrs {
            (false, false, false, None)
        } else if let Some(attr_name) = specific_attr {
            if *attr_name == local_name!("class") {
                (true, false, false, None)
            } else if *attr_name == local_name!("id") {
                (false, true, false, None)
            } else {
                (false, false, true, Some(GenericAtomIdent(attr_name.clone())))
            }
        } else {
            (true, true, true, None)
        };

        if let Some(snapshot) = self.snapshots.get_mut(&opaque_node_id) {
            // The existing snapshot's state is preserved: it records the state before
            // the *first* change since the last style flush.
            if needs_attrs {
                if specific_attr.is_none() {
                    if let Some(ref captured) = attrs {
                        for (ident, _) in captured {
                            if !snapshot.changed_attrs.iter().any(|a| a == &ident.name) {
                                snapshot.changed_attrs.push(ident.name.clone());
                            }
                        }
                    }
                }
                snapshot.attrs = attrs;
            }
            if capture_attrs {
                snapshot.class_changed |= mark_class;
                snapshot.id_changed |= mark_id;
                snapshot.other_attributes_changed |= mark_other;
                if let Some(other_name) = specific_other {
                    if !snapshot.changed_attrs.iter().any(|a| a == &other_name) {
                        snapshot.changed_attrs.push(other_name);
                    }
                } else if specific_attr.is_none() && !needs_attrs {
                    if let Some(ref captured) = snapshot.attrs {
                        for (ident, _) in captured {
                            if !snapshot.changed_attrs.iter().any(|a| a == &ident.name) {
                                snapshot.changed_attrs.push(ident.name.clone());
                            }
                        }
                    }
                }
            }
        } else {
            let changed_attrs = if let Some(other_name) = specific_other {
                vec![other_name]
            } else if capture_attrs && specific_attr.is_none() {
                attrs
                    .as_ref()
                    .map(|attrs| attrs.iter().map(|attr| attr.0.name.clone()).collect())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            self.snapshots.insert(
                opaque_node_id,
                ServoElementSnapshot {
                    state: Some(*self.nodes[node_id].element_state()),
                    attrs,
                    changed_attrs,
                    class_changed: mark_class,
                    id_changed: mark_id,
                    other_attributes_changed: mark_other,
                },
            );
        }
    }

    /// Returns whether any style rule depends on any of the given [`ElementState`] bits.
    /// If not, changing those bits cannot affect styling and snapshotting can be skipped.
    pub fn style_depends_on_state(&self, state: ElementState) -> bool {
        self.stylist.iter_origins().any(|(data, _)| {
            data.has_state_dependency(state) || data.has_nth_of_state_dependency(state)
        }) || self.shadow_root_nodes.iter().any(|&id| {
            self.nodes
                .get(id)
                .and_then(|node| node.shadow_cascade())
                .is_some_and(|data| {
                    data.has_state_dependency(state) || data.has_nth_of_state_dependency(state)
                })
        })
    }

    /// Returns whether any flushed stylesheet (or shadow cascade) may match an attribute
    /// selector referencing `local`. Returns `true` conservatively while stylesheets or
    /// shadow cascades are pending flush.
    pub(crate) fn style_depends_on_attr(&self, local: &markup5ever::LocalName) -> bool {
        if !self.initial_layout_done || self.stylist_dirty || self.shadow_styles_dirty {
            return true;
        }
        let key = style::values::GenericAtomIdent(local.clone());
        let check = |data: &style::stylist::CascadeData| {
            data.might_have_attribute_dependency(&key)
                || data.might_have_nth_of_attribute_dependency(&key)
                || !matches!(
                    data.might_have_attribute_dependency_in_container(&key),
                    style::stylesheets::container_rule::ContainerAttributeDependencyKind::None
                )
                || data
                    .relative_selector_invalidation_map()
                    .other_attribute_affecting_selectors
                    .get(&key)
                    .is_some()
        };
        self.stylist.iter_origins().any(|(data, _)| check(data))
            || self.shadow_root_nodes.iter().any(|&id| {
                self.nodes
                    .get(id)
                    .and_then(|node| node.shadow_cascade())
                    .is_some_and(check)
            })
    }

    /// Apply a state change (hover/focus/active/etc affecting the given [`ElementState`]
    /// bits) to a node, taking a state-only snapshot beforehand if any style rule
    /// depends on those bits.
    pub fn snapshot_node_and(
        &mut self,
        node_id: NodeId,
        state: ElementState,
        cb: impl FnOnce(&mut Node),
    ) {
        if self.style_depends_on_state(state) {
            self.snapshot_node_state_only(node_id);
        }
        cb(&mut self.nodes[node_id]);
        // Shadow author scopes are not members of the document's origin set.
        // Their host/descendant state selectors must take part in invalidation.
        if self.nodes[node_id].shadow_root_id().is_some()
            || self.nodes[node_id].containing_shadow_id().is_some()
        {
            self.nodes[node_id].set_restyle_hint(RestyleHint::restyle_subtree());
        }
    }

    /// Modal dialogs paint above the document in activation order.
    pub fn modal_dialogs(&self) -> &[NodeId] {
        &self.modal_dialogs
    }

    pub fn active_modal_dialog(&self) -> Option<NodeId> {
        self.modal_dialogs.last().copied()
    }

    pub fn set_dialog_modal(&mut self, id: NodeId, modal: bool) {
        let registered = self.modal_dialogs.contains(&id);
        if registered == modal {
            return;
        }
        if modal {
            self.modal_dialogs.push(id);
        } else {
            self.modal_dialogs.retain(|&dialog| dialog != id);
        }
        self.snapshot_node_and(id, ElementState::MODAL, |node| {
            node.element_state_mut().set(ElementState::MODAL, modal);
            node.set_restyle_hint(RestyleHint::restyle_subtree());
            node.mark_damaged();
            node.insert_damage(ALL_DAMAGE);
        });
    }

    // Takes (x, y) co-ordinates (relative to the )
    pub fn hit(&self, x: f32, y: f32) -> Option<HitResult> {
        self.hit_with_scrollbar(x, y).0
    }

    /// The topmost element at viewport coordinates (x, y), or `None` if the point
    /// is outside the viewport. Anonymous boxes and text nodes are resolved to
    /// their nearest element; a point over the background hits the root element.
    ///
    /// This implements the hit-testing semantics of `document.elementFromPoint()`.
    /// Hit testing consults layout, so [`resolve`](Self::resolve) should be called
    /// before this method to ensure layout is up to date.
    pub fn element_from_point(&self, x: f32, y: f32) -> Option<NodeId> {
        let viewport = self.viewport();
        let scale = viewport.scale();
        let (viewport_width, viewport_height) = (
            viewport.window_size.0 as f32 / scale,
            viewport.window_size.1 as f32 / scale,
        );
        if x < 0.0 || y < 0.0 || x > viewport_width || y > viewport_height {
            return None;
        }

        let scroll = self.viewport_scroll();
        let Some(hit) = self.hit(x + scroll.x as f32, y + scroll.y as f32) else {
            // The point is within the viewport but over no box: the root element
            // (which covers the viewport in an HTML document) is the hit target
            return self.try_root_element().map(|root| root.id);
        };

        // Resolve anonymous boxes / pseudo-elements, then text nodes, to elements
        let mut node_id = self.nearest_non_anonymous_ancestor(hit.node_id)?;
        loop {
            let node = self.get_node(node_id)?;
            if node.is_element() {
                return Some(node_id);
            }
            node_id = node.parent?;
        }
    }

    /// All elements at viewport coordinates (x, y), from topmost to bottommost,
    /// as for `document.elementsFromPoint()`.
    ///
    /// The spec's paint-order list is approximated with the hit element followed
    /// by its ancestor elements (which is correct for non-overlapping content).
    /// As with [`element_from_point`](Self::element_from_point), layout should be
    /// resolved before calling this method.
    pub fn elements_from_point(&self, x: f32, y: f32) -> Vec<NodeId> {
        let mut element_ids = Vec::new();
        let mut current = self.element_from_point(x, y);
        while let Some(node_id) = current {
            element_ids.push(node_id);
            current = self
                .get_node(node_id)
                .and_then(|node| node.parent)
                .filter(|parent_id| {
                    self.get_node(*parent_id)
                        .is_some_and(|node| node.is_element())
                });
        }
        element_ids
    }

    /// Walk up the tree to the nearest DOM node whose id is stable across
    /// box-tree reconstruction, so canonicalized interaction state never goes
    /// stale.
    ///
    /// Layout-generated nodes (anonymous blocks and `::before`/`::after`
    /// pseudo-elements, both stored as anonymous blocks) get new ids on every
    /// reconstruction, so we skip any anonymous node *and* a non-anonymous node
    /// whose parent is anonymous (the pseudo's text content). The first
    /// non-anonymous node with a non-anonymous parent is a real DOM node; the
    /// root element's `Document` parent guarantees termination.
    ///
    /// Returns `None` if `node_id` (or an ancestor) no longer exists.
    pub fn nearest_non_anonymous_ancestor(&self, node_id: NodeId) -> Option<NodeId> {
        // Recurse up the tree keeping a window of the current node and its
        // parent, advancing one step per iteration so each node is looked up
        // exactly once.
        let mut node = self.get_node(node_id)?;
        loop {
            let parent = match node.parent {
                Some(parent_id) => self.get_node(parent_id)?,
                None => return Some(node.id),
            };
            if !node.is_anonymous() && !parent.is_anonymous() {
                return Some(node.id);
            }
            node = parent;
        }
    }

    /// Clear the focussed node
    pub fn clear_focus(&mut self) {
        self.dismiss_validation_message();
        if let Some(id) = self.focus_node_id {
            let shell_provider = self.shell_provider.clone();
            self.snapshot_node_and(id, ElementState::FOCUS | ElementState::FOCUSRING, |node| {
                node.blur(shell_provider)
            });
            self.focus_node_id = None;
        }
    }

    pub fn set_mousedown_node_id(&mut self, node_id: Option<NodeId>) {
        self.mousedown_node_id = node_id.and_then(|id| self.nearest_non_anonymous_ancestor(id));
    }
    /// An accepted pointer default changes modality only when it moves focus.
    /// Cancelled pointer defaults and taps on the already focused node retain it.
    pub fn set_focus_by_pointer(&mut self, node_id: NodeId) -> bool {
        let Some(node_id) = self.nearest_non_anonymous_ancestor(node_id) else {
            return false;
        };
        if Some(node_id) == self.focus_node_id || !self.can_focus(node_id) {
            return false;
        }
        self.keyboard_focus = false;
        self.set_focus_to(node_id)
    }

    /// A non-modified keydown exposes the current focus before event dispatch,
    /// including when the author cancels its default action.
    pub fn use_keyboard_focus(&mut self) -> bool {
        self.keyboard_focus = true;
        let Some(id) = self.focus_node_id else {
            return false;
        };
        if self.nodes[id]
            .element_data()
            .is_some_and(|element| element.element_state.contains(ElementState::FOCUSRING))
        {
            return false;
        }
        self.snapshot_node_and(id, ElementState::FOCUSRING, |node| {
            if let Some(element) = node.element_data_mut() {
                element.element_state.insert(ElementState::FOCUSRING);
            }
            node.mark_ancestors_dirty();
        });
        true
    }

    pub fn set_focus_to(&mut self, focus_node_id: NodeId) -> bool {
        let Some(focus_node_id) = self.nearest_non_anonymous_ancestor(focus_node_id) else {
            return false;
        };
        if !self.can_focus(focus_node_id) {
            return false;
        }
        if Some(focus_node_id) == self.focus_node_id {
            return false;
        }
        self.dismiss_validation_message();
        let focus_visible = self.keyboard_focus
            || self.nodes[focus_node_id]
                .element_data()
                .is_some_and(|element| {
                    element.text_input_data().is_some()
                        || element.name.local == local_name!("select")
                });

        #[cfg(feature = "tracing")]
        tracing::info!("Focussed node {focus_node_id}");

        let shell_provider = self.shell_provider.clone();

        // Remove focus from the old node
        if let Some(id) = self.focus_node_id {
            self.snapshot_node_and(id, ElementState::FOCUS | ElementState::FOCUSRING, |node| {
                node.blur(shell_provider.clone())
            });
        }

        // Focus the new node
        self.snapshot_node_and(
            focus_node_id,
            ElementState::FOCUS | ElementState::FOCUSRING,
            |node| node.focus(shell_provider, focus_visible),
        );

        self.focus_node_id = Some(focus_node_id);
        self.focus_navigation_start = Some(crate::focus_navigation::FocusNavigationStart::Node(
            focus_node_id,
        ));

        true
    }

    pub fn active_node(&mut self) -> bool {
        let Some(hover_node_id) = self.get_hover_node_id() else {
            return false;
        };
        self.set_active_element(Some(hover_node_id))
    }

    /// Set native pointer activation by the same DOM identity used for events.
    pub fn set_active_element(&mut self, node_id: Option<NodeId>) -> bool {
        let Some(hover_node_id) = node_id else {
            return self.unactive_node();
        };

        if let Some(active_node_id) = self.active_node_id {
            if active_node_id == hover_node_id {
                return true;
            }
            self.unactive_node();
        }

        // hover_node_id is canonicalized when stored, so this always holds.
        debug_assert!(
            self.get_node(hover_node_id)
                .is_some_and(|node| !node.is_anonymous()),
            "interaction state must reference DOM nodes, not layout-generated nodes"
        );
        let active_node_id = Some(hover_node_id);

        let node_path = self.maybe_node_element_ancestors(active_node_id);
        for &id in node_path.iter() {
            self.snapshot_node_and(id, ElementState::ACTIVE, |node| node.active());
        }

        self.active_node_id = active_node_id;
        self.pressed_number_stepper = self
            .hovered_number_stepper
            .filter(|&(id, _)| id == hover_node_id);

        true
    }

    /// Focus eligibility is shared by programmatic focus and focus retirement.
    pub fn can_focus(&self, node_id: NodeId) -> bool {
        let Some(node) = self.get_node(node_id) else {
            return false;
        };
        let Some(element) = node.element_data() else {
            return false;
        };
        if !node.has_boxes() || element.element_state.contains(ElementState::DISABLED) {
            return false;
        }
        if !node.is_focussable()
            && element
                .attr(local_name!("tabindex"))
                .and_then(|v| v.parse::<i32>().ok())
                .is_none()
        {
            return false;
        }
        if node.primary_styles().is_none_or(|styles| {
            styles.clone_visibility() != style::computed_values::visibility::T::Visible
        }) {
            return false;
        }
        let mut ancestor = Some(node_id);
        let modal = self.active_modal_dialog();
        let mut inside_modal = false;
        while let Some(id) = ancestor {
            let parent = &self.nodes[id];
            if !inside_modal && parent.attr(local_name!("inert")).is_some() {
                return false;
            }
            inside_modal |= modal == Some(id);
            if parent.display_style().is_some_and(|display| {
                display.inside() == style::values::specified::box_::DisplayInside::None
            }) {
                return false;
            }
            ancestor = parent.flat_parent();
        }
        modal.is_none() || inside_modal
    }

    /// A non-DOM host already hit-tests before dispatching its pointer event.
    /// Apply that exact target without maintaining another hover authority.
    pub fn set_hover_element(&mut self, target: Option<NodeId>) -> bool {
        self.last_client_pointer_position = None;
        self.hover_hit_node_id = target;
        self.hover_node_is_text = false;
        if target == self.hover_node_id {
            return false;
        }
        let old_path = self.maybe_node_element_ancestors(self.hover_node_id);
        let new_path = self.maybe_node_element_ancestors(target);
        let shared = old_path
            .iter()
            .zip(&new_path)
            .take_while(|(a, b)| a == b)
            .count();
        for &id in old_path.iter().skip(shared) {
            self.snapshot_node_and(id, ElementState::HOVER, |node| node.unhover());
        }
        for &id in new_path.iter().skip(shared) {
            self.snapshot_node_and(id, ElementState::HOVER, |node| node.hover());
        }
        self.hover_node_id = target;
        self.shell_provider.request_redraw();
        true
    }

    pub fn unactive_node(&mut self) -> bool {
        self.pressed_number_stepper = None;
        let Some(active_node_id) = self.active_node_id.take() else {
            return false;
        };

        let node_path = self.maybe_node_element_ancestors(Some(active_node_id));
        for &id in node_path.iter() {
            self.snapshot_node_and(id, ElementState::ACTIVE, |node| node.unactive());
        }

        true
    }

    /// The visible scrollbar whose track currently contains the pointer.
    pub fn hovered_scrollbar(&self) -> Option<crate::node::ScrollbarRef> {
        self.hovered_scrollbar.map(|hit| hit.scrollbar)
    }

    /// The visible scrollbar whose thumb currently contains the pointer.
    pub fn hovered_scrollbar_thumb(&self) -> Option<crate::node::ScrollbarRef> {
        self.hovered_scrollbar.filter(|hit| hit.on_thumb).map(|hit| hit.scrollbar)
    }

    /// The scrollbar thumb currently being dragged, if any.
    pub fn scrollbar_drag_target(&self) -> Option<crate::node::ScrollbarRef> {
        match &self.drag_mode {
            DragMode::ScrollbarDrag(state) => Some(state.scrollbar),
            _ => None,
        }
    }

    /// The current opacity of `node_id`'s overlay scrollbars. They show at
    /// full opacity on scroll and fade out after a delay (Chromium's overlay
    /// timings); the pointer resting on a track, or dragging a thumb, holds them
    /// visible.
    pub fn scrollbar_opacity(&self, node_id: NodeId) -> f32 {
        let interacting = |scrollbar: &crate::node::ScrollbarRef| scrollbar.node_id == node_id;
        if self.hovered_scrollbar().as_ref().is_some_and(interacting)
            || self
                .scrollbar_drag_target()
                .as_ref()
                .is_some_and(interacting)
        {
            return 1.0;
        }
        self.scrollbar_activity.get(&node_id).map_or(0.0, |(last, _)| {
            crate::node::scrollbar::opacity_at(last.elapsed())
        })
    }

    /// Keep the default track visible through the same fade as the thumb.
    pub fn scrollbar_track_expanded(&self, scrollbar: crate::node::ScrollbarRef) -> bool {
        self.hovered_scrollbar() == Some(scrollbar)
            || self.scrollbar_drag_target() == Some(scrollbar)
            || self.scrollbar_activity.get(&scrollbar.node_id)
                .is_some_and(|(_, axis)| *axis == Some(scrollbar.axis))
    }

    /// Show `node_id`'s overlay scrollbars at full opacity and restart their
    /// fade-out delay.
    pub(crate) fn show_scrollbars(&mut self, node_id: NodeId) {
        self.restart_scrollbar_fade(node_id, None);
    }

    pub(crate) fn restart_scrollbar_fade(&mut self, node_id: NodeId, track: Option<taffy::AbsoluteAxis>) {
        if cfg!(feature = "scrollbars") {
            self.scrollbar_activity.insert(node_id, (Instant::now(), track));
        }
    }

    /// Whether any overlay scrollbars are awaiting or animating their
    /// fade-out (so frames must keep rendering until they finish).
    fn scrollbars_animating(&self) -> bool {
        // Keep scheduling until a resolve step removes the last expired entry
        // and can paint the fully hidden state.
        !self.scrollbar_activity.is_empty()
    }

    pub fn prune_expired_scrollbars(&mut self) -> bool {
        use crate::node::scrollbar::{FADE_DELAY, FADE_DURATION};
        let previous_count = self.scrollbar_activity.len();
        self.scrollbar_activity
            .retain(|_, (last, _)| last.elapsed() < FADE_DELAY + FADE_DURATION);
        previous_count != self.scrollbar_activity.len()
    }

    /// [`hit`](Self::hit), also resolving the innermost overlay scrollbar
    /// track under the point in the same traversal.
    pub(crate) fn hit_with_scrollbar(
        &self,
        x: f32,
        y: f32,
    ) -> (Option<HitResult>, Option<crate::node::ScrollbarHit>) {
        if TDocument::as_node(&self.root_node())
            .first_element_child()
            .is_none()
        {
            #[cfg(feature = "tracing")]
            tracing::warn!("No DOM - not resolving hit test");
            return (None, None);
        }
        let mut scrollbar = None;
        let scale = self.viewport().scale_f64();
        let hit = if let Some(id) = self.active_modal_dialog() {
            let dialog = &self.nodes[id];
            let origin = dialog.top_layer_origin();
            dialog.hit_inner(x - origin.x, y - origin.y, scale, &mut scrollbar)
        } else {
            self.root_element().hit_inner(x, y, scale, &mut scrollbar)
        };
        let scrollbar = scrollbar.filter(|scrollbar| {
            let Some(hit) = hit else { return false };
            let target = scrollbar.scrollbar.node_id;
            // A scroller below a hit sibling does not receive pointer input.
            let mut node = Some(hit.node_id);
            while let Some(id) = node {
                if id == target {
                    return true;
                }
                node = self.get_node(id).and_then(|node| node.layout_parent.get());
            }
            false
        });
        (hit, scrollbar)
    }

    /// Update scrollbar hover independently of DOM element hover and events.
    pub fn update_scrollbar_hover_at(&mut self, point: Option<(f32, f32)>) -> bool {
        let hit = point.and_then(|(x, y)| self.hit_with_scrollbar(x, y).1);
        self.update_scrollbar_hover(hit)
    }

    fn update_scrollbar_hover(&mut self, hit: Option<crate::node::ScrollbarHit>) -> bool {
        // Hidden scrollbars only reappear on scrolling.
        let hit = hit.filter(|hit| self.scrollbar_opacity(hit.scrollbar.node_id) > 0.0);
        if hit == self.hovered_scrollbar {
            return false;
        }
        let previous = self.hovered_scrollbar();
        self.hovered_scrollbar = hit;
        if let Some(previous) = previous.filter(|previous| Some(*previous) != self.hovered_scrollbar()) {
            self.restart_scrollbar_fade(previous.node_id, Some(previous.axis));
        }
        self.shell_provider.request_redraw();
        true
    }

    pub fn set_hover_to(&mut self, x: f32, y: f32) -> bool {
        // Record the pointer position in client (unscrolled) coordinates so
        // that `refresh_hover` can re-resolve hover state after layout or
        // scroll changes.
        self.last_client_pointer_position = Some(taffy::Point {
            x: x - self.viewport_scroll().x as f32,
            y: y - self.viewport_scroll().y as f32,
        });

        let (hit, scrollbar) = self.hit_with_scrollbar(x, y);
        let scrollbar_changed = self.update_scrollbar_hover(scrollbar);
        let stepper = if scrollbar.is_none() {
            hit.as_ref().and_then(|hit| self.number_stepper_part(hit))
        } else {
            None
        };
        let stepper_changed = self.set_number_stepper_hover(stepper);

        // Store both the precise layout node that was hit (transient: used for
        // cursor/style queries) and its canonical DOM target (persistent: must
        // not reference layout-generated nodes, whose ids die on box-tree
        // reconstruction).
        let hit_node_id = hit.map(|hit| hit.node_id);
        let hover_node_id = hit_node_id.and_then(|id| self.nearest_non_anonymous_ancestor(id));
        let new_is_text = hit.map(|hit| hit.is_text).unwrap_or(false);

        let hit_changed =
            hit_node_id != self.hover_hit_node_id || new_is_text != self.hover_node_is_text;
        self.hover_hit_node_id = hit_node_id;
        self.hover_node_is_text = new_is_text;

        // Return early if the new node is the same as the already-hovered node
        if hover_node_id == self.hover_node_id {
            if hit_changed || stepper_changed {
                // The canonical target is unchanged (so no restyle is needed)
                // but the precise hit node changed, which can change the cursor
                // (e.g. moving between text and non-text within one element).
                self.shell_provider.set_cursor(self.get_cursor());
            }
            return scrollbar_changed || stepper_changed;
        }

        let old_node_path = self.maybe_node_element_ancestors(self.hover_node_id);
        let new_node_path = self.maybe_node_element_ancestors(hover_node_id);
        let same_count = old_node_path
            .iter()
            .zip(&new_node_path)
            .take_while(|(o, n)| o == n)
            .count();
        for &id in old_node_path.iter().skip(same_count) {
            self.snapshot_node_and(id, ElementState::HOVER, |node| node.unhover());
        }
        for &id in new_node_path.iter().skip(same_count) {
            self.snapshot_node_and(id, ElementState::HOVER, |node| node.hover());
        }

        self.hover_node_id = hover_node_id;

        // Update the cursor
        self.shell_provider.set_cursor(self.get_cursor());

        // Request redraw
        self.shell_provider.request_redraw();

        true
    }

    pub fn clear_hover(&mut self) -> bool {
        // The pointer is no longer over the document, so stop re-resolving
        // hover state against it.
        self.last_client_pointer_position = None;
        self.hover_hit_node_id = None;
        let stepper_changed = self.set_number_stepper_hover(None);

        let Some(hover_node_id) = self.hover_node_id else {
            return stepper_changed;
        };

        let old_node_path = self.maybe_node_element_ancestors(Some(hover_node_id));
        for &id in old_node_path.iter() {
            self.snapshot_node_and(id, ElementState::HOVER, |node| node.unhover());
        }

        self.hover_node_id = None;
        self.hover_node_is_text = false;

        // Update the cursor
        self.shell_provider.set_cursor(self.get_cursor());

        // Request redraw
        self.shell_provider.request_redraw();

        true
    }

    /// Re-resolve hover state against the current layout using the last known
    /// pointer position.
    ///
    /// TODO: synthesizing pointerenter/pointerleave DOM events for
    /// hover changes caused by layout shifts.
    pub fn refresh_hover(&mut self) -> bool {
        let Some(pos) = self.last_client_pointer_position else {
            return false;
        };
        let x = pos.x + self.viewport_scroll().x as f32;
        let y = pos.y + self.viewport_scroll().y as f32;
        self.set_hover_to(x, y)
    }

    pub fn get_hover_node_id(&self) -> Option<NodeId> {
        self.hover_node_id
    }

    pub fn get_mousedown_node_id(&self) -> Option<NodeId> {
        self.mousedown_node_id
    }

    pub fn set_viewport(&mut self, viewport: Viewport) {
        let changes = DeviceChanges::from_viewports(&self.viewport, &viewport);
        self.viewport = viewport;
        self.queue_device_changes(changes);
    }

    /// Returns the current CSS media type used to evaluate `@media` rules.
    pub fn media_type(&self) -> &MediaType {
        &self.media_type
    }

    /// Sets the CSS media type used to evaluate `@media` rules (e.g. `screen` or `print`)
    /// and queues a stylist device rebuild so updated rules apply on the next restyle.
    pub fn set_media_type(&mut self, media_type: MediaType) {
        if self.media_type == media_type {
            return;
        }
        self.media_type = media_type;
        self.queue_device_changes(DeviceChanges::MEDIA_TYPE);
    }

    pub fn viewport(&self) -> &Viewport {
        &self.viewport
    }

    pub fn viewport_mut(&mut self) -> ViewportMut<'_> {
        ViewportMut::new(self)
    }

    pub fn zoom_by(&mut self, increment: f32) {
        *self.viewport_mut().zoom_mut() += increment;
    }

    pub fn zoom_to(&mut self, zoom: f32) {
        *self.viewport_mut().zoom_mut() = zoom;
    }

    pub fn get_viewport(&self) -> Viewport {
        self.viewport.clone()
    }

    /// Returns whether incremental layout is currently enabled for this document.
    ///
    /// Both modes run the same style → damage → box construction → layout
    /// pipeline. In incremental mode only nodes carrying `RestyleDamage` (from
    /// mutations or restyles) are reconstructed and have their layout caches
    /// cleared; in non-incremental mode every node is marked damaged at the
    /// start of each `resolve`, so everything is rebuilt each frame.
    pub fn layout_generation(&self) -> u64 {
        self.layout_generation
    }

    pub fn last_resolve_phases_us(&self) -> [u32; 7] {
        self.last_resolve_phases_us
    }

    pub fn last_stylo_phases_us(&self) -> [u32; 6] {
        self.last_stylo_phases_us
    }

    pub fn is_vertical_writing_mode(&self, node_id: NodeId) -> bool {
        self.nodes.get(node_id).is_some_and(|node| {
            node.primary_styles()
                .is_some_and(|style| style.writing_mode.is_vertical())
        })
    }

    /// Fast struct-field lookup for `border-top-left-radius` (horizontal component in CSS px),
    /// avoiding Stylo CSSOM property-name parsing and string serialization on hot geometry queries.
    pub fn resolved_border_top_left_radius_px(&self, node_id: NodeId, box_width_css: f32) -> f64 {
        let Some(node) = self.nodes.get(node_id) else {
            return 0.0;
        };
        let Some(style) = node.primary_styles() else {
            return 0.0;
        };
        let px = style
            .get_border()
            .border_top_left_radius
            .0
            .width
            .0
            .resolve(style::values::computed::CSSPixelLength::new(
                box_width_css.max(0.0),
            ))
            .px();
        if px.is_finite() && px >= 0.0 {
            f64::from(px)
        } else {
            0.0
        }
    }

    /// Resolves four CSS border-corner radii against `(box_w_css, box_h_css)`, clamped to
    /// `0.5 * min(box_w_css, box_h_css)`. Returns `(max_radius, uniform_circular_radius_opt)`.
    fn resolve_corner_radii_summary(
        corners: [&style::values::computed::BorderCornerRadius; 4],
        box_w_css: f32,
        box_h_css: f32,
    ) -> Option<(f64, Option<f64>)> {
        use style::values::computed::CSSPixelLength;
        let w = CSSPixelLength::new(box_w_css.max(0.0));
        let h = CSSPixelLength::new(box_h_css.max(0.0));
        let max_r = f64::from(box_w_css.min(box_h_css).max(0.0)) * 0.5;
        let mut first: Option<f64> = None;
        let mut uniform = true;
        let mut max_seen = 0.0f64;
        for c in corners {
            let rx = f64::from(c.0.width.0.resolve(w).px());
            let ry = f64::from(c.0.height.0.resolve(h).px());
            if !rx.is_finite() || !ry.is_finite() || rx < 0.0 || ry < 0.0 {
                return None;
            }
            let rx = rx.min(max_r);
            let ry = ry.min(max_r);
            max_seen = max_seen.max(rx).max(ry);
            match first {
                None => {
                    first = Some(rx);
                    if (rx - ry).abs() > 0.01 {
                        uniform = false;
                    }
                }
                Some(f) => {
                    if (rx - f).abs() > 0.01 || (ry - f).abs() > 0.01 {
                        uniform = false;
                    }
                }
            }
        }
        Some((max_seen, uniform.then_some(first.unwrap_or(0.0))))
    }

    /// Returns `Some(clip_radius_css)` when an element's `clip-path` is 100% representable by
    /// (or strictly subsumed by) the promoted canvas layer's border-box uniform rounded-rect SDF
    /// clip (`border-radius`), or `None` when the element must demote to inline painting.
    fn promoted_canvas_clip_path_radius_px(
        node: &Node,
        self_style: &style::properties::ComputedValues,
        box_w_css: f32,
        box_h_css: f32,
    ) -> Option<f64> {
        use style::values::computed::CSSPixelLength;
        use style::values::generics::basic_shape::{
            ClipPath, GenericBasicShape, ShapeBox, ShapeGeometryBox,
        };

        let is_border_box = |geom: &ShapeGeometryBox| {
            matches!(
                geom,
                ShapeGeometryBox::ElementDependent
                    | ShapeGeometryBox::StrokeBox
                    | ShapeGeometryBox::ViewBox
                    | ShapeGeometryBox::ShapeBox(ShapeBox::BorderBox)
            )
        };

        match &self_style.get_svg().clip_path {
            ClipPath::None => Some(0.0),
            ClipPath::Box(geom) if is_border_box(geom) => Some(0.0),
            ClipPath::Shape(basic_shape, geom) if is_border_box(geom) => {
                let GenericBasicShape::Rect(inset_rect) = &**basic_shape else {
                    return None;
                };
                if !box_w_css.is_finite()
                    || !box_h_css.is_finite()
                    || box_w_css <= 0.0
                    || box_h_css <= 0.0
                {
                    return None;
                }
                let w = CSSPixelLength::new(box_w_css);
                let h = CSSPixelLength::new(box_h_css);
                let top = inset_rect.rect.0.resolve(h).px();
                let right = inset_rect.rect.1.resolve(w).px();
                let bottom = inset_rect.rect.2.resolve(h).px();
                let left = inset_rect.rect.3.resolve(w).px();
                if !top.is_finite()
                    || !right.is_finite()
                    || !bottom.is_finite()
                    || !left.is_finite()
                    || top > 0.01
                    || right > 0.01
                    || bottom > 0.01
                    || left > 0.01
                {
                    return None;
                }
                let (clip_max_r, clip_uniform_r) = Self::resolve_corner_radii_summary(
                    [
                        &inset_rect.round.top_left,
                        &inset_rect.round.top_right,
                        &inset_rect.round.bottom_right,
                        &inset_rect.round.bottom_left,
                    ],
                    box_w_css,
                    box_h_css,
                )?;
                let border = self_style.get_border();
                let (_, border_uniform_r) = Self::resolve_corner_radii_summary(
                    [
                        &border.border_top_left_radius,
                        &border.border_top_right_radius,
                        &border.border_bottom_right_radius,
                        &border.border_bottom_left_radius,
                    ],
                    box_w_css,
                    box_h_css,
                )?;
                let _ = node;
                if let Some(r_border) = border_uniform_r {
                    if clip_max_r <= r_border + 0.01 {
                        Some(r_border)
                    } else {
                        clip_uniform_r.map(|r_clip| r_border.max(r_clip))
                    }
                } else if clip_max_r <= 0.01 {
                    Some(0.0)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    /// Resolves the effective uniform corner radius (in CSS px) for a promoted `<canvas>` layer,
    /// combining `border-radius` with any compatible zero-inset `clip-path: inset(0 round ...)`.
    pub fn resolved_promoted_canvas_radius_px(
        &self,
        node_id: NodeId,
        box_w_css: f32,
        box_h_css: f32,
    ) -> f64 {
        let base = self.resolved_border_top_left_radius_px(node_id, box_w_css);
        let Some(node) = self.nodes.get(node_id) else {
            return base;
        };
        let Some(style) = node.primary_styles() else {
            return base;
        };
        match Self::promoted_canvas_clip_path_radius_px(node, &style, box_w_css, box_h_css) {
            Some(clip_r) => base.max(clip_r),
            None => base,
        }
    }

    /// Classify whether a `<canvas>` element is hidden, must be painted inline in CSS
    /// painter's order, or may safely be promoted to an independent GPU layer drawn behind
    /// the UI overlay.
    pub fn canvas_promotion_state(&self, node_id: NodeId) -> CanvasPromotionState {
        use style::computed_values::mix_blend_mode::T as MixBlendMode;
        use style::computed_values::visibility::T as Visibility;
        use style::values::computed::image::Image as StyloImage;
        use style::values::generics::basic_shape::ClipPath;

        let Some(node) = self.nodes.get(node_id) else {
            return CanvasPromotionState::Hidden;
        };
        if !node.has_boxes() {
            return CanvasPromotionState::Hidden;
        }
        let Some(self_style) = node.primary_styles() else {
            return CanvasPromotionState::Hidden;
        };
        if self_style.clone_visibility() != Visibility::Visible {
            return CanvasPromotionState::Hidden;
        }
        let self_effects = self_style.get_effects();
        if self_effects.opacity <= 0.0 {
            return CanvasPromotionState::Hidden;
        }
        let self_box = self_style.get_box();
        let has_self_transform = !self_box.transform.0.is_empty()
            || !matches!(
                self_box.translate,
                style::values::generics::transform::GenericTranslate::None
            )
            || !matches!(
                self_box.scale,
                style::values::generics::transform::GenericScale::None
            )
            || !matches!(
                self_box.rotate,
                style::values::generics::transform::GenericRotate::None
            );
        let layout_size = node.final_layout().size;
        let clip_path_incompatible = Self::promoted_canvas_clip_path_radius_px(
            node,
            &self_style,
            layout_size.width,
            layout_size.height,
        )
        .is_none();
        if self_effects.opacity < 1.0
            || self_effects.mix_blend_mode != MixBlendMode::Normal
            || !self_effects.filter.0.is_empty()
            || !self_effects.backdrop_filter.0.is_empty()
            || clip_path_incompatible
            || has_self_transform
        {
            return CanvasPromotionState::Inline;
        }

        let mut current = node.flat_parent();
        while let Some(ancestor_id) = current {
            let ancestor = &self.nodes[ancestor_id];
            if let Some(style) = ancestor.primary_styles() {
                let effects = style.get_effects();
                if effects.opacity <= 0.0 {
                    return CanvasPromotionState::Hidden;
                }
                if effects.opacity < 1.0
                    || effects.mix_blend_mode != MixBlendMode::Normal
                    || !effects.filter.0.is_empty()
                    || !effects.backdrop_filter.0.is_empty()
                    || !matches!(style.get_svg().clip_path, ClipPath::None)
                {
                    return CanvasPromotionState::Inline;
                }
                let bg = style.get_background();
                let current_color = style.clone_color();
                let bg_color = bg.background_color.resolve_to_absolute(&current_color);
                if bg_color.alpha > 0.0
                    || bg
                        .background_image
                        .0
                        .iter()
                        .any(|img| !matches!(img, StyloImage::None))
                {
                    return CanvasPromotionState::Inline;
                }
            }
            current = ancestor.flat_parent();
        }

        CanvasPromotionState::Promotable
    }

    pub fn bump_paint_version_ancestors(&mut self, mut node_id: NodeId) {
        self.paint_generation = self.paint_generation.wrapping_add(1).max(1);
        let paint_gen = self.paint_generation;
        let mut steps = 0usize;
        while steps < 512 {
            steps += 1;
            let Some(node) = self.nodes.get_mut(node_id) else {
                break;
            };
            node.paint_version = paint_gen;
            let next = node.parent.or_else(|| node.shadow_host_id());
            let Some(parent_id) = next else {
                break;
            };
            node_id = parent_id;
        }
    }

    /// Stamps `geometry_version` along all DOM/layout/containing-block ancestor chains of
    /// `node_id` so `Node::paint_bounds` and `HoistedPaintChild::position` only recompute on
    /// ancestors whose geometry actually changed.
    pub(crate) fn bump_geometry_version_ancestors(&mut self, node_id: NodeId) {
        self.geometry_version_gen = self.geometry_version_gen.wrapping_add(1).max(1);
        let geom_gen = self.geometry_version_gen;
        let mut stack: smallvec::SmallVec<[NodeId; 8]> = smallvec::smallvec![node_id];
        let mut steps = 0usize;
        while let Some(id) = stack.pop() {
            if steps >= 512 {
                break;
            }
            steps += 1;
            let Some(node) = self.nodes.get_mut(id) else {
                continue;
            };
            if node.geometry_version == geom_gen {
                continue;
            }
            node.geometry_version = geom_gen;
            let dom_parent = node.parent.or_else(|| node.shadow_host_id());
            let layout_parent = node.layout_parent.get();
            let oof_cb = node.oof_containing_block.get();
            if let Some(p) = dom_parent {
                stack.push(p);
            }
            if let Some(lp) = layout_parent {
                if Some(lp) != dom_parent {
                    stack.push(lp);
                }
            }
            if let Some(cb) = oof_cb {
                if Some(cb) != dom_parent && Some(cb) != layout_parent {
                    stack.push(cb);
                }
            }
        }
    }

    pub fn incremental_layout(&self) -> bool {
        self.incremental_layout
    }

    /// Enables or disables incremental layout for this document.
    ///
    /// Disabling it does not switch to a separate code path: all nodes are
    /// simply treated as damaged on every `resolve` (see [`Self::incremental_layout`]).
    pub fn set_incremental_layout(&mut self, enabled: bool) {
        self.incremental_layout = enabled;
    }

    pub fn devtools(&self) -> &DevtoolSettings {
        &self.devtool_settings
    }

    pub fn devtools_mut(&mut self) -> &mut DevtoolSettings {
        &mut self.devtool_settings
    }

    pub fn subdoc(&self, node_id: NodeId) -> Option<&dyn Document> {
        self.get_node(node_id)
            .and_then(|node| node.element_data())
            .and_then(|el| el.sub_doc_data())
    }

    pub fn subdoc_mut(&mut self, node_id: NodeId) -> Option<&mut dyn Document> {
        self.get_node_mut(node_id)
            .and_then(|node| node.element_data_mut())
            .and_then(|el| el.sub_doc_data_mut())
    }

    pub fn is_animating(&self) -> bool {
        self.has_active_animations || self.clock_drives_paint()
    }

    /// Returns `true` only when `node_id` and its ENTIRE flattened descendant subtree
    /// (including shadow trees and `::before`/`::after` pseudo-elements) are resolved with
    /// non-`visible` CSS `visibility`, AND all active animations/transitions on `node_id`
    /// mutate strictly non-layout visual/transform properties (never `visibility` or box size).
    ///
    /// Crucially preserves CSS `visibility: hidden` parent + `visibility: visible` descendant
    /// semantics: if ANY descendant has `visibility: visible` (or unresolved style), this
    /// returns `false` so parent and child animations never miss a single frame.
    pub(crate) fn is_animation_target_effectively_invisible(
        &self,
        node_id: NodeId,
        set: &style::animation::ElementAnimationSet,
    ) -> bool {
        use style::animation::AnimationState;
        use style::computed_values::visibility::T as StyloVisibility;
        use style::properties::{LonghandId, PropertyDeclarationId};

        fn is_pure_visual_prop(id: PropertyDeclarationId<'_>) -> bool {
            let PropertyDeclarationId::Longhand(lh) = id else {
                return false;
            };
            matches!(
                lh,
                LonghandId::Opacity
                    | LonghandId::Transform
                    | LonghandId::Translate
                    | LonghandId::Rotate
                    | LonghandId::Scale
                    | LonghandId::TransformOrigin
                    | LonghandId::Color
                    | LonghandId::BackgroundColor
                    | LonghandId::BorderTopColor
                    | LonghandId::BorderRightColor
                    | LonghandId::BorderBottomColor
                    | LonghandId::BorderLeftColor
                    | LonghandId::OutlineColor
                    | LonghandId::Filter
                    | LonghandId::BackdropFilter
                    | LonghandId::BoxShadow
                    | LonghandId::TextShadow
            )
        }

        let Some(root_node) = self.nodes.get(node_id) else {
            return false;
        };
        let Some(root_style) = root_node.primary_styles() else {
            return false;
        };
        if root_style.clone_display().is_none()
            || root_style.clone_visibility() == StyloVisibility::Visible
        {
            return false;
        }

        for anim in &set.animations {
            if anim.state != AnimationState::Canceled
                && !anim.properties_changed().iter().all(is_pure_visual_prop)
            {
                return false;
            }
        }
        for trans in &set.transitions {
            if trans.state != AnimationState::Canceled
                && !is_pure_visual_prop(trans.property_animation.property_id())
            {
                return false;
            }
        }

        let mut stack: smallvec::SmallVec<[NodeId; 16]> = smallvec::SmallVec::new();
        let enqueue_subnodes =
            |n: &crate::Node, stk: &mut smallvec::SmallVec<[NodeId; 16]>| {
                if let Some(pe) = n.before() {
                    stk.push(pe);
                }
                if let Some(pe) = n.after() {
                    stk.push(pe);
                }
                if let Some(sr) = n.shadow_root_id() {
                    stk.push(sr);
                }
                for &cid in &n.children {
                    stk.push(cid);
                }
            };
        enqueue_subnodes(root_node, &mut stack);

        while let Some(cid) = stack.pop() {
            let Some(child) = self.nodes.get(cid) else {
                continue;
            };
            if child.is_element() || child.is_anonymous() {
                let Some(st) = child.primary_styles() else {
                    if child.is_element() {
                        return false;
                    }
                    enqueue_subnodes(child, &mut stack);
                    continue;
                };
                if st.clone_display().is_none() {
                    continue;
                }
                if st.clone_visibility() == StyloVisibility::Visible {
                    return false;
                }
            }
            enqueue_subnodes(child, &mut stack);
        }

        true
    }

    /// Returns the earliest timestamp (in seconds) at which any active animation, transition,
    /// or clock-driven paint source requires a resolve tick, or `None` when completely idle.
    pub fn next_animation_wake_secs(&self, now: f64) -> Option<f64> {
        if !self.initial_layout_done || self.clock_drives_paint() {
            return Some(now);
        }
        if !self.has_active_animations {
            return None;
        }
        let sets = self.animations.sets.read();
        let mut earliest: Option<f64> = None;
        let mut consider = |t: f64| {
            earliest = Some(match earliest {
                Some(cur) => cur.min(t),
                None => t,
            });
        };
        for (key, set) in sets.iter() {
            if !set.needs_animation_ticks() {
                continue;
            }
            let node_id = NodeId::from_u64(key.node.id() as u64);
            let in_doc = self
                .nodes
                .get(node_id)
                .is_some_and(|node| node.flags.is_in_document());
            if !in_doc {
                continue;
            }
            if key.pseudo_element.is_none()
                && self.is_animation_target_effectively_invisible(node_id, set)
            {
                if let Some(end) = set.finite_end_wake_time() {
                    consider(end.max(now));
                }
                continue;
            }
            if let Some(wake) = set.next_wake_time(now) {
                consider(wake);
            }
        }
        earliest
    }

    /// Whether the document requires an immediate clock tick at `now` (in seconds).
    #[inline]
    pub fn needs_clock_tick_at(&self, now: f64) -> bool {
        self.next_animation_wake_secs(now)
            .is_some_and(|wake| wake <= now)
    }

    /// Returns true if `node_id` currently owns an active CSS `@keyframes` animation or transition.
    pub fn has_active_node_animation(&self, node_id: NodeId) -> bool {
        if !self.has_active_animations {
            return false;
        }
        let Some(node) = self.nodes.get(node_id) else {
            return false;
        };
        let key = style::animation::AnimationSetKey::new(style::dom::TNode::opaque(&node), None);
        self.animations.has_active_animations(&key) || self.animations.has_active_transitions(&key)
    }

    /// Returns true if `node_id` has an active non-zero scroll offset tracked by the document.
    pub fn is_active_scroll_container(&self, node_id: NodeId) -> bool {
        self.scrolled_nodes.contains(&node_id)
    }

    pub(crate) fn clock_drives_paint(&self) -> bool {
        self.has_canvas
            || self.subdoc_is_animating
            || self.scroll_animation != ScrollAnimationState::None
            || self.scrollbars_animating()
            || self.has_animating_widgets()
    }

    fn has_animating_widgets(&self) -> bool {
        #[cfg(feature = "custom-widget")]
        return self.custom_widget_nodes.iter().any(|&node_id| {
            self.nodes[node_id]
                .element_data()
                .and_then(|el| el.custom_widget_data())
                .is_some_and(|data| data.widget.requires_redraw())
        });
        #[cfg(not(feature = "custom-widget"))]
        false
    }

    /// Record pending [`DeviceChanges`] and request a redraw so that they are
    /// flushed (via [`Self::flush_pending_device_changes`]) on the next resolve.
    pub(crate) fn queue_device_changes(&mut self, changes: DeviceChanges) {
        if changes.is_empty() {
            return;
        }
        self.pending_device_changes |= changes;
        self.shell_provider.request_redraw();
    }

    /// Apply any pending device changes to the stylist, coalescing all changes
    /// since the last flush into a single device rebuild.
    pub(crate) fn flush_pending_device_changes(&mut self) {
        let changes = std::mem::take(&mut self.pending_device_changes);
        if changes.is_empty() {
            return;
        }
        self.initial_layout_done = false;

        self.set_stylist_device(make_device(
            &self.viewport,
            self.media_type.clone(),
            self.font_ctx.clone(),
            self.scripting_enabled(),
        ));
        self.scroll_viewport_by(0.0, 0.0); // Clamp scroll offset

        // Text is shaped at a specific scale factor, so cached inline layouts
        // must be invalidated when the scale changes.
        if changes.contains(DeviceChanges::SCALE) {
            self.invalidate_inline_contexts();
            // Transforms and overflow bounds are also cached in device pixels,
            // even for replaced/empty boxes with unchanged CSS layout.
            for (_, node) in self.nodes.iter_mut() {
                if node.flags.contains(NodeFlags::IS_IN_DOCUMENT) {
                    node.insert_damage(style::selector_parser::RestyleDamage::RECALCULATE_OVERFLOW);
                }
            }
        }

        // Color scheme and safe-area values can affect the cascade without
        // changing any media query result.
        if changes.intersects(DeviceChanges::COLOR_SCHEME | DeviceChanges::SAFE_AREA) {
            if let Some(root_id) = self.try_root_element().map(|el| el.id) {
                self.nodes[root_id].set_restyle_hint(RestyleHint::recascade_subtree());
            }
        }
    }

    /// Update the device and reset the stylist to process the new size
    pub fn set_stylist_device(&mut self, device: Device) {
        self.invalidate_shadow_styles();
        // Seed the new device with the root element's current style and font-relative
        // unit state (used to resolve rem/rlh/rex/rch/rcap/ric units). Stylo only
        // updates this state when the root element's style *changes* during a restyle,
        // so a freshly-built device would otherwise resolve these units against the
        // default font-size (16px) until the root's font-size next changes.
        let root_styles = self
            .try_root_element()
            .and_then(|root| root.primary_styles());
        if let Some(root_style) = root_styles.as_deref() {
            device.set_root_style(root_style);

            let font = root_style.get_font();
            let font_size = font.clone_font_size().computed_size();
            device.set_root_font_size(root_style.effective_zoom.unzoom(font_size.px()));

            let line_height = device
                .calc_line_height(font, root_style.writing_mode, None)
                .0;
            device.set_root_line_height(root_style.effective_zoom.unzoom(line_height.px()));
        }
        drop(root_styles);

        let old_device = self.stylist.device();
        let viewport_size_changed = old_device.au_viewport_size() != device.au_viewport_size();
        let styles_use_viewport_units = old_device.used_viewport_size();
        device.inherit_viewport_size_usage(old_device);

        let origins = {
            let guard = &self.guard;
            let guards = StylesheetGuards {
                author: &guard.read(),
                ua_or_user: &guard.read(),
            };
            self.stylist.set_device(device, &guards)
        };

        // Only fully invalidate element styles when the media query results of
        // some origin actually changed. `force_stylesheet_origins_dirty` fully
        // invalidates styles even when `origins` is empty, which would force a
        // full restyle on every viewport resize.
        if !origins.is_empty() {
            self.stylist.force_stylesheet_origins_dirty(origins);
        }

        // Styles that resolve viewport units (vw/vh/etc) still need recomputing
        // when the viewport size changes, even if no media query results
        // changed. Invalidate just the elements whose styles use viewport
        // units (tracked via per-element computed value flags).
        if viewport_size_changed && styles_use_viewport_units {
            if self
                .stylist
                .get_custom_property_initial_values_flags()
                .intersects(ComputedValueFlags::USES_VIEWPORT_UNITS)
            {
                self.stylist.rebuild_initial_values_for_custom_properties();
            }
            if let Some(root) = self.try_root_element() {
                style::invalidation::viewport_units::invalidate(root);
            }
        }
    }

    /// Desktop number controls reveal the buttons on hover or focus. On
    /// devices without hover, the buttons are available before the first tap.
    pub fn number_stepper_visible(&self, node: &Node) -> bool {
        use style::servo::media_features::PointerCapabilities;
        node.is_hovered()
            || node.is_focussed()
            || !self
                .stylist
                .device()
                .primary_pointer_capabilities()
                .contains(PointerCapabilities::HOVER)
    }

    /// Signed step for a point in either half of a number input's painted control.
    pub fn number_stepper_part(&self, hit: &HitResult) -> Option<(NodeId, i32)> {
        let node = self.get_node(hit.node_id)?;
        let rect = node.number_stepper_rect()?;
        let point = kurbo::Point::new(f64::from(hit.x), f64::from(hit.y));
        rect.contains(point)
            .then(|| (node.id, if point.y < rect.center().y { 1 } else { -1 }))
    }

    pub fn set_number_stepper_hover(&mut self, part: Option<(NodeId, i32)>) -> bool {
        if self.hovered_number_stepper == part {
            return false;
        }
        self.hovered_number_stepper = part;
        self.shell_provider.request_redraw();
        true
    }

    /// The hovered direction and whether that same direction is held down.
    pub fn number_stepper_feedback(&self, id: NodeId) -> Option<(i32, bool)> {
        let hovered = self.hovered_number_stepper.filter(|&(node, _)| node == id)?;
        Some((hovered.1, self.pressed_number_stepper == Some(hovered)))
    }

    /// Resolve the element's used scheme using the same device as CSS system colors.
    pub fn style_uses_dark_color_scheme(&self, style: &style::properties::ComputedValues) -> bool {
        self.stylist
            .device()
            .is_dark_color_scheme(style.get_inherited_ui().color_scheme.bits)
    }

    pub fn stylist_device(&mut self) -> &Device {
        self.flush_pending_device_changes();
        self.stylist.device()
    }

    pub fn get_cursor(&self) -> Option<CursorIcon> {
        // Prefer the precise hit node: `cursor` and `user-select` may be set on
        // a pseudo-element or resolved on an anonymous box, and text hits carry
        // is_text via the hit node. Fall back to the canonical hover node if
        // the hit node has been removed (it is transient across resolves).
        let node_id = self
            .hover_hit_node_id
            .filter(|&id| self.nodes.contains_key(id))
            .or(self.get_hover_node_id())?;
        let node = &self.nodes[node_id];

        if let Some(subdoc) = node.subdoc().map(|doc| doc.inner()) {
            let sub_has_hover = subdoc
                .hover_hit_node_id
                .is_some_and(|id| subdoc.nodes.contains_key(id))
                || subdoc.get_hover_node_id().is_some();
            if sub_has_hover {
                return subdoc.get_cursor();
            }
            // When the sub-document has no active hover node yet, fall through to the
            // iframe element's own CSS `cursor` instead of returning `None` (which signals
            // `cursor: none` and hides the host cursor).
        }

        let style = node.primary_styles()?;
        let user_select = style.clone_user_select();
        let keyword = style.clone_cursor().keyword;

        if self.number_stepper_feedback(node_id).is_some() && node.number_stepper_rect().is_some() {
            return Some(CursorIcon::Pointer);
        }

        // Return cursor from style if it is non-auto
        if keyword != CursorKind::Auto {
            return stylo_to_cursor_icon(keyword);
        }

        // Return text cursor for text inputs
        if node
            .element_data()
            .is_some_and(|e| e.text_input_data().is_some())
        {
            return Some(CursorIcon::Text);
        }

        // Use "pointer" cursor if any ancestor is a link
        let mut maybe_node = Some(node);
        while let Some(node) = maybe_node {
            if node.is_link() {
                return Some(CursorIcon::Pointer);
            }

            maybe_node = node.layout_parent.get().map(|node_id| node.with(node_id));
        }

        // Return text cursor for text nodes
        if self.hover_node_is_text {
            return Some(match user_select {
                UserSelect::Text | UserSelect::All | UserSelect::Auto | UserSelect::Contain => {
                    CursorIcon::Text
                }
                UserSelect::None => CursorIcon::Default,
            });
        }

        // Else fallback to default cursor
        Some(CursorIcon::Default)
    }

    pub fn viewport_scroll(&self) -> crate::Point<f64> {
        self.nodes.viewport_scroll()
    }

    pub fn set_viewport_scroll(&mut self, scroll: crate::Point<f64>) {
        self.nodes.set_viewport_scroll(scroll);
    }

    /// Find the node targeted by a URL fragment (the `#...` part of a URL).
    ///
    /// Per the HTML spec, this is the element whose `id` matches the fragment, falling
    /// back to the first `<a>` element whose `name` attribute matches.
    pub fn get_fragment_target(&self, fragment: &str) -> Option<NodeId> {
        if let Some(node_id) = self.get_element_by_id(fragment) {
            return Some(node_id);
        }

        // Fall back to a named anchor: `<a name="...">`
        self.nodes.iter().find_map(|(id, node)| {
            let el = node.element_data()?;
            (el.name.local == local_name!("a") && el.attr(local_name!("name")) == Some(fragment))
                .then_some(id)
        })
    }

    /// `node_id`'s document-relative position and unrounded (sub-pixel) layout in physical
    /// coordinates, for CSSOM geometry APIs such as `getBoundingClientRect`.
    #[cfg(not(feature = "writing-mode"))]
    pub(crate) fn physical_unrounded_geometry(
        &self,
        node_id: NodeId,
    ) -> (crate::util::Point<f32>, taffy::Layout) {
        let mut pos = crate::util::Point { x: 0.0, y: 0.0 };
        let mut current = Some(node_id);
        while let Some(id) = current {
            let node = &self.nodes[id];
            pos.x += node.unrounded_layout().location.x;
            pos.y += node.unrounded_layout().location.y;
            // A scrolling box moves its contents, never its own border box.
            if id != node_id {
                pos.x -= node.scroll_offset().x as f32;
                pos.y -= node.scroll_offset().y as f32;
            }
            if node.is_viewport_fixed() {
                pos.x += self.viewport_scroll().x as f32;
                pos.y += self.viewport_scroll().y as f32;
            }
            current = node.containing_block();
        }
        (pos, *self.nodes[node_id].unrounded_layout())
    }

    /// Computes the size and position of the `Node` relative to the viewport
    pub fn get_client_bounding_rect(&self, node_id: NodeId) -> Option<BoundingRect> {
        self.get_client_bounding_rect_in(node_id, None)
    }

    /// Border bounds in viewport CSS pixels, or in an ancestor's padding-box
    /// coordinates. The latter omits that ancestor's transform: its scroll
    /// offsets and client dimensions are local CSS values, not screen distances.
    pub(crate) fn get_client_bounding_rect_in(
        &self,
        node_id: NodeId,
        ancestor: Option<NodeId>,
    ) -> Option<BoundingRect> {
        if !self.get_node(node_id)?.has_boxes() {
            return Some(BoundingRect::default());
        }
        // Inline `<svg>` descendants (`<path>`, `<circle>`, `<rect>`, `<use>`, etc.)
        // have no Taffy layout boxes of their own; resolve their client rect from
        // the enclosing `<svg>`'s parsed `usvg::Tree`.
        #[cfg(feature = "svg")]
        if let Some(rect) = self.inline_svg_descendant_client_rect(node_id, ancestor) {
            return Some(rect);
        }
        // Non-atomic inline elements have no layout box of their own: return
        // the union of their per-line-box fragment rects.
        if let Some(rects) = self.inline_fragment_rects(node_id) {
            return rects
                .map(|rect| self.transform_client_rect(node_id, rect, ancestor))
                .reduce(BoundingRect::union);
        }

        let (pos, layout) = self.physical_unrounded_geometry(node_id);
        let size = layout.size;

        Some(self.transform_client_rect(
            node_id,
            BoundingRect {
                x: snap_to_layout_unit(pos.x as f64 - self.viewport_scroll().x),
                y: snap_to_layout_unit(pos.y as f64 - self.viewport_scroll().y),
                width: snap_to_layout_unit(size.width as f64),
                height: snap_to_layout_unit(size.height as f64),
            },
            ancestor,
        ))
    }

    /// Resolve a viewport (or ancestor-relative) bounding rect for an inline
    /// `<svg>` descendant element from its enclosing `<svg>`'s `usvg::Tree`.
    #[cfg(feature = "svg")]
    fn inline_svg_descendant_client_rect(
        &self,
        node_id: NodeId,
        ancestor: Option<NodeId>,
    ) -> Option<BoundingRect> {
        let node = self.get_node(node_id)?;
        let is_svg_descendant = node.element_data().is_some_and(|el| {
            el.name.ns == markup5ever::ns!(svg) && el.name.local != local_name!("svg")
        });
        if !is_svg_descendant {
            return None;
        }
        let mut cursor = node.parent;
        let mut svg_id = None;
        while let Some(pid) = cursor {
            let parent = self.get_node(pid)?;
            if parent.data.is_element_with_tag_name(&local_name!("svg")) {
                svg_id = Some(pid);
                break;
            }
            cursor = parent.parent;
        }
        let svg_id = svg_id?;
        let svg_node = self.get_node(svg_id)?;
        if !svg_node.has_boxes() {
            return None;
        }
        let svg_data = svg_node
            .element_data()
            .filter(|el| el.content_image.is_none())
            .and_then(|el| el.svg_image_data())?;
        let local =
            crate::node::svg_hit::inline_svg_child_local_bounds(svg_node, svg_data, node_id)?;
        let (svg_pos, _) = self.physical_unrounded_geometry(svg_id);
        let scroll = self.viewport_scroll();
        Some(self.transform_client_rect(
            svg_id,
            BoundingRect {
                x: snap_to_layout_unit(svg_pos.x as f64 + local.x0 - scroll.x),
                y: snap_to_layout_unit(svg_pos.y as f64 + local.y0 - scroll.y),
                width: snap_to_layout_unit(local.width()),
                height: snap_to_layout_unit(local.height()),
            },
            ancestor,
        ))
    }

    /// Apply the same resolved transforms as painting/hit testing. Offset geometry
    /// remains untransformed; only CSSOM client rectangles use this projection.
    fn transform_client_rect(
        &self,
        node_id: NodeId,
        rect: BoundingRect,
        ancestor: Option<NodeId>,
    ) -> BoundingRect {
        let transform = self.client_transform(node_id, ancestor);
        let bounds = transform.transform_rect_bbox(kurbo::Rect::new(
            rect.x,
            rect.y,
            rect.x + rect.width,
            rect.y + rect.height,
        ));
        let origin = ancestor.map_or((0.0, 0.0), |ancestor| {
            let (position, layout) = self.physical_unrounded_geometry(ancestor);
            (
                f64::from(position.x + layout.border.left) - self.viewport_scroll().x,
                f64::from(position.y + layout.border.top) - self.viewport_scroll().y,
            )
        });
        BoundingRect {
            x: bounds.x0 - origin.0,
            y: bounds.y0 - origin.1,
            width: bounds.width(),
            height: bounds.height(),
        }
    }

    fn client_transform(&self, node_id: NodeId, ancestor: Option<NodeId>) -> kurbo::Affine {
        let mut transform = kurbo::Affine::IDENTITY;
        let mut current = Some(node_id);
        let scale = self.viewport().scale_f64();
        while let Some(id) = current {
            if Some(id) == ancestor {
                break;
            }
            let node = &self.nodes[id];
            if let Some(local) = node.transform().as_deref() {
                let [a, b, c, d, x, y] = local.as_coeffs();
                let local = kurbo::Affine::new([a, b, c, d, x / scale, y / scale]);
                let (position, _) = self.physical_unrounded_geometry(id);
                let origin = kurbo::Affine::translate((
                    position.x as f64 - self.viewport_scroll().x,
                    position.y as f64 - self.viewport_scroll().y,
                ));
                transform = origin * local * origin.inverse() * transform;
            }
            current = node
                .containing_block()
                .or(node.parent)
                .or(node.shadow_host_id());
        }
        transform
    }

    /// Project a viewport CSS point into an element's untransformed border box.
    pub fn viewport_to_local_point(&self, id: NodeId, x: f64, y: f64) -> Option<kurbo::Point> {
        if !self.get_node(id)?.has_boxes() {
            return None;
        }
        let (position, _) = self.physical_unrounded_geometry(id);
        let origin = kurbo::Point::new(
            f64::from(position.x) - self.viewport_scroll().x,
            f64::from(position.y) - self.viewport_scroll().y,
        );
        let local = self.client_transform(id, None).inverse() * kurbo::Point::new(x, y);
        local.is_finite().then_some((local - origin).to_point())
    }

    /// CSSOM View's `offsetLeft`/`offsetTop`/`offsetWidth`/`offsetHeight` as a single rect:
    /// the node's border box, positioned relative to the padding edge of its `offsetParent`
    /// (or to the initial containing block when the `offsetParent` is a non-positioned
    /// `body`, or there is none).
    ///
    /// Nodes with their own layout box use that box directly. Non-atomic inline elements
    /// have no layout box: they use the bounding box of their per-line-box fragments, and
    /// their `offsetParent` is resolved from the containing inline root.
    pub fn offset_rect(&self, node_id: NodeId) -> Option<BoundingRect> {
        let node = self.get_node(node_id)?;
        if !node.has_boxes() {
            return Some(BoundingRect::default());
        }

        // Nodes with their own layout box: use it directly
        let Some(rects) = self.inline_fragment_rects(node_id) else {
            let pos = node.offset_top_left();
            let size = node.unrounded_layout().size;
            #[cfg(feature = "writing-mode")]
            let size = match node.containing_block() {
                Some(parent) if self.nodes[parent].layout_data().writing_mode.is_vertical() => {
                    size.transpose()
                }
                _ => size,
            };
            return Some(BoundingRect {
                x: pos.x as f64,
                y: pos.y as f64,
                width: size.width as f64,
                height: size.height as f64,
            });
        };

        // Union the per-line-box fragments into a single bounding box
        let bounds = rects.reduce(BoundingRect::union)?;

        // Fragment rects are viewport-relative; convert to document-relative
        let scroll = self.viewport_scroll();
        let mut x = bounds.x + scroll.x;
        let mut y = bounds.y + scroll.y;

        // Resolve the offsetParent from the inline root (the root itself if it is positioned)
        let inline_root = node.inline_root_ancestor()?;
        let offset_parent = if inline_root.is_offset_parent() {
            Some(inline_root)
        } else {
            inline_root.offset_parent()
        };
        // Make the position relative to the offsetParent's padding edge
        if let Some(parent) = offset_parent.filter(|parent| !parent.is_static_body()) {
            let (parent_pos, parent_layout) = self.physical_unrounded_geometry(parent.id);
            let border = parent_layout.border;
            x -= (parent_pos.x + border.left) as f64;
            y -= (parent_pos.y + border.top) as f64;
        }

        Some(BoundingRect {
            x,
            y,
            width: bounds.width,
            height: bounds.height,
        })
    }

    /// Computes the sizes and positions of the `Node`'s box fragments relative to the
    /// viewport (CSSOM `getClientRects()` semantics). Nodes with their own layout box
    /// return a single rect. Non-atomic inline elements (which are laid out as style
    /// spans within an inline root's text layout) return one rect per line box.
    pub fn node_client_rects(&self, node_id: NodeId) -> Vec<BoundingRect> {
        if !self.get_node(node_id).is_some_and(|node| node.has_boxes()) {
            return Vec::new();
        }
        match self.inline_fragment_rects(node_id) {
            Some(rects) => rects
                .map(|rect| self.transform_client_rect(node_id, rect, None))
                .collect(),
            None => self.get_client_bounding_rect(node_id).into_iter().collect(),
        }
    }

    /// Computes per-line-box fragment rects for a non-atomic inline element by walking
    /// the containing inline root's text layout. Returns `None` for nodes that have
    /// their own layout box (which should use `get_client_bounding_rect` instead).
    pub fn inline_fragment_rects(
        &self,
        node_id: NodeId,
    ) -> Option<impl Iterator<Item = BoundingRect> + '_> {
        let node = self.get_node(node_id)?;

        // Only non-atomic inline elements lack their own layout box: they are
        // flattened into the containing inline root's text layout as style spans.
        let fragments = node.inline_fragment_boxes()?;
        let inline_root = node.inline_root_ancestor()?;

        // Fragment boxes are relative to the inline root's border box.
        let (root_pos, _) = self.physical_unrounded_geometry(inline_root.id);
        let origin_x = root_pos.x as f64 - self.viewport_scroll().x;
        let origin_y = root_pos.y as f64 - self.viewport_scroll().y;

        Some(fragments.map(move |rect| BoundingRect {
            x: snap_to_layout_unit(origin_x + rect.left as f64),
            y: snap_to_layout_unit(origin_y + rect.top as f64),
            width: snap_to_layout_unit((rect.right - rect.left) as f64),
            height: snap_to_layout_unit((rect.bottom - rect.top) as f64),
        }))
    }

    /// The first element in tree order with the given tag name. The root element and
    /// its children are checked first as a fast path before a full tree search, making
    /// this suitable for the `documentElement`/`head`/`body` document accessors.
    pub fn find_element_by_tag_name(&self, tag: &LocalName) -> Option<&Node> {
        let root = self.try_root_element()?;
        if root.data.is_element_with_tag_name(tag) {
            return Some(root);
        }
        root.children
            .iter()
            .copied()
            .find(|child_id| {
                self.get_node(*child_id)
                    .is_some_and(|child| child.data.is_element_with_tag_name(tag))
            })
            .or_else(|| {
                TreeTraverser::new(self)
                    .find(|node_id| self.nodes[*node_id].data.is_element_with_tag_name(tag))
            })
            .map(|node_id| &self.nodes[node_id])
    }

    /// The document's `body` element, as for `document.body`
    pub fn find_body_node(&self) -> Option<&Node> {
        self.find_element_by_tag_name(&local_name!("body"))
    }

    /// The document's `head` element, as for `document.head`
    pub fn find_head_node(&self) -> Option<&Node> {
        self.find_element_by_tag_name(&local_name!("head"))
    }

    /// The document's `title` element
    pub fn find_title_node(&self) -> Option<&Node> {
        self.find_element_by_tag_name(&local_name!("title"))
    }

    /// Read a control value without requiring the element to have a layout box.
    pub fn input_value(&self, node_id: NodeId) -> Option<String> {
        let element = self.get_node(node_id)?.element_data()?;
        if element.is_button_input() {
            return Some(element.attr(local_name!("value")).unwrap_or("").to_string());
        }
        if let Some(value) = self
            .select_value(node_id)
            .or_else(|| self.option_value(node_id))
        {
            return Some(value);
        }
        if let Some(value) = self.get_node(node_id)?.element_data()?.range_value() {
            return Some(value.to_string());
        }
        if self.input_checked(node_id).is_some() {
            return Some(
                self.nodes[node_id]
                    .attr(local_name!("value"))
                    .unwrap_or("on")
                    .to_string(),
            );
        }
        let value = self.input_text(node_id)?;
        Some(
            if self.is_number_input(node_id) && !valid_number_value(&value) {
                String::new()
            } else {
                value
            },
        )
    }

    fn is_number_input(&self, node_id: NodeId) -> bool {
        self.get_node(node_id)
            .and_then(|node| node.element_data())
            .is_some_and(|element| element.normalized_input_type() == Some("number"))
    }

    /// Native editors retain an incomplete draft, while HTML's number value
    /// and badInput state are derived from that one current editor string.
    pub fn input_bad_input(&self, node_id: NodeId) -> bool {
        self.is_number_input(node_id)
            && self
                .input_text(node_id)
                .is_some_and(|text| !text.is_empty() && !valid_number_value(&text))
    }

    pub fn input_text(&self, node_id: NodeId) -> Option<String> {
        let node = self.get_node(node_id)?;
        let element = node.element_data()?;
        let multiline = element.text_input_is_multiline()?;
        Some(match element.text_input_data() {
            Some(input) => input.editor.text().to_string(),
            None if multiline => node.text_content(),
            None => element.attr(local_name!("value")).unwrap_or("").to_string(),
        })
    }

    /// Initialize value state independently of style/layout and DOM attachment.
    pub(crate) fn ensure_text_input(&mut self, node_id: NodeId) -> bool {
        let Some(initial) = self.input_text(node_id) else {
            return false;
        };
        let element = self.nodes[node_id].element_data_mut().unwrap();
        if element.text_input_data().is_none() {
            let mut input =
                crate::node::TextInputData::new(element.text_input_is_multiline().unwrap());
            input.editor.set_text(&initial);
            element.special_data = crate::node::SpecialElementData::TextInput(input);
        }
        true
    }

    /// Set the current value, retaining a distinct default value attribute.
    pub fn set_input_value(&mut self, node_id: NodeId, value: &str) -> bool {
        self.dismiss_validation_message();
        if self.set_select_value(node_id, value) {
            return true;
        }
        if self.option_value(node_id).is_some() {
            self.mutate()
                .set_attribute(node_id, crate::qual_name!("value"), value);
            return true;
        }
        if self
            .get_node(node_id)
            .and_then(|node| node.element_data())
            .and_then(|element| element.range_constraints())
            .is_some()
        {
            let node = &mut self.nodes[node_id];
            node.element_data_mut().unwrap().set_range_value(value);
            node.insert_damage(ALL_DAMAGE);
            node.mark_ancestors_dirty();
            self.shell_provider.request_redraw();
            return true;
        }
        if self.input_checked(node_id).is_some()
            || self
                .get_node(node_id)
                .and_then(|node| node.element_data())
                .is_some_and(|element| element.is_button_input())
        {
            self.mutate()
                .set_attribute(node_id, crate::qual_name!("value"), value);
            return true;
        }
        let value = if self.is_number_input(node_id) && !valid_number_value(value) {
            ""
        } else {
            value
        };
        self.set_input_text(node_id, value)
    }

    /// Accept a native editing draft without applying script value sanitization.
    pub fn set_input_text(&mut self, node_id: NodeId, value: &str) -> bool {
        self.dismiss_validation_message();
        if !self.ensure_text_input(node_id) {
            return false;
        }
        self.with_text_input(node_id, |mut driver| {
            let changed = driver.editor.raw_text() != value;
            driver.editor.set_text(value);
            driver.refresh_layout();
            if changed {
                driver.move_to_text_end();
            }
        });
        let node = &mut self.nodes[node_id];
        node.element_data_mut()
            .unwrap()
            .text_input_data_mut()
            .unwrap()
            .dirty_value = true;
        node.insert_damage(crate::layout::damage::ALL_DAMAGE);
        node.mark_ancestors_dirty();
        self.shell_provider.request_redraw();
        true
    }

    pub fn with_text_input(
        &mut self,
        node_id: NodeId,
        cb: impl FnOnce(PlainEditorDriver<TextBrush>),
    ) {
        let Some(node) = self.nodes.get_mut(node_id) else {
            return;
        };

        if let Some(text_input) = node
            .element_data_mut()
            .and_then(|el| el.text_input_data_mut())
        {
            let mut font_ctx = self.font_ctx.lock().unwrap();
            let layout_ctx = &mut self.layout_ctx;
            let driver = text_input.editor.driver(&mut font_ctx, layout_ctx);
            cb(driver)
        }
    }

    /// Recompute the scroll offset of the text input at `node_id` (if any) so that its caret
    /// remains visible within the input's content box.
    pub(crate) fn clamp_text_input_scroll(&mut self, node_id: NodeId) {
        let Some(node) = self.nodes.get_mut(node_id) else {
            return;
        };

        let viewport = node.text_input_viewport_size();

        let mut non_zero = false;
        if let Some(text_input) = node
            .element_data_mut()
            .and_then(|el| el.text_input_data_mut())
        {
            text_input.clamp_scroll_offset(viewport.width, viewport.height);
            non_zero = text_input.scroll_offset != 0.0;
        }
        if non_zero {
            if !self.scrolled_nodes.contains(&node_id) {
                self.scrolled_nodes.push(node_id);
            }
        } else if !self.scrolled_nodes.is_empty() {
            self.scrolled_nodes.retain(|&id| id != node_id);
        }
    }

    pub(crate) fn compute_has_canvas(&self) -> bool {
        TreeTraverser::new(self).any(|node_id| {
            let node = &self.nodes[node_id];
            let Some(element) = node.element_data() else {
                return false;
            };
            if element.name.local == local_name!("canvas") && element.has_attr(local_name!("src")) {
                return true;
            }

            false
        })
    }

    // Text selection methods

    /// Find the text position (inline_root_id, byte_offset) at a given point.
    /// Uses hit() for proper coordinate transformation, then finds the inline root
    /// and byte offset.
    pub fn find_text_position(&self, x: f32, y: f32) -> Option<(NodeId, usize)> {
        let hit = self.hit(x, y)?;
        let hit_node = self.get_node(hit.node_id)?;
        let inline_root = hit_node.inline_root_ancestor()?;
        let (content_x, content_y) = if hit.is_text {
            (hit.x, hit.y)
        } else if hit.node_id == inline_root.id {
            let layout = inline_root.final_layout();
            (
                hit.x - (layout.padding.left + layout.border.left),
                hit.y - (layout.padding.top + layout.border.top),
            )
        } else {
            let root_pos = inline_root.absolute_position(0.0, 0.0);
            let layout = inline_root.final_layout();
            (
                x - root_pos.x - (layout.padding.left + layout.border.left),
                y - root_pos.y - (layout.padding.top + layout.border.top),
            )
        };
        let byte_offset = inline_root.text_offset_at_point(content_x, content_y)?;
        Some((inline_root.id, byte_offset))
    }

    /// Set the text selection range (creates a new selection from anchor to focus)
    pub fn set_text_selection(
        &mut self,
        anchor_node: NodeId,
        anchor_offset: usize,
        focus_node: NodeId,
        focus_offset: usize,
    ) {
        self.text_selection =
            TextSelection::new(anchor_node, anchor_offset, focus_node, focus_offset);

        // For anonymous blocks, switch to storing parent+sibling_index (stable reference)
        if let (Some(parent), Some(idx)) = self.anonymous_block_location(anchor_node) {
            self.text_selection
                .anchor
                .set_anonymous(parent, idx, anchor_offset);
        }
        if let (Some(parent), Some(idx)) = self.anonymous_block_location(focus_node) {
            self.text_selection
                .focus
                .set_anonymous(parent, idx, focus_offset);
        }
    }

    /// Get the parent ID and sibling index for a node if it's an anonymous block.
    /// Returns (None, None) for non-anonymous blocks.
    fn anonymous_block_location(&self, node_id: NodeId) -> (Option<NodeId>, Option<usize>) {
        let Some(node) = self.get_node(node_id) else {
            return (None, None);
        };

        if !node.is_anonymous() {
            return (None, None);
        }

        let Some(parent_id) = node.parent else {
            return (None, None);
        };

        let Some(parent) = self.get_node(parent_id) else {
            return (Some(parent_id), None);
        };

        let layout_children = parent.layout_children.borrow();
        let Some(children) = layout_children.as_ref() else {
            return (Some(parent_id), None);
        };

        // Find the index of this anonymous block among siblings
        let mut anon_index = 0;
        for &child_id in children.iter() {
            if child_id == node_id {
                return (Some(parent_id), Some(anon_index));
            }
            if self.get_node(child_id).is_some_and(|n| n.is_anonymous()) {
                anon_index += 1;
            }
        }

        (Some(parent_id), None)
    }

    /// Clear the text selection
    pub fn clear_text_selection(&mut self) {
        self.text_selection.clear();
    }

    /// Update the selection focus point (used during mouse drag to extend selection).
    pub fn update_selection_focus(&mut self, focus_node: NodeId, focus_offset: usize) {
        // For anonymous blocks, store parent+sibling_index; otherwise store node directly
        if let (Some(parent), Some(idx)) = self.anonymous_block_location(focus_node) {
            self.text_selection
                .focus
                .set_anonymous(parent, idx, focus_offset);
        } else {
            self.text_selection.set_focus(focus_node, focus_offset);
        }
    }

    /// Extend text selection to the given point. Returns true if selection was updated.
    /// This is a convenience method that combines find_text_position and update_selection_focus.
    pub fn extend_text_selection_to_point(&mut self, x: f32, y: f32) -> bool {
        if !self.text_selection.anchor.is_some() {
            return false;
        }

        if let Some((node, offset)) = self.find_text_position(x, y) {
            self.update_selection_focus(node, offset);
            self.shell_provider.request_redraw();
            true
        } else {
            false
        }
    }

    /// Find the Nth anonymous block under a parent.
    fn find_anonymous_block_by_index(
        &self,
        parent_id: NodeId,
        target_index: usize,
    ) -> Option<NodeId> {
        let parent = self.get_node(parent_id)?;
        let layout_children = parent.layout_children.borrow();
        let children = layout_children.as_ref()?;

        children
            .iter()
            .filter(|&&child_id| self.get_node(child_id).is_some_and(|n| n.is_anonymous()))
            .nth(target_index)
            .copied()
    }

    /// Check if there is an active (non-empty) text selection
    pub fn has_text_selection(&self) -> bool {
        self.text_selection.is_active()
    }

    /// Get the selected text content, supporting selection across multiple inline roots.
    pub fn get_selected_text(&self) -> Option<String> {
        let ranges = self.get_text_selection_ranges();
        if ranges.is_empty() {
            return None;
        }

        let mut result = String::new();
        for (node_id, start, end) in &ranges {
            let node = self.get_node(*node_id)?;
            let element_data = node.element_data()?;
            let inline_layout = element_data.inline_layout_data.as_ref()?;

            if *end > inline_layout.text.len() {
                continue;
            }

            if !result.is_empty() {
                result.push(' ');
            }
            result.push_str(&inline_layout.text[*start..*end]);
        }

        if result.is_empty() {
            None
        } else {
            Some(result)
        }
    }

    /// Get all selection ranges as Vec<(node_id, start_offset, end_offset)>.
    /// Returns empty vec if no selection.
    pub fn get_text_selection_ranges(&self) -> Vec<(NodeId, usize, usize)> {
        let lookup = |parent_id, idx| self.find_anonymous_block_by_index(parent_id, idx);

        let anchor_node = match self.text_selection.anchor.resolve_node_id(lookup) {
            Some(id) => id,
            None => return Vec::new(),
        };
        let focus_node = match self.text_selection.focus.resolve_node_id(lookup) {
            Some(id) => id,
            None => return Vec::new(),
        };

        // Guard against stale selection endpoints: nodes may have been removed from
        // the document (e.g. by script) since the selection was made.
        let node_is_in_doc = |node_id: NodeId| {
            self.nodes
                .get(node_id)
                .is_some_and(|node| node.flags.is_in_document())
        };
        if !node_is_in_doc(anchor_node) || !node_is_in_doc(focus_node) {
            return Vec::new();
        }

        // Single node selection
        if anchor_node == focus_node {
            let start = self
                .text_selection
                .anchor
                .offset
                .min(self.text_selection.focus.offset);
            let end = self
                .text_selection
                .anchor
                .offset
                .max(self.text_selection.focus.offset);

            if start == end {
                return Vec::new();
            }
            return vec![(anchor_node, start, end)];
        }

        // Multi-node selection: collect all inline roots between anchor and focus
        let inline_roots = self.collect_inline_roots_in_range(anchor_node, focus_node);
        if inline_roots.is_empty() {
            return Vec::new();
        }

        // Determine document order using the collected inline_roots order
        // (inline_roots is already in document order from first to last)
        let first_in_roots = inline_roots[0];

        let (first_node, first_offset, last_node, last_offset) =
            if first_in_roots == anchor_node || (first_in_roots != focus_node) {
                // anchor is first (or neither endpoint is in roots, which shouldn't happen)
                (
                    anchor_node,
                    self.text_selection.anchor.offset,
                    focus_node,
                    self.text_selection.focus.offset,
                )
            } else {
                // focus is first
                (
                    focus_node,
                    self.text_selection.focus.offset,
                    anchor_node,
                    self.text_selection.anchor.offset,
                )
            };

        let mut ranges = Vec::with_capacity(inline_roots.len());

        for &node_id in &inline_roots {
            let Some(node) = self.get_node(node_id) else {
                continue;
            };
            let Some(element_data) = node.element_data() else {
                continue;
            };
            let Some(inline_layout) = element_data.inline_layout_data.as_ref() else {
                continue;
            };

            let text_len = inline_layout.text.len();

            if node_id == first_node && node_id == last_node {
                let start = first_offset.min(last_offset);
                let end = first_offset.max(last_offset);
                if start < end && end <= text_len {
                    ranges.push((node_id, start, end));
                }
            } else if node_id == first_node {
                if first_offset < text_len {
                    ranges.push((node_id, first_offset, text_len));
                }
            } else if node_id == last_node {
                if last_offset > 0 && last_offset <= text_len {
                    ranges.push((node_id, 0, last_offset));
                }
            } else if text_len > 0 {
                ranges.push((node_id, 0, text_len));
            }
        }

        ranges
    }
}

/// Compositing eligibility of a `<canvas>` element relative to the UI overlay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CanvasPromotionState {
    /// Not visible (no boxes, `visibility != visible`, or `opacity <= 0`).
    Hidden,
    /// Visible, but CSS painter's order or visual effects (opaque ancestor
    /// background, `opacity < 1`, filter, blend mode, clip-path, or transform)
    /// require painting inline in the UI pass.
    Inline,
    /// Safe to promote to an independent hardware compositing layer behind the UI.
    Promotable,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct BoundingRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl BoundingRect {
    /// The smallest rect containing both `self` and `other`.
    pub fn union(self, other: BoundingRect) -> BoundingRect {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        BoundingRect {
            x,
            y,
            width: (self.x + self.width).max(other.x + other.width) - x,
            height: (self.y + self.height).max(other.y + other.height) - y,
        }
    }
}

/// Snap a CSSOM geometry value to a 1/64px grid (the precision of Blink's `LayoutUnit`).
/// Layout values are accumulated in `f32`, so e.g. seven `55/7`-wide flex items would
/// otherwise end at `55.0000005` and appear to overflow their 55px container.
fn snap_to_layout_unit(value: f64) -> f64 {
    (value * 64.0).round() / 64.0
}

impl AsRef<BaseDocument> for BaseDocument {
    fn as_ref(&self) -> &BaseDocument {
        self
    }
}

impl AsMut<BaseDocument> for BaseDocument {
    fn as_mut(&mut self) -> &mut BaseDocument {
        self
    }
}

/// HTML's valid floating-point-number grammar (not Rust's inf/NaN parser).
pub(crate) fn valid_number_value(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut i = usize::from(bytes.first() == Some(&b'-'));
    let integer_start = i;
    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    let integer = i > integer_start;
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == start {
            return false;
        }
    } else if !integer {
        return false;
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let start = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    i == bytes.len() && value.parse::<f64>().is_ok_and(f64::is_finite)
}

#[cfg(test)]
mod zoom_tests {
    use super::*;
    use blitz_traits::shell::ColorScheme;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct CountingShellProvider {
        redraw_count: AtomicUsize,
    }
    impl ShellProvider for CountingShellProvider {
        fn request_redraw(&self) {
            self.redraw_count.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn zoom_requests_redraw() {
        let shell_provider = Arc::new(CountingShellProvider::default());
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            shell_provider: Some(shell_provider.clone() as _),
            ..Default::default()
        });
        doc.resolve(0.0);

        let base = shell_provider.redraw_count.load(Ordering::SeqCst);
        doc.zoom_by(0.5);
        assert!(shell_provider.redraw_count.load(Ordering::SeqCst) > base);

        let base = shell_provider.redraw_count.load(Ordering::SeqCst);
        doc.zoom_to(1.0);
        assert!(shell_provider.redraw_count.load(Ordering::SeqCst) > base);
    }
}

#[cfg(test)]
mod hover_state_tests {
    use super::*;
    use crate::{Attribute, qual_name};
    use blitz_traits::shell::ColorScheme;

    /// Build `<html><body style="margin:0"><div style="width:300px">some text
    /// <div style="height:50px"></div></div></body></html>` manually (the HTML
    /// parser lives in blitz-html, which would be a circular dev-dependency).
    /// The bare text next to a block sibling gets wrapped in an anonymous
    /// block, which becomes the inline root: text hits report the anonymous
    /// block as the hit node.
    fn make_doc() -> (BaseDocument, NodeId) {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html"), vec![]);
        let body = mutator.create_element(qual_name!("body"), vec![style("margin:0")]);
        let container = mutator.create_element(qual_name!("div"), vec![style("width:300px")]);
        let text = mutator.create_text_node("some text");
        let block = mutator.create_element(qual_name!("div"), vec![style("height:50px")]);
        mutator.append_children(container, &[text, block]);
        mutator.append_children(body, &[container]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);
        (doc, container)
    }

    /// Whether text laid out with a real (non-zero-metric) font. Without the
    /// `system-fonts` feature text measures 0x0 and text hits are impossible,
    /// making these tests vacuous.
    fn text_has_size(doc: &BaseDocument, container: NodeId) -> bool {
        doc.nodes[container].final_layout().size.height > 50.0
    }

    /// Regression test: hovering bare text wrapped in an anonymous block must
    /// report a text cursor. The hit node for such text is the anonymous
    /// inline root itself, while the *stored* hover target is canonicalized to
    /// the containing element — the cursor must be derived from the precise
    /// hit node, not the canonical target.
    #[test]
    fn hovering_text_in_anonymous_block_reports_text_cursor() {
        let (mut doc, container) = make_doc();
        if !text_has_size(&doc, container) {
            eprintln!("skipping: no usable font (text measures 0x0)");
            return;
        }

        doc.set_hover_to(5.0, 8.0);
        assert!(doc.hover_node_is_text, "expected a text hit");
        let hit_id = doc.hover_hit_node_id.expect("expected a hit node");
        assert!(
            doc.nodes[hit_id].is_anonymous(),
            "expected the hit node to be the anonymous inline root"
        );
        assert_eq!(
            doc.get_hover_node_id(),
            Some(container),
            "expected the stored hover target to be the containing element"
        );
        assert_eq!(doc.get_cursor(), Some(CursorIcon::Text));
    }

    /// Hovering the empty region of the anonymous block (right of the text) is
    /// not a text hit: default cursor, same canonical hover target.
    #[test]
    fn hovering_anonymous_block_whitespace_reports_default_cursor() {
        let (mut doc, container) = make_doc();
        if !text_has_size(&doc, container) {
            eprintln!("skipping: no usable font (text measures 0x0)");
            return;
        }

        doc.set_hover_to(250.0, 8.0);
        assert!(!doc.hover_node_is_text);
        assert_eq!(doc.get_hover_node_id(), Some(container));
        assert_eq!(doc.get_cursor(), Some(CursorIcon::Default));
    }

    /// Regression test: points inside an inline-root container's top/bottom
    /// padding or below the last line must hit the container itself (`is_text:
    /// false`), not an inline child `<span>` (Parley's `Cluster::from_point_exact`
    /// clamps out-of-range `y` to the first/last line).
    #[test]
    fn inline_hit_test_respects_vertical_padding_and_font_box() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(qual_name!("body", html), vec![style("margin:0")]);
        let container = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:300px;padding:16px 12px;height:80px;font-size:12px")],
        );
        let big = mutator.create_element(qual_name!("span", html), vec![style("font-size:32px")]);
        let big_text = mutator.create_text_node("Big");
        let small = mutator.create_element(qual_name!("span", html), vec![style("font-size:12px")]);
        let small_text = mutator.create_text_node("small");
        mutator.append_children(big, &[big_text]);
        mutator.append_children(small, &[small_text]);
        mutator.append_children(container, &[big, small]);
        mutator.append_children(body, &[container]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);

        let small_rects = doc.node_client_rects(small);
        let Some(small_rect) = small_rects.first().copied() else {
            eprintln!("skipping: no usable font (span has no rects)");
            return;
        };
        if small_rect.width <= 0.0 {
            eprintln!("skipping: no usable font (span width is 0)");
            return;
        }

        // Top padding (y = 8.0 < padding-top 16.0) above `big`: must hit container, not `big`.
        let top_pad_hit = doc.hit(20.0, 8.0).expect("expected hit in top padding");
        assert_eq!(top_pad_hit.node_id, container);
        assert!(!top_pad_hit.is_text);

        // Empty space below the text (y = 95.0 inside container's box): must hit container.
        let bottom_hit = doc.hit(20.0, 95.0).expect("expected hit below text");
        assert_eq!(bottom_hit.node_id, container);
        assert!(!bottom_hit.is_text);

        // Upper area of the 32px line box directly above the 12px `small` span:
        // must hit container, not `small`.
        let small_mid_x = (small_rect.x + small_rect.width * 0.5) as f32;
        let above_small_hit = doc
            .hit(small_mid_x, 18.0)
            .expect("expected hit above small span");
        assert_eq!(above_small_hit.node_id, container);
        assert!(!above_small_hit.is_text);

        // Near the bottom of the line box where `small`'s glyphs sit: must hit `small`.
        let on_small_y = (small_rect.y + small_rect.height - 6.0) as f32;
        let on_small_hit = doc
            .hit(small_mid_x, on_small_y)
            .expect("expected hit on small span");
        assert_eq!(on_small_hit.node_id, small);
        assert!(on_small_hit.is_text);
    }

    /// CSS Backgrounds & Borders Level 3 §5.3: points outside a box's rounded
    /// border edge must not hit that element and must fall through to its parent.
    #[test]
    fn border_radius_excludes_clipped_corner_from_hit_test() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(qual_name!("body", html), vec![style("margin:0")]);
        let parent = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:200px;height:200px")],
        );
        let circle = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:100px;height:100px;border-radius:50%")],
        );
        mutator.append_children(parent, &[circle]);
        mutator.append_children(body, &[parent]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);

        // Top-left corner (5, 5) lies outside the r=50 circle: falls through to parent.
        let corner = doc.hit(5.0, 5.0).expect("expected hit at corner");
        assert_eq!(corner.node_id, parent);

        // Center (50, 50) and interior (20, 20) lie inside the circle.
        assert_eq!(doc.hit(50.0, 50.0).unwrap().node_id, circle);
        assert_eq!(doc.hit(20.0, 20.0).unwrap().node_id, circle);
    }

    /// CSS Backgrounds & Borders Level 3 §5.3: `overflow: hidden` with
    /// `border-radius` clips descendant hit testing to the rounded padding box.
    #[test]
    fn overflow_hidden_with_border_radius_clips_descendant_hit_test() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(qual_name!("body", html), vec![style("margin:0")]);
        let parent = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:200px;height:200px")],
        );
        let clip_box = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:100px;height:100px;border-radius:50%;overflow:hidden")],
        );
        let child = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:100px;height:100px")],
        );
        mutator.append_children(clip_box, &[child]);
        mutator.append_children(parent, &[clip_box]);
        mutator.append_children(body, &[parent]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);

        // Clipped corner (5, 5) must not hit `child` or `clip_box`; falls through to `parent`.
        assert_eq!(doc.hit(5.0, 5.0).unwrap().node_id, parent);
        // Interior (50, 50) hits `child`.
        assert_eq!(doc.hit(50.0, 50.0).unwrap().node_id, child);
    }

    /// CSS Lists Level 3 §3.2: an outside `::marker` box belongs to its `<li>`
    /// for hit testing, so clicking the outside marker hits the `<li>` rather
    /// than falling through to the parent `<ol>`/`<ul>`.
    #[test]
    fn outside_list_marker_hits_list_item() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(qual_name!("body", html), vec![style("margin:0")]);
        let ol = mutator.create_element(
            qual_name!("ol", html),
            vec![style("margin:0;padding-left:40px")],
        );
        let li = mutator.create_element(qual_name!("li", html), vec![]);
        let text = mutator.create_text_node("First item");
        mutator.append_children(li, &[text]);
        mutator.append_children(ol, &[li]);
        mutator.append_children(body, &[ol]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);

        let marker_rect = doc.nodes[li]
            .outside_list_marker_rect()
            .expect("expected outside list marker rect");
        let li_pos = doc.nodes[li].absolute_position(0.0, 0.0);
        let hit_x = li_pos.x + ((marker_rect.x0 + marker_rect.x1) * 0.5) as f32;
        let hit_y = li_pos.y + ((marker_rect.y0 + marker_rect.y1) * 0.5) as f32;
        assert!(hit_x < li_pos.x, "marker center must be left of li border box");

        let hit = doc.hit(hit_x, hit_y).expect("expected hit on outside marker");
        assert_eq!(hit.node_id, li);
    }

    /// Regression test: in-flow inline-box children (such as `<input type="radio">`
    /// and `<input type="checkbox">`) inside a padded/bordered inline-root container
    /// already have border-box-relative `layout.location`. `Node::hit_inner` must
    /// not subtract `padding + border` before recursing into `paint_children`,
    /// otherwise hit testing shifts inline-box children by `+(padding + border)`.
    #[test]
    fn padded_inline_root_hits_inline_box_children_without_offset() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        let root_id = doc.root_node().id;
        let attr = |name: crate::QualName, value: &str| Attribute {
            name,
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(
            qual_name!("body", html),
            vec![attr(qual_name!("style"), "margin:0")],
        );
        let card = mutator.create_element(
            qual_name!("div", html),
            vec![attr(
                qual_name!("style"),
                "width:240px;padding:12px 16px;border:4px solid #000;box-sizing:border-box;",
            )],
        );
        let radio = mutator.create_element(
            qual_name!("input", html),
            vec![attr(qual_name!("type"), "radio")],
        );
        let label = mutator.create_text_node(" Choice ");
        let checkbox = mutator.create_element(
            qual_name!("input", html),
            vec![attr(qual_name!("type"), "checkbox")],
        );
        let trailing = mutator.create_text_node(" End");
        mutator.append_children(card, &[radio, label, checkbox, trailing]);
        mutator.append_children(body, &[card]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);

        let radio_rect = doc
            .get_client_bounding_rect(radio)
            .expect("radio rect should exist");
        let checkbox_rect = doc
            .get_client_bounding_rect(checkbox)
            .expect("checkbox rect should exist");

        // Center of radio must hit radio (not card).
        let rx = (radio_rect.x + radio_rect.width * 0.5) as f32;
        let ry = (radio_rect.y + radio_rect.height * 0.5) as f32;
        let radio_hit = doc.hit(rx, ry).expect("expected hit on radio center");
        assert_eq!(radio_hit.node_id, radio);

        // Center of checkbox must hit checkbox.
        let cx = (checkbox_rect.x + checkbox_rect.width * 0.5) as f32;
        let cy = (checkbox_rect.y + checkbox_rect.height * 0.5) as f32;
        let checkbox_hit = doc.hit(cx, cy).expect("expected hit on checkbox center");
        assert_eq!(checkbox_hit.node_id, checkbox);

        // Point shifted by +(padding + border) = (+20, +16) from radio center must NOT hit radio.
        let shifted = doc.hit(rx + 20.0, ry + 16.0);
        assert_ne!(shifted.map(|h| h.node_id), Some(radio));

        // Text selection / find_text_position must still resolve on both text and card whitespace.
        let text_mid_x = ((radio_rect.x + radio_rect.width + checkbox_rect.x) * 0.5) as f32;
        let text_pos = doc.find_text_position(text_mid_x, ry);
        assert_eq!(text_pos.map(|(id, _)| id), Some(card));
        let ws_pos = doc.find_text_position(210.0, ry);
        assert_eq!(ws_pos.map(|(id, _)| id), Some(card));
    }
}

#[cfg(test)]
mod hover_invalidation_tests {
    use super::*;
    use crate::{Attribute, QualName, qual_name};
    use blitz_traits::shell::ColorScheme;

    /// Build `<html><body style="margin:0"><div style="width:300px;height:100px">
    /// <span>text</span></div></body></html>` with a `div:hover` rule.
    fn make_doc() -> (BaseDocument, NodeId, NodeId) {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(
            "div:hover { background-color: rgb(255, 0, 0); } div:hover span { color: rgb(0, 255, 0); }",
        );
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html", html), vec![]);
        let body = mutator.create_element(qual_name!("body", html), vec![style("margin:0")]);
        let div = mutator.create_element(
            qual_name!("div", html),
            vec![style("width:300px;height:100px")],
        );
        let span = mutator.create_element(qual_name!("span", html), vec![]);
        let text = mutator.create_text_node("some text");
        mutator.append_children(span, &[text]);
        mutator.append_children(div, &[span]);
        mutator.append_children(body, &[div]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);
        (doc, div, span)
    }

    fn bg_color(doc: &BaseDocument, id: NodeId) -> String {
        format!(
            "{:?}",
            doc.nodes[id]
                .primary_styles()
                .unwrap()
                .get_background()
                .background_color
        )
    }

    fn text_color(doc: &BaseDocument, id: NodeId) -> String {
        format!(
            "{:?}",
            doc.nodes[id].primary_styles().unwrap().clone_color()
        )
    }

    #[test]
    fn hover_styles_apply_and_clear() {
        let (mut doc, div, span) = make_doc();
        let initial_bg = bg_color(&doc, div);
        let initial_color = text_color(&doc, span);

        // Hover the div
        doc.set_hover_to(10.0, 10.0);
        assert!(doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        let hovered_bg = bg_color(&doc, div);
        let hovered_color = text_color(&doc, span);
        assert_ne!(initial_bg, hovered_bg, "hover should change div background");
        assert_ne!(
            initial_color, hovered_color,
            "hover should change span color"
        );

        // Move the pointer off the div (below it, over the body)
        doc.set_hover_to(10.0, 200.0);
        assert!(!doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        assert_eq!(
            bg_color(&doc, div),
            initial_bg,
            "unhover should restore div background"
        );
        assert_eq!(
            text_color(&doc, span),
            initial_color,
            "unhover should restore span color"
        );
    }

    /// Mimics BBC's headline hover pattern: `a:link:hover .headline` with the
    /// headline several levels below the anchor.
    #[test]
    fn ancestor_hover_with_link_state_updates_descendant() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(
            ".promo:link:hover .headline, .promo:visited:hover .headline { color: rgb(184, 0, 0); text-decoration-line: underline; }",
        );
        let root_id = doc.root_node().id;
        let attr = |name: QualName, value: &str| Attribute {
            name,
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html"), vec![]);
        let body = mutator.create_element(
            qual_name!("body"),
            vec![attr(qual_name!("style"), "margin:0")],
        );
        let a = mutator.create_element(
            qual_name!("a"),
            vec![
                attr(qual_name!("href"), "https://example.com"),
                attr(qual_name!("class"), "promo"),
                attr(
                    qual_name!("style"),
                    "display:block;width:300px;height:100px",
                ),
            ],
        );
        let p = mutator.create_element(qual_name!("p"), vec![]);
        let span = mutator.create_element(
            qual_name!("span"),
            vec![attr(qual_name!("class"), "headline")],
        );
        let text = mutator.create_text_node("Headline text");
        mutator.append_children(span, &[text]);
        mutator.append_children(p, &[span]);
        mutator.append_children(a, &[p]);
        mutator.append_children(body, &[a]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);
        let initial_color = text_color(&doc, span);

        doc.set_hover_to(10.0, 10.0);
        assert!(doc.nodes[a].is_hovered());
        doc.resolve(0.0);
        let hovered_color = text_color(&doc, span);
        assert_ne!(
            initial_color, hovered_color,
            "hovering the anchor should change the headline color"
        );

        doc.set_hover_to(10.0, 200.0);
        assert!(!doc.nodes[a].is_hovered());
        doc.resolve(0.0);
        assert_eq!(
            text_color(&doc, span),
            initial_color,
            "unhovering the anchor should restore the headline color"
        );
    }

    /// Toggling a checkbox must invalidate `:checked`-dependent styles.
    #[test]
    fn checkbox_toggle_updates_checked_styles() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(
            "input:checked { color: rgb(184, 0, 0); } input:checked + label { color: rgb(0, 184, 0); }",
        );
        let root_id = doc.root_node().id;
        let attr = |name: QualName, value: &str| Attribute {
            name,
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html"), vec![]);
        let body = mutator.create_element(
            qual_name!("body"),
            vec![attr(qual_name!("style"), "margin:0")],
        );
        let input = mutator.create_element(
            qual_name!("input"),
            vec![attr(qual_name!("type"), "checkbox")],
        );
        let label = mutator.create_element(qual_name!("label"), vec![]);
        let text = mutator.create_text_node("label text");
        mutator.append_children(label, &[text]);
        mutator.append_children(body, &[input, label]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);
        let initial_input_color = text_color(&doc, input);
        let initial_label_color = text_color(&doc, label);

        // Toggle the checkbox on (as the click handler does)
        doc.snapshot_node_and(input, ElementState::CHECKED, |node| {
            if let Some(el) = node.element_data_mut() {
                BaseDocument::toggle_checkbox(el);
            }
            node.mark_ancestors_dirty();
        });
        doc.resolve(0.0);
        assert_ne!(
            text_color(&doc, input),
            initial_input_color,
            "checking should change the input color"
        );
        assert_ne!(
            text_color(&doc, label),
            initial_label_color,
            "checking should change the sibling label color"
        );

        // Toggle the checkbox back off
        doc.snapshot_node_and(input, ElementState::CHECKED, |node| {
            if let Some(el) = node.element_data_mut() {
                BaseDocument::toggle_checkbox(el);
            }
            node.mark_ancestors_dirty();
        });
        doc.resolve(0.0);
        assert_eq!(
            text_color(&doc, input),
            initial_input_color,
            "unchecking should restore the input color"
        );
        assert_eq!(
            text_color(&doc, label),
            initial_label_color,
            "unchecking should restore the sibling label color"
        );
    }

    /// A repaint-only style change to an existing `::before` pseudo-element
    /// (no box construction damage) must be flushed to the pseudo-element's
    /// anonymous node during the style traversal.
    #[test]
    fn hover_updates_existing_pseudo_element_style() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(
            "div::before { content: \"x\"; color: rgb(1, 2, 3); } \
             div:hover::before { color: rgb(0, 0, 255); }",
        );
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html"), vec![]);
        let body = mutator.create_element(qual_name!("body"), vec![style("margin:0")]);
        let div = mutator.create_element(
            qual_name!("div"),
            vec![style("display:block;width:300px;height:100px")],
        );
        let text = mutator.create_text_node("some text");
        mutator.append_children(div, &[text]);
        mutator.append_children(body, &[div]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        doc.resolve(0.0);
        let before = doc.nodes[div].before().expect("::before node should exist");
        let initial_color = text_color(&doc, before);

        doc.set_hover_to(10.0, 10.0);
        assert!(doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        assert_ne!(
            text_color(&doc, before),
            initial_color,
            "hover should change the ::before color"
        );

        doc.set_hover_to(10.0, 200.0);
        assert!(!doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        assert_eq!(
            text_color(&doc, before),
            initial_color,
            "unhover should restore the ::before color"
        );
    }

    /// Background-image layers must be flushed to the node's dedicated image
    /// storage when its style changes (queued during the style traversal),
    /// now that image flushing no longer runs on every node in the flush pass.
    #[test]
    fn hover_updates_background_image_layers() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(
            "div { background-image: url(\"https://example.com/a.png\"); } \
             div:hover { background-image: url(\"https://example.com/b.png\"); }",
        );
        let root_id = doc.root_node().id;
        let style = |value: &str| Attribute {
            name: qual_name!("style"),
            value: value.to_string(),
        };

        let mut mutator = doc.mutate();
        let html = mutator.create_element(qual_name!("html"), vec![]);
        let body = mutator.create_element(qual_name!("body"), vec![style("margin:0")]);
        let div = mutator.create_element(
            qual_name!("div"),
            vec![style("display:block;width:300px;height:100px")],
        );
        mutator.append_children(body, &[div]);
        mutator.append_children(html, &[body]);
        mutator.append_children(root_id, &[html]);
        drop(mutator);

        let background_image_url = |doc: &BaseDocument, id: NodeId| -> Option<String> {
            let elem = doc.nodes[id].data.downcast_element().unwrap();
            elem.background_images
                .first()
                .and_then(|img| img.as_ref())
                .map(|img| img.url.as_str().to_string())
        };

        doc.resolve(0.0);
        assert_eq!(
            background_image_url(&doc, div).as_deref(),
            Some("https://example.com/a.png"),
            "initial resolve should flush the background image"
        );

        doc.set_hover_to(10.0, 10.0);
        assert!(doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        assert_eq!(
            background_image_url(&doc, div).as_deref(),
            Some("https://example.com/b.png"),
            "hover should flush the changed background image"
        );

        doc.set_hover_to(10.0, 200.0);
        assert!(!doc.nodes[div].is_hovered());
        doc.resolve(0.0);
        assert_eq!(
            background_image_url(&doc, div).as_deref(),
            Some("https://example.com/a.png"),
            "unhover should flush the restored background image"
        );
    }
}

/// Expand a CSS `@font-face` `font-weight` descriptor (`weight`, optional
/// `weight_max`) into the `FontWeight` stops to register with `fontique`.
///
/// For a single weight (`weight_max` is `None` or `<= min`), returns that
/// single stop. For a range (`min < max`), returns `min`, every standard CSS
/// 100-step weight strictly inside `(min, max)`, and `max`, so `fontique`
/// matches every requested weight in `[min, max]` without truncating to `min`
/// or spuriously synthesizing faux-bold (`requested > face.weight + 200`).
fn font_weight_stops(
    weight: Option<f32>,
    weight_max: Option<f32>,
) -> Vec<Option<parley::fontique::FontWeight>> {
    let Some(min) = weight else {
        return vec![None];
    };
    let max = weight_max.unwrap_or(min).max(min);
    if (max - min).abs() < f32::EPSILON {
        return vec![Some(parley::fontique::FontWeight::new(min))];
    }
    let mut stops = Vec::with_capacity(11);
    stops.push(Some(parley::fontique::FontWeight::new(min)));
    for step in [100.0_f32, 200.0, 300.0, 400.0, 500.0, 600.0, 700.0, 800.0, 900.0] {
        if step > min + f32::EPSILON && step < max - f32::EPSILON {
            stops.push(Some(parley::fontique::FontWeight::new(step)));
        }
    }
    stops.push(Some(parley::fontique::FontWeight::new(max)));
    stops
}

/// Apply W3C CSS Fonts Level 5 §4.11 `@font-face` metric overrides
/// (`ascent-override`, `descent-override`, `line-gap-override`) directly to
/// an OpenType/TrueType SFNT font's `hhea` and `OS/2` tables so every
/// downstream text/metrics consumer (Parley, Swash, Skrifa, Fontique)
/// computes identical line-box metrics to CSS browsers.
fn apply_sfnt_metric_overrides(
    bytes: &[u8],
    overrides: &crate::net::FontFaceOverrides,
) -> Option<Vec<u8>> {
    if bytes.len() < 12 {
        return None;
    }
    let sfnt_tag = &bytes[0..4];
    if !matches!(sfnt_tag, b"\x00\x01\x00\x00" | b"OTTO" | b"true" | b"typ1") {
        return None;
    }
    let num_tables = u16::from_be_bytes([bytes[4], bytes[5]]) as usize;
    let dir_end = 12usize.checked_add(num_tables.checked_mul(16)?)?;
    if dir_end > bytes.len() {
        return None;
    }

    let mut head_loc: Option<(usize, usize, usize)> = None;
    let mut hhea_loc: Option<(usize, usize, usize)> = None;
    let mut os2_loc: Option<(usize, usize, usize)> = None;

    for i in 0..num_tables {
        let rec = 12 + i * 16;
        let tag = &bytes[rec..rec + 4];
        let offset = u32::from_be_bytes(bytes[rec + 8..rec + 12].try_into().ok()?) as usize;
        let length = u32::from_be_bytes(bytes[rec + 12..rec + 16].try_into().ok()?) as usize;
        let end = offset.checked_add(length)?;
        if end > bytes.len() {
            return None;
        }
        match tag {
            b"head" if length >= 54 => head_loc = Some((rec, offset, length)),
            b"hhea" if length >= 36 => hhea_loc = Some((rec, offset, length)),
            b"OS/2" if length >= 78 => os2_loc = Some((rec, offset, length)),
            _ => {}
        }
    }

    let (head_rec, head_off, head_len) = head_loc?;
    let upem = u16::from_be_bytes([bytes[head_off + 18], bytes[head_off + 19]]);
    if !(16..=16384).contains(&upem) {
        return None;
    }
    if hhea_loc.is_none() && os2_loc.is_none() {
        return None;
    }

    let scale_i16 = |pct: f32| -> i16 {
        (pct * f32::from(upem))
            .round()
            .clamp(0.0, f32::from(i16::MAX)) as i16
    };
    let ascent = overrides.ascent_override.map(scale_i16);
    let descent_mag = overrides.descent_override.map(scale_i16);
    let line_gap = overrides.line_gap_override.map(scale_i16);

    let mut out = bytes.to_vec();

    let sfnt_checksum = |slice: &[u8]| -> u32 {
        let mut sum = 0u32;
        let mut chunks = slice.chunks_exact(4);
        for c in &mut chunks {
            sum = sum.wrapping_add(u32::from_be_bytes([c[0], c[1], c[2], c[3]]));
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            let mut tail = [0u8; 4];
            tail[..rem.len()].copy_from_slice(rem);
            sum = sum.wrapping_add(u32::from_be_bytes(tail));
        }
        sum
    };

    if let Some((rec, off, len)) = hhea_loc {
        if let Some(a) = ascent {
            out[off + 4..off + 6].copy_from_slice(&a.to_be_bytes());
        }
        if let Some(d) = descent_mag {
            out[off + 6..off + 8].copy_from_slice(&(-d).to_be_bytes());
        }
        if let Some(g) = line_gap {
            out[off + 8..off + 10].copy_from_slice(&g.to_be_bytes());
        }
        let csum = sfnt_checksum(&out[off..off + len]);
        out[rec + 4..rec + 8].copy_from_slice(&csum.to_be_bytes());
    }

    if let Some((rec, off, len)) = os2_loc {
        if let Some(a) = ascent {
            out[off + 68..off + 70].copy_from_slice(&a.to_be_bytes());
            out[off + 74..off + 76].copy_from_slice(&(a.max(0) as u16).to_be_bytes());
        }
        if let Some(d) = descent_mag {
            out[off + 70..off + 72].copy_from_slice(&(-d).to_be_bytes());
            out[off + 76..off + 78].copy_from_slice(&(d.max(0) as u16).to_be_bytes());
        }
        if let Some(g) = line_gap {
            out[off + 72..off + 74].copy_from_slice(&g.to_be_bytes());
        }
        let csum = sfnt_checksum(&out[off..off + len]);
        out[rec + 4..rec + 8].copy_from_slice(&csum.to_be_bytes());
    }

    // Recompute `head` table checksum (with `checkSumAdjustment` zeroed) and the
    // whole-font `head.checkSumAdjustment` per OpenType 1.9 so strict font loaders
    // accept the patched SFNT container.
    out[head_off + 8..head_off + 12].copy_from_slice(&0u32.to_be_bytes());
    let head_csum = sfnt_checksum(&out[head_off..head_off + head_len]);
    out[head_rec + 4..head_rec + 8].copy_from_slice(&head_csum.to_be_bytes());
    let whole_csum = sfnt_checksum(&out);
    let adjustment = 0xB1B0_AFBAu32.wrapping_sub(whole_csum);
    out[head_off + 8..head_off + 12].copy_from_slice(&adjustment.to_be_bytes());

    Some(out)
}

/// Normalize a font lookup name for PostScript / full-name matching by folding
/// ASCII case and stripping spaces, hyphens, and underscores.
fn normalize_font_lookup_name(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Extract a single standalone SFNT font from either a single-face SFNT buffer
/// or an OpenType 1.9 TrueType Collection (`ttcf`) at `face_index`.
fn extract_sfnt_face(data: &[u8], face_index: u32) -> Option<Vec<u8>> {
    if data.len() < 12 {
        return None;
    }
    if &data[0..4] != b"ttcf" {
        return (face_index == 0).then(|| data.to_vec());
    }
    let num_fonts = u32::from_be_bytes([data[8], data[9], data[10], data[11]]);
    if face_index >= num_fonts {
        return None;
    }
    let off_pos = 12usize.checked_add((face_index as usize).checked_mul(4)?)?;
    if off_pos.checked_add(4)? > data.len() {
        return None;
    }
    let dir_off = u32::from_be_bytes(data[off_pos..off_pos + 4].try_into().ok()?) as usize;
    if dir_off.checked_add(12)? > data.len() {
        return None;
    }
    let num_tables = u16::from_be_bytes([data[dir_off + 4], data[dir_off + 5]]) as usize;
    let records_end = dir_off
        .checked_add(12)?
        .checked_add(num_tables.checked_mul(16)?)?;
    if records_end > data.len() {
        return None;
    }

    let header_len = 12 + num_tables * 16;
    let mut total_size = header_len;
    let mut tables = Vec::with_capacity(num_tables);
    for j in 0..num_tables {
        let rec = dir_off + 12 + j * 16;
        let src_off = u32::from_be_bytes(data[rec + 8..rec + 12].try_into().ok()?) as usize;
        let src_len = u32::from_be_bytes(data[rec + 12..rec + 16].try_into().ok()?) as usize;
        let src_end = src_off.checked_add(src_len)?;
        if src_end > data.len() {
            return None;
        }
        let padded = (src_len + 3) & !3;
        total_size = total_size.checked_add(padded)?;
        tables.push((rec, src_off, src_len));
    }

    let mut out = Vec::with_capacity(total_size);
    out.extend_from_slice(&data[dir_off..dir_off + 12]);
    out.resize(header_len, 0);

    for (j, (rec, src_off, src_len)) in tables.into_iter().enumerate() {
        let dst_off = out.len() as u32;
        let dst_rec = 12 + j * 16;
        out[dst_rec..dst_rec + 8].copy_from_slice(&data[rec..rec + 8]);
        out[dst_rec + 8..dst_rec + 12].copy_from_slice(&dst_off.to_be_bytes());
        out[dst_rec + 12..dst_rec + 16].copy_from_slice(&(src_len as u32).to_be_bytes());
        out.extend_from_slice(&data[src_off..src_off + src_len]);
        while out.len() % 4 != 0 {
            out.push(0);
        }
    }
    Some(out)
}

/// Resolve the first matching `@font-face` `src: local(<name>)` candidate
/// (W3C CSS Fonts 4 §4.3) from `font_ctx` by matching OpenType `FULL_NAME` or
/// `POSTSCRIPT_NAME` (plus regular-face `FAMILY_NAME` fallback) within candidate
/// families whose names match or prefix the requested local face name.
fn find_local_font_bytes(
    font_ctx: &mut parley::FontContext,
    local_names: &[String],
) -> Option<Vec<u8>> {
    use skrifa::MetadataProvider as _;
    use skrifa::string::StringId;

    for raw_name in local_names {
        let query = raw_name.trim();
        if query.is_empty() {
            continue;
        }
        let query_norm = normalize_font_lookup_name(query);
        if query_norm.is_empty() {
            continue;
        }

        // Collect candidate family IDs without scanning every font file on disk:
        // exact family match first, then families whose name (or normalized name)
        // is a prefix of the requested full/PostScript name (e.g. "PingFang SC" ->
        // "PingFang SC Semibold" / "PingFangSC-Semibold").
        let mut candidates = Vec::new();
        if let Some(exact_id) = font_ctx.collection.family_id(query) {
            candidates.push(exact_id);
        }
        let matching_prefix_names: Vec<String> = font_ctx
            .collection
            .family_names()
            .filter(|fam| {
                let fam_norm = normalize_font_lookup_name(fam);
                !fam_norm.is_empty()
                    && (query_norm.starts_with(&fam_norm) || fam_norm.starts_with(&query_norm))
            })
            .map(str::to_string)
            .collect();
        for fam in matching_prefix_names {
            if let Some(fid) = font_ctx.collection.family_id(&fam)
                && !candidates.contains(&fid)
            {
                candidates.push(fid);
            }
        }

        for fid in candidates {
            let Some(family) = font_ctx.collection.family(fid) else {
                continue;
            };
            let single_face = family.fonts().len() == 1;
            let mut family_fallback: Option<Vec<u8>> = None;
            for font_info in family.fonts() {
                let Some(blob) = font_info.load(Some(&mut font_ctx.source_cache)) else {
                    continue;
                };
                let Ok(font_ref) = skrifa::FontRef::from_index(blob.as_ref(), font_info.index())
                else {
                    continue;
                };
                let matches_id = |id: StringId| -> bool {
                    font_ref.localized_strings(id).any(|s| {
                        let s_str: String = s.chars().collect();
                        s_str.eq_ignore_ascii_case(query)
                            || normalize_font_lookup_name(&s_str) == query_norm
                    })
                };
                if matches_id(StringId::FULL_NAME) || matches_id(StringId::POSTSCRIPT_NAME) {
                    if let Some(bytes) = extract_sfnt_face(blob.as_ref(), font_info.index()) {
                        return Some(bytes);
                    }
                } else if family_fallback.is_none()
                    && (single_face
                        || (font_info.style() == parley::fontique::FontStyle::Normal
                            && (font_info.weight().value() - 400.0).abs() < 1.0))
                    && (matches_id(StringId::FAMILY_NAME)
                        || matches_id(StringId::TYPOGRAPHIC_FAMILY_NAME)
                        || family.name().eq_ignore_ascii_case(query))
                {
                    family_fallback = extract_sfnt_face(blob.as_ref(), font_info.index());
                }
            }
            if let Some(bytes) = family_fallback {
                return Some(bytes);
            }
        }
    }
    None
}

#[cfg(test)]
mod font_face_override_tests {
    use super::*;
    use crate::net::{FontFaceOverrides, Resource, ResourceLoadResponse};

    #[test]
    fn supplied_font_context_retains_builtin_marker_font() {
        let font_ctx =
            crate::build_single_font_ctx(include_bytes!("../tests/fonts/dejavu-sans-ascii.ttf"));
        let document = BaseDocument::new(DocumentConfig {
            font_ctx: Some(font_ctx),
            ..Default::default()
        });
        let mut font_ctx = document.font_ctx.lock().unwrap();
        assert!(font_ctx.collection.family_id("Bullet").is_some());
        assert!(font_ctx.collection.family_id("DejaVu Sans").is_some());
    }

    /// Regression-pin for the `@font-face` descriptor-honouring fix.
    ///
    /// The bug was that `Resource::Font` carried only the raw font bytes,
    /// so `load_resource` registered fonts with `info_override = None` and
    /// parley fell back to the TTF's internal `name` table. After the fix,
    /// `Resource::Font` carries `FontFaceOverrides` and `load_resource`
    /// builds a `FontInfoOverride` from them — meaning a CSS-declared
    /// `font-family` alias wins over the file's own metadata.
    ///
    /// We drive `load_resource` directly with a fabricated response rather
    /// than go through HTML parsing → `fetch_font_face`, because the
    /// downstream HTML parser lives in `blitz-html` (would be a circular
    /// crate dependency). The mapping from `@font-face` descriptors into
    /// `FontFaceOverrides` is covered by the unit tests in `net.rs`; this
    /// test pins the load-side of the pipeline.
    #[test]
    fn font_face_overrides_alias_family_name() {
        const ALIAS: &str = "AliasedFamily";

        let mut document = BaseDocument::new(DocumentConfig::default());

        // Sanity: the alias name is not registered before we feed the font.
        {
            let mut ctx = document.font_ctx.lock().unwrap();
            assert!(
                ctx.collection.family_id(ALIAS).is_none(),
                "alias must not exist before registration",
            );
        }

        // Drive `load_resource` with a `Resource::Font` whose overrides
        // assert the CSS-side family name. We use the bullet font as a
        // valid font payload — its internal `name` table is irrelevant to
        // the assertion; what matters is whether the override wins.
        let response = ResourceLoadResponse {
            request_id: 0,
            node_id: None,
            resolved_url: Some(String::from("test://aliased-family")),
            result: Ok(Resource::Font(
                blitz_traits::net::Bytes::from_static(crate::BULLET_FONT),
                FontFaceOverrides {
                    family_name: Some(String::from(ALIAS)),
                    weight: Some(800.0),
                    style: Some(parley::fontique::FontStyle::Italic),
                    ..Default::default()
                },
            )),
        };
        document.load_resource(response);

        // The override must have taken effect: parley's `Collection` now
        // resolves the CSS-declared alias to a registered family.
        let mut ctx = document.font_ctx.lock().unwrap();
        let family_id = ctx
            .collection
            .family_id(ALIAS)
            .expect("CSS-declared family name should be registered as a family alias");
        let resolved_name = ctx
            .collection
            .family_name(family_id)
            .expect("family id should resolve back to a name");
        assert_eq!(
            resolved_name, ALIAS,
            "registered family should report the CSS-declared name, \
             not the font file's internal `name` table entry",
        );
    }
}

#[cfg(test)]
mod slotmap_cleanup_tests {
    use super::*;
    use crate::qual_name;
    use blitz_traits::shell::ColorScheme;

    #[test]
    fn removing_and_dropping_shadow_root_child_rebuilds_host_layout_children() {
        let mut document = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(320, 200, 1.0, ColorScheme::Light)),
            ..Default::default()
        });

        let root_id = document.root_node().id;
        let (host_id, shadow_id, child_id) = {
            let mut mutr = document.mutate();
            let html = mutr.create_element(qual_name!("html", html), vec![]);
            let body = mutr.create_element(qual_name!("body", html), vec![]);
            let host = mutr.create_element(qual_name!("div", html), vec![]);
            mutr.append_children(root_id, &[html]);
            mutr.append_children(html, &[body]);
            mutr.append_children(body, &[host]);
            let shadow = mutr.attach_shadow(host).unwrap();
            let child = mutr.create_element(qual_name!("div", html), vec![]);
            mutr.set_style_property(child, "width", "100px");
            mutr.set_style_property(child, "height", "40px");
            mutr.append_children(shadow, &[child]);
            (host, shadow, child)
        };

        document.resolve(0.0);
        assert_eq!(
            document.nodes[host_id].layout_children.borrow().as_deref(),
            Some(&[child_id][..]),
        );

        // Detach child from the ShadowRoot, then drop it as GC would.
        {
            let mut mutr = document.mutate();
            mutr.remove_node(child_id);
            mutr.remove_and_drop_node(child_id);
        }

        // Next resolve must reconstruct the host's layout children without
        // panicking on a stale SlotMap key.
        document.resolve(16.0);
        assert!(document.nodes[shadow_id].children.is_empty());
        assert_eq!(
            document.nodes[host_id].layout_children.borrow().as_deref(),
            Some(&[][..]),
        );
    }

    #[test]
    fn remove_and_drop_all_children_damages_parent_and_prunes_hoisted_children() {
        let mut document = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(320, 200, 1.0, ColorScheme::Light)),
            ..Default::default()
        });

        let root_id = document.root_node().id;
        let (html_id, container_id, fixed_id) = {
            let mut mutr = document.mutate();
            let html = mutr.create_element(qual_name!("html", html), vec![]);
            let body = mutr.create_element(qual_name!("body", html), vec![]);
            let container = mutr.create_element(qual_name!("div", html), vec![]);
            let fixed = mutr.create_element(qual_name!("div", html), vec![]);
            mutr.set_style_property(fixed, "position", "fixed");
            mutr.set_style_property(fixed, "left", "10px");
            mutr.set_style_property(fixed, "top", "10px");
            mutr.set_style_property(fixed, "width", "50px");
            mutr.set_style_property(fixed, "height", "50px");
            mutr.append_children(root_id, &[html]);
            mutr.append_children(html, &[body]);
            mutr.append_children(body, &[container]);
            mutr.append_children(container, &[fixed]);
            (html, container, fixed)
        };

        document.resolve(0.0);
        assert!(
            document.nodes[html_id]
                .hoisted_children
                .borrow()
                .contains(&fixed_id),
        );

        document.mutate().remove_and_drop_all_children(container_id);
        assert!(
            !document.nodes[html_id]
                .hoisted_children
                .borrow()
                .contains(&fixed_id),
            "dropping a hoisted node must immediately prune its containing block's hoisted_children",
        );

        document.resolve(16.0);
        assert_eq!(
            document.nodes[container_id]
                .layout_children
                .borrow()
                .as_deref(),
            Some(&[][..]),
        );
    }
}

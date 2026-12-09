// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Persistent renderer resources shared across frames.

#[cfg(feature = "text")]
use crate::text::GlyphAtlasResources;
use alloc::sync::Arc;
use core::fmt::{self, Debug, Formatter};
#[cfg(feature = "text")]
use glifo::{GlyphCacheConfig, GlyphPrepCache};
use vello_common::image_cache::ImageCache;
use vello_common::multi_atlas::AtlasConfig;

#[derive(Debug)]
pub(crate) struct ResourcesInner {
    pub(crate) image_cache: ImageCache,
    #[cfg(feature = "text")]
    pub(crate) glyph_prep_cache: GlyphPrepCache,
    #[cfg(feature = "text")]
    pub(crate) glyph_resources: Option<GlyphAtlasResources>,
    #[cfg(feature = "text")]
    pub(crate) atlas_cache_enabled: bool,
    #[cfg(feature = "text")]
    pub(crate) glyph_cache_config: GlyphCacheConfig,
}

#[cfg(any(feature = "std", feature = "wgpu", feature = "text"))]
struct ResourcesLock<T>(std::sync::Mutex<T>);

#[cfg(any(feature = "std", feature = "wgpu", feature = "text"))]
impl<T> ResourcesLock<T> {
    fn new(val: T) -> Self {
        Self(std::sync::Mutex::new(val))
    }

    fn with_ref<R>(&self, f: impl FnOnce(&T) -> R) -> R {
        let guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(&guard)
    }

    fn with_mut<R>(&self, f: impl FnOnce(&mut T) -> R) -> R {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard)
    }
}

#[cfg(not(any(feature = "std", feature = "wgpu", feature = "text")))]
struct ResourcesLock<T> {
    locked: core::sync::atomic::AtomicBool,
    data: core::cell::UnsafeCell<T>,
}

#[cfg(not(any(feature = "std", feature = "wgpu", feature = "text")))]
// SAFETY: Access to `data` is serialized by the `locked` acquire/release spinlock.
unsafe impl<T: Send> Sync for ResourcesLock<T> {}

#[cfg(not(any(feature = "std", feature = "wgpu", feature = "text")))]
impl<T> ResourcesLock<T> {
    fn new(val: T) -> Self {
        Self {
            locked: core::sync::atomic::AtomicBool::new(false),
            data: core::cell::UnsafeCell::new(val),
        }
    }

    fn with_ref<R>(&self, f: impl FnOnce(&T) -> R) -> R {
        use core::sync::atomic::Ordering;
        while self
            .locked
            .compare_exchange_weak(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            core::hint::spin_loop();
        }
        // SAFETY: Exclusive lock acquired above.
        let res = f(unsafe { &*self.data.get() });
        self.locked.store(false, Ordering::Release);
        res
    }

    fn with_mut<R>(&self, f: impl FnOnce(&mut T) -> R) -> R {
        use core::sync::atomic::Ordering;
        while self
            .locked
            .compare_exchange_weak(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            core::hint::spin_loop();
        }
        // SAFETY: Exclusive lock acquired above.
        let res = f(unsafe { &mut *self.data.get() });
        self.locked.store(false, Ordering::Release);
        res
    }
}

/// Persistent resources required by Vello GPU for rendering.
///
/// Cloning or calling [`Resources::share`] returns a handle referencing the same single-authority
/// image/glyph atlas allocator so multi-slot scene pools never allocate conflicting atlas regions.
#[derive(Clone)]
pub struct Resources {
    inner: Arc<ResourcesLock<ResourcesInner>>,
}

impl Debug for Resources {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        self.with_inner(|inner| inner.fmt(f))
    }
}

impl Default for Resources {
    fn default() -> Self {
        Self::new(AtlasConfig::default())
    }
}

impl Resources {
    pub(crate) fn new(image_atlas_config: AtlasConfig) -> Self {
        Self {
            inner: Arc::new(ResourcesLock::new(ResourcesInner {
                image_cache: ImageCache::new_with_config(image_atlas_config),
                #[cfg(feature = "text")]
                glyph_prep_cache: GlyphPrepCache::default(),
                #[cfg(feature = "text")]
                glyph_resources: None,
                #[cfg(feature = "text")]
                atlas_cache_enabled: false,
                #[cfg(feature = "text")]
                glyph_cache_config: GlyphCacheConfig::default(),
            })),
        }
    }

    /// Returns a handle sharing the exact same underlying single-authority atlas allocator.
    #[must_use]
    pub fn share(&self) -> Self {
        self.clone()
    }

    /// Returns `true` when both handles point to the same underlying resource authority.
    #[must_use]
    pub fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    pub(crate) fn with_inner<R>(&self, f: impl FnOnce(&ResourcesInner) -> R) -> R {
        self.inner.with_ref(f)
    }

    pub(crate) fn with_inner_mut<R>(&mut self, f: impl FnOnce(&mut ResourcesInner) -> R) -> R {
        self.inner.with_mut(f)
    }

    /// Sets whether [`Scene::glyph_run`](crate::Scene::glyph_run) enables the GPU glyph atlas
    /// cache by default on this resource authority.
    #[cfg(feature = "text")]
    pub fn set_atlas_cache_enabled(&mut self, enabled: bool) {
        self.with_inner_mut(|inner| {
            inner.atlas_cache_enabled = enabled;
        });
    }

    /// Returns whether [`Scene::glyph_run`](crate::Scene::glyph_run) enables the GPU glyph atlas
    /// cache by default on this resource authority.
    #[cfg(feature = "text")]
    #[must_use]
    pub fn atlas_cache_enabled(&self) -> bool {
        self.with_inner(|inner| inner.atlas_cache_enabled)
    }

    /// Configures the LRU eviction parameters used by the GPU glyph atlas.
    ///
    /// If glyph resources were already initialized, this resets the glyph atlas with the new
    /// configuration while clearing any previously allocated glyph entries from `image_cache`.
    #[cfg(feature = "text")]
    pub fn set_glyph_cache_config(&mut self, mut config: GlyphCacheConfig) {
        config.max_entry_age = config.max_entry_age.max(1);
        config.eviction_frequency = config.eviction_frequency.max(1);
        self.with_inner_mut(|inner| {
            let atlas_cfg = *inner.image_cache.atlas_manager().config();
            if inner.glyph_resources.is_some() {
                inner.image_cache = ImageCache::new_with_config(atlas_cfg);
                inner.glyph_resources = Some(GlyphAtlasResources::with_config(
                    atlas_cfg.atlas_size.0,
                    atlas_cfg.atlas_size.1,
                    config.clone(),
                ));
            }
            inner.glyph_cache_config = config;
        });
    }

    /// Returns `(atlas_page_count, cached_glyph_entries, cache_hits, cache_misses)`.
    #[cfg(feature = "text")]
    #[must_use]
    pub fn glyph_atlas_stats(&self) -> (usize, usize, u64, u64) {
        self.with_inner(|inner| {
            let pages = inner.image_cache.atlas_count();
            match inner.glyph_resources.as_ref() {
                Some(gr) => (
                    pages,
                    gr.glyph_atlas.len(),
                    gr.glyph_atlas.cache_hits(),
                    gr.glyph_atlas.cache_misses(),
                ),
                None => (pages, 0, 0, 0),
            }
        })
    }

    #[cfg(all(test, feature = "text"))]
    pub(crate) fn has_glyph_resources(&self) -> bool {
        self.with_inner(|inner| inner.glyph_resources.is_some())
    }
}

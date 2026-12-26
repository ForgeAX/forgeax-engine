//! Live GPU resource descriptor & dependency table maintained across `Idle`, `Armed`, and `Recording`.
//! Uses a two-tier `(ResourceNamespace, NonZeroUsize) -> EntryId -> ResourceEntry` arena so parent
//! recipes (e.g. `ShaderModule`, `BindGroupLayout`, `PipelineLayout`, `TextureView`) dropped in `Idle`
//! remain retained while referenced by live pipelines/bind-groups without any pointer-reuse ABA hazard.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::num::NonZeroUsize;

use serde_json::{json, Value};
use wgpu::wgc;
use wgpu::wgt;

pub type EntryId = u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ResourceNamespace {
    Surface,
    Buffer,
    Texture,
    TextureView,
    Sampler,
    BindGroupLayout,
    PipelineLayout,
    BindGroup,
    ShaderModule,
    ComputePipeline,
    RenderPipeline,
    RenderBundle,
    QuerySet,
    Blas,
    Tlas,
}

impl ResourceNamespace {
    pub fn handle_prefix(self) -> &'static str {
        match self {
            Self::Surface => "surface",
            Self::Buffer => "buffer",
            Self::Texture => "texture",
            Self::TextureView => "textureView",
            Self::Sampler => "sampler",
            Self::BindGroupLayout => "bindGroupLayout",
            Self::PipelineLayout => "pipelineLayout",
            Self::BindGroup => "bindGroup",
            Self::ShaderModule => "shaderModule",
            Self::ComputePipeline => "computePipeline",
            Self::RenderPipeline => "renderPipeline",
            Self::RenderBundle => "renderBundle",
            Self::QuerySet => "querySet",
            Self::Blas => "blas",
            Self::Tlas => "tlas",
        }
    }

    pub fn bootstrap_kind(self) -> Option<&'static str> {
        match self {
            Self::Buffer => Some("buffer"),
            Self::Texture => Some("texture"),
            Self::QuerySet => Some("query-set"),
            Self::Blas | Self::Tlas => Some("acceleration-structure"),
            Self::TextureView => Some("texture-view"),
            Self::Sampler => Some("sampler"),
            Self::ShaderModule => Some("shader-module"),
            Self::ComputePipeline | Self::RenderPipeline => Some("pipeline"),
            Self::BindGroupLayout | Self::PipelineLayout | Self::BindGroup => Some("binding"),
            Self::Surface | Self::RenderBundle => None,
        }
    }

    pub fn destroy_event_kind(self) -> Option<&'static str> {
        match self {
            Self::Buffer => Some("destroyBuffer"),
            Self::Texture => Some("destroyTexture"),
            Self::QuerySet => Some("destroyQuerySet"),
            Self::Blas => Some("destroyBlas"),
            Self::Tlas => Some("destroyTlas"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SurfaceConfigInfo {
    pub width: u32,
    pub height: u32,
    pub format: wgt::TextureFormat,
    pub usage: wgt::TextureUsages,
    pub view_formats: Vec<wgt::TextureFormat>,
}

#[derive(Debug, Clone, Copy)]
pub struct BufferMeta {
    pub size: u64,
    pub usage: wgt::BufferUsages,
}

#[derive(Debug, Clone, Copy)]
pub struct TextureMeta {
    pub width: u32,
    pub height: u32,
    pub depth_or_array_layers: u32,
    pub mip_level_count: u32,
    pub sample_count: u32,
    pub dimension: wgt::TextureDimension,
    pub format: wgt::TextureFormat,
    pub usage: wgt::TextureUsages,
    pub is_swapchain: bool,
}

#[derive(Debug, Clone)]
pub struct StoredRenderBundle {
    pub commands: Vec<wgc::command::RenderCommand<wgc::command::PointerReferences>>,
    pub dynamic_offsets: Vec<wgt::DynamicOffset>,
    pub string_data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct StoredAsBuild {
    /// Serialized `{ "geometries": [...] }` for BLAS or `{ "instances": [...] }` for TLAS.
    pub payload: Value,
    pub build_deps: Vec<EntryId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindingAccess {
    /// Uniform buffer, read-only storage buffer, sampled texture, read-only storage texture, or TLAS.
    Read,
    /// Write-only storage texture (shader may only write a subset of texels — partial write).
    Write,
    /// Read-write storage buffer or read-write storage texture.
    ReadWrite,
}

#[derive(Debug, Clone, Copy)]
pub struct TextureViewMeta {
    pub parent_texture_id: EntryId,
    pub format: Option<wgt::TextureFormat>,
    pub aspect: wgt::TextureAspect,
    pub base_mip_level: u32,
    pub mip_level_count: Option<u32>,
    pub base_array_layer: u32,
    pub array_layer_count: Option<u32>,
}

#[derive(Debug)]
pub struct ResourceEntry {
    pub entry_id: EntryId,
    pub namespace: ResourceNamespace,
    pub raw_ptr: NonZeroUsize,
    pub handle_id: String,
    /// Serialized `create*` (or `getBindGroupLayout`) event JSON.
    pub create_event: Value,
    pub dependencies: Vec<EntryId>,
    pub dependents: usize,
    pub live: bool,
    pub explicitly_destroyed: bool,
    pub created_during_capture: bool,
    pub retired_during_capture: bool,
    pub destroy_emitted: bool,
    pub buffer_meta: Option<BufferMeta>,
    pub texture_meta: Option<TextureMeta>,
    /// Parent texture and subresource range for `TextureView` entries.
    pub view_meta: Option<TextureViewMeta>,
    /// Explicit binding access modes for `BindGroupLayout` entries (`None` for auto-layout BGLs).
    pub bgl_binding_access: Option<Vec<(u32, BindingAccess)>>,
    /// Resolved `(Buffer/Texture/Tlas EntryId, BindingAccess)` entries for `BindGroup` entries.
    pub bg_resource_access: Vec<(EntryId, BindingAccess)>,
    pub render_bundle: Option<StoredRenderBundle>,
    pub last_as_build: Option<StoredAsBuild>,
}

#[derive(Debug, Default)]
pub struct ResourceTable {
    next_entry_id: EntryId,
    counters: HashMap<&'static str, u64>,
    pub active_ptrs: HashMap<(ResourceNamespace, NonZeroUsize), EntryId>,
    pub entries: HashMap<EntryId, ResourceEntry>,
    pub surfaces: HashMap<NonZeroUsize, SurfaceConfigInfo>,
    /// Pre-capture resources whose `Drop*` arrived while `Recording`; kept until capture finalizes.
    pub capture_held_entries: Vec<EntryId>,
}

impl ResourceTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn alloc_prefixed_id(&mut self, prefix: &'static str) -> String {
        let next = self
            .counters
            .entry(prefix)
            .and_modify(|c| *c += 1)
            .or_insert(1);
        format!("{prefix}:{next}")
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_resource(
        &mut self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
        handle_id: String,
        create_event: Value,
        dependencies: Vec<EntryId>,
        created_during_capture: bool,
        buffer_meta: Option<BufferMeta>,
        texture_meta: Option<TextureMeta>,
        view_meta: Option<TextureViewMeta>,
        render_bundle: Option<StoredRenderBundle>,
    ) -> EntryId {
        // If an older entry still sat in `active_ptrs` at the exact same `(namespace, raw_ptr)`,
        // detach it cleanly before installing the newly allocated object.
        if let Some(prev_id) = self.active_ptrs.remove(&(namespace, raw_ptr)) {
            if let Some(prev) = self.entries.get_mut(&prev_id) {
                prev.live = false;
            }
            if !created_during_capture {
                self.try_evict(prev_id);
            }
        }

        self.next_entry_id += 1;
        let entry_id = self.next_entry_id;

        let mut dedup_deps = Vec::with_capacity(dependencies.len());
        for dep in dependencies {
            if !dedup_deps.contains(&dep) && self.entries.contains_key(&dep) {
                dedup_deps.push(dep);
            }
        }
        for &dep in &dedup_deps {
            if let Some(parent) = self.entries.get_mut(&dep) {
                parent.dependents += 1;
            }
        }

        let entry = ResourceEntry {
            entry_id,
            namespace,
            raw_ptr,
            handle_id,
            create_event,
            dependencies: dedup_deps,
            dependents: 0,
            live: true,
            explicitly_destroyed: false,
            created_during_capture,
            retired_during_capture: false,
            destroy_emitted: false,
            buffer_meta,
            texture_meta,
            view_meta,
            bgl_binding_access: None,
            bg_resource_access: Vec::new(),
            render_bundle,
            last_as_build: None,
        };
        self.entries.insert(entry_id, entry);
        self.active_ptrs.insert((namespace, raw_ptr), entry_id);
        entry_id
    }

    pub fn lookup_entry_id(
        &self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
    ) -> Option<EntryId> {
        self.active_ptrs.get(&(namespace, raw_ptr)).copied()
    }

    pub fn lookup_entry(
        &self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
    ) -> Option<&ResourceEntry> {
        let id = self.lookup_entry_id(namespace, raw_ptr)?;
        self.entries.get(&id)
    }

    pub fn lookup_entry_mut(
        &mut self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
    ) -> Option<&mut ResourceEntry> {
        let id = self.lookup_entry_id(namespace, raw_ptr)?;
        self.entries.get_mut(&id)
    }

    pub fn update_as_build(&mut self, entry_id: EntryId, new_build: StoredAsBuild) {
        // A dropped BLAS may still be held by this TLAS alone. Pin all
        // dependencies of the new recipe before releasing the old ones.
        let Some(entry) = self.entries.get_mut(&entry_id) else {
            return;
        };
        let old = entry.last_as_build.take();
        let mut dedup_new = Vec::with_capacity(new_build.build_deps.len());
        for dep in new_build.build_deps {
            if !dedup_new.contains(&dep) && self.entries.contains_key(&dep) {
                dedup_new.push(dep);
            }
        }
        for &dep in &dedup_new {
            if let Some(parent) = self.entries.get_mut(&dep) {
                parent.dependents += 1;
            }
        }
        if let Some(entry) = self.entries.get_mut(&entry_id) {
            entry.last_as_build = Some(StoredAsBuild {
                payload: new_build.payload,
                build_deps: dedup_new,
            });
        }
        if let Some(previous) = old {
            for dep in previous.build_deps {
                if let Some(parent) = self.entries.get_mut(&dep) {
                    parent.dependents = parent.dependents.saturating_sub(1);
                }
                self.try_evict(dep);
            }
        }
    }

    pub fn mark_explicit_destroy(
        &mut self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
    ) -> Option<EntryId> {
        let id = self.lookup_entry_id(namespace, raw_ptr)?;
        if let Some(entry) = self.entries.get_mut(&id) {
            entry.explicitly_destroyed = true;
        }
        Some(id)
    }

    /// Marks a resource dropped (`Action::Drop*`).
    /// - In `Idle` (`recording == false`): removes from `active_ptrs`, sets `live = false`, and evicts if `dependents == 0`.
    /// - In `Recording` (`recording == true`): keeps `active_ptrs` resolvable for in-flight `Submit` translation and records `retired_during_capture`.
    pub fn mark_dropped(
        &mut self,
        namespace: ResourceNamespace,
        raw_ptr: NonZeroUsize,
        recording: bool,
    ) -> Option<EntryId> {
        let id = self.lookup_entry_id(namespace, raw_ptr)?;
        if recording {
            if let Some(entry) = self.entries.get_mut(&id) {
                entry.live = false;
                if !entry.retired_during_capture {
                    entry.retired_during_capture = true;
                    self.capture_held_entries.push(id);
                }
            }
        } else {
            self.active_ptrs.remove(&(namespace, raw_ptr));
            if let Some(entry) = self.entries.get_mut(&id) {
                entry.live = false;
            }
            self.try_evict(id);
        }
        Some(id)
    }

    pub fn try_evict(&mut self, entry_id: EntryId) {
        let should_remove = match self.entries.get(&entry_id) {
            Some(e) => !e.live && !e.retired_during_capture && e.dependents == 0,
            None => false,
        };
        if !should_remove {
            return;
        }
        if let Some(removed) = self.entries.remove(&entry_id) {
            if self.active_ptrs.get(&(removed.namespace, removed.raw_ptr)) == Some(&entry_id) {
                self.active_ptrs
                    .remove(&(removed.namespace, removed.raw_ptr));
            }
            for dep in removed.dependencies {
                if let Some(parent) = self.entries.get_mut(&dep) {
                    parent.dependents = parent.dependents.saturating_sub(1);
                }
                self.try_evict(dep);
            }
            if let Some(build) = removed.last_as_build {
                for dep in build.build_deps {
                    if let Some(parent) = self.entries.get_mut(&dep) {
                        parent.dependents = parent.dependents.saturating_sub(1);
                    }
                    self.try_evict(dep);
                }
            }
        }
    }

    /// Resets per-capture flags after capture finalization and evicts retired temporary entries.
    pub fn finish_capture_cleanup(&mut self) {
        let held = std::mem::take(&mut self.capture_held_entries);
        for &entry_id in &held {
            if let Some(entry) = self.entries.get_mut(&entry_id) {
                entry.retired_during_capture = false;
                if !entry.live
                    && self.active_ptrs.get(&(entry.namespace, entry.raw_ptr)) == Some(&entry_id)
                {
                    self.active_ptrs.remove(&(entry.namespace, entry.raw_ptr));
                }
            }
        }
        for entry in self.entries.values_mut() {
            entry.created_during_capture = false;
            entry.destroy_emitted = false;
        }
        for entry_id in held {
            self.try_evict(entry_id);
        }
    }

    /// Computes the backwards-reachable transitive closure of pre-capture (`!created_during_capture`)
    /// resource `EntryId`s over `dependencies` and `last_as_build.build_deps`.
    pub fn collect_reachable_pre_capture(
        &self,
        referenced_pre_capture_ids: &HashSet<EntryId>,
    ) -> HashSet<EntryId> {
        let mut reachable: HashSet<EntryId> = HashSet::new();
        let mut stack: Vec<EntryId> = referenced_pre_capture_ids.iter().copied().collect();
        while let Some(id) = stack.pop() {
            let Some(entry) = self.entries.get(&id) else {
                continue;
            };
            if entry.created_during_capture || !reachable.insert(id) {
                continue;
            }
            for &dep in &entry.dependencies {
                stack.push(dep);
            }
            if let Some(build) = &entry.last_as_build {
                for &dep in &build.build_deps {
                    stack.push(dep);
                }
            }
        }
        reachable
    }

    /// Computes backwards-reachable pre-capture (`!created_during_capture`) entries in topological order.
    pub fn build_topological_bootstrap(
        &self,
        referenced_pre_capture_ids: &HashSet<EntryId>,
        snapshots: &HashMap<EntryId, SnapshotSeed>,
        kept_blob_hashes: &mut HashSet<String>,
    ) -> Vec<Value> {
        // 1. Expand transitive closure over `dependencies` and `last_as_build.build_deps`.
        let reachable = self.collect_reachable_pre_capture(referenced_pre_capture_ids);

        // 2. Deterministic DFS post-order topological sort (sorted by EntryId creation order).
        let mut sorted_candidates: Vec<EntryId> = reachable.iter().copied().collect();
        sorted_candidates.sort_unstable();

        let mut state: HashMap<EntryId, u8> = HashMap::with_capacity(sorted_candidates.len());
        let mut ordered: Vec<EntryId> = Vec::with_capacity(sorted_candidates.len());

        fn visit(
            id: EntryId,
            table: &ResourceTable,
            reachable: &HashSet<EntryId>,
            state: &mut HashMap<EntryId, u8>,
            ordered: &mut Vec<EntryId>,
        ) {
            match state.get(&id).copied() {
                Some(1) | Some(2) => return,
                _ => {}
            }
            state.insert(id, 1);
            if let Some(entry) = table.entries.get(&id) {
                let mut deps: Vec<EntryId> = entry
                    .dependencies
                    .iter()
                    .copied()
                    .filter(|d| reachable.contains(d))
                    .collect();
                if let Some(build) = &entry.last_as_build {
                    for &bd in &build.build_deps {
                        if reachable.contains(&bd) && !deps.contains(&bd) {
                            deps.push(bd);
                        }
                    }
                }
                deps.sort_unstable();
                for dep in deps {
                    visit(dep, table, reachable, state, ordered);
                }
            }
            state.insert(id, 2);
            ordered.push(id);
        }

        for id in sorted_candidates {
            visit(id, self, &reachable, &mut state, &mut ordered);
        }

        // 3. Assemble `BootstrapResource` JSON records.
        let mut out = Vec::with_capacity(ordered.len());
        for id in ordered {
            let Some(entry) = self.entries.get(&id) else {
                continue;
            };
            let Some(kind_str) = entry.namespace.bootstrap_kind() else {
                continue;
            };
            let mut create_obj = entry.create_event.clone();
            if matches!(
                entry.namespace,
                ResourceNamespace::Blas | ResourceNamespace::Tlas
            ) {
                if let Some(build) = &entry.last_as_build {
                    if let Some(map) = create_obj.as_object_mut() {
                        map.insert("build".to_owned(), build.payload.clone());
                    }
                }
            }

            let mut initial_data = Vec::new();
            let mut seed_tag: Option<&'static str> = None;
            match snapshots.get(&id) {
                Some(SnapshotSeed::Data { hash, byte_length }) => {
                    kept_blob_hashes.insert(hash.clone());
                    initial_data.push(json!({
                        "hash": hash,
                        "byteOffset": 0,
                        "byteLength": *byte_length,
                    }));
                }
                Some(SnapshotSeed::Empty) => {}
                Some(SnapshotSeed::Written) => {
                    seed_tag = Some("written");
                }
                Some(SnapshotSeed::Omitted) => {
                    seed_tag = Some("omitted");
                }
                None => {
                    // Buffers (> 0 B) and non-swapchain textures without a snapshot seed report `seed: "omitted"`.
                    if entry.buffer_meta.is_some_and(|bm| bm.size > 0)
                        || entry.texture_meta.is_some_and(|tm| !tm.is_swapchain)
                    {
                        seed_tag = Some("omitted");
                    }
                }
            }

            let mut rec = serde_json::Map::new();
            rec.insert(
                "handleId".to_owned(),
                Value::String(entry.handle_id.clone()),
            );
            rec.insert("kind".to_owned(), Value::String(kind_str.to_owned()));
            rec.insert("create".to_owned(), create_obj);
            rec.insert("initialData".to_owned(), Value::Array(initial_data));
            if let Some(tag) = seed_tag {
                rec.insert("seed".to_owned(), Value::String(tag.to_owned()));
            }
            out.push(Value::Object(rec));
        }

        out
    }
}

#[derive(Debug, Clone)]
pub enum SnapshotSeed {
    /// Zero-byte buffer requiring no initial bytes.
    Empty,
    /// Resource is fully overwritten before first read (`seed: "written"`, `initialData: []`).
    Written,
    /// Captured byte blob stored in `BlobPool`.
    Data { hash: String, byte_length: usize },
    /// Explicitly unseeded (`seed: "omitted"`, `initialData: []`).
    Omitted,
}

pub type UnusedBundleInfallible = Infallible;

//! Generic chunked NativeSlab allocator and batch O(N) transform/hierarchy/skinning kernels.
//!
//! One allocator backs all four high-frequency numeric tables:
//! - `local_transforms`: 48 B TRS rows (16 B aligned)
//! - `global_transforms`: 64 B column-major mat4x4<f32> rows
//! - `hierarchy`: 16 B parent/depth/object-id topology records
//! - `bone_matrices`: 64 B column-major skinning joint matrices
//!
//! Chunks are fixed 128 KiB allocations appended on growth and never relocated,
//! preserving stable pointers / zero-copy typed views across growth.

use crate::scene::RetainedRenderScene;

/// Fixed 128 KiB chunk size matching JS/Native shared memory page ergonomics.
pub const SLAB_CHUNK_BYTES: usize = 128 * 1024;
pub const INVALID_SLAB_SLOT: u32 = u32::MAX;

/// Local TRS transform row (48 bytes, 16-byte aligned).
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LocalTransformRow {
    pub position: [f32; 3],
    pub _pad0: f32,
    /// Unit quaternion `[x, y, z, w]`.
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
    pub flags: u32,
}

impl Default for LocalTransformRow {
    #[inline]
    fn default() -> Self {
        Self {
            position: [0.0, 0.0, 0.0],
            _pad0: 0.0,
            rotation: [0.0, 0.0, 0.0, 1.0],
            scale: [1.0, 1.0, 1.0],
            flags: 0,
        }
    }
}

/// Hierarchy topology entry (16 bytes).
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HierarchyNode {
    /// Parent slot index inside `local_transforms` / `global_transforms` (`INVALID_SLAB_SLOT` = root).
    pub parent_slot: u32,
    /// Bound render object id in `RetainedRenderScene` (`0` = pure transform node without renderable).
    pub object_id: u32,
    pub depth: u16,
    pub flags: u16,
    pub _reserved: u32,
}

impl Default for HierarchyNode {
    #[inline]
    fn default() -> Self {
        Self {
            parent_slot: INVALID_SLAB_SLOT,
            object_id: 0,
            depth: 0,
            flags: 0,
            _reserved: 0,
        }
    }
}

/// Compact skinning joint binding referencing transform slots directly inside `SceneSlabs`.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SkinBoneBinding {
    /// Slot in `global_transforms` holding the bone's world matrix.
    pub bone_transform_slot: u32,
    /// Optional inverse-root transform slot (`INVALID_SLAB_SLOT` => world-space skinning fast path).
    pub root_inv_slot: u32,
    /// Destination joint index in `bone_matrices` and `RetainedRenderScene::skin_joints`.
    pub dst_joint_index: u32,
    pub _pad: u32,
    /// Column-major inverse bind matrix.
    pub inv_bind_matrix: [f32; 16],
}

/// Generic append-only chunked slab allocator with O(1) free-list recycling and dirty bitset.
pub struct NativeSlab<T: Copy + Default> {
    slots_per_chunk: usize,
    chunks: Vec<Box<[T]>>,
    alive_bits: Vec<u64>,
    dirty_bits: Vec<u64>,
    free_slots: Vec<u32>,
    high_water: u32,
    live_count: u32,
}

impl<T: Copy + Default> Default for NativeSlab<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T: Copy + Default> NativeSlab<T> {
    pub fn new() -> Self {
        let elem_size = std::mem::size_of::<T>().max(1);
        let slots_per_chunk = (SLAB_CHUNK_BYTES / elem_size).max(64);
        Self {
            slots_per_chunk,
            chunks: Vec::new(),
            alive_bits: Vec::new(),
            dirty_bits: Vec::new(),
            free_slots: Vec::new(),
            high_water: 0,
            live_count: 0,
        }
    }

    #[inline]
    pub fn slots_per_chunk(&self) -> usize {
        self.slots_per_chunk
    }

    #[inline]
    pub fn chunk_count(&self) -> usize {
        self.chunks.len()
    }

    #[inline]
    pub fn live_count(&self) -> u32 {
        self.live_count
    }

    #[inline]
    pub fn high_water(&self) -> u32 {
        self.high_water
    }

    /// Raw base pointer of an existing chunk (stable for the lifetime of the slab).
    #[inline]
    pub fn chunk_ptr(&self, chunk_index: usize) -> Option<*const T> {
        self.chunks.get(chunk_index).map(|c| c.as_ptr())
    }

    #[inline]
    fn ensure_capacity_for_slot(&mut self, slot: u32) {
        let needed_chunks = (slot as usize) / self.slots_per_chunk + 1;
        while self.chunks.len() < needed_chunks {
            let buf = vec![T::default(); self.slots_per_chunk].into_boxed_slice();
            self.chunks.push(buf);
        }
        let needed_words = ((self.chunks.len() * self.slots_per_chunk) + 63) / 64;
        if self.alive_bits.len() < needed_words {
            self.alive_bits.resize(needed_words, 0);
            self.dirty_bits.resize(needed_words, 0);
        }
    }

    pub fn alloc(&mut self, initial: T) -> u32 {
        let slot = if let Some(reused) = self.free_slots.pop() {
            reused
        } else {
            let next = self.high_water;
            self.high_water = self.high_water.checked_add(1).expect("NativeSlab slot overflow");
            next
        };
        self.ensure_capacity_for_slot(slot);
        let (ci, oi) = self.locate(slot);
        self.chunks[ci][oi] = initial;
        let word = (slot as usize) >> 6;
        let mask = 1u64 << (slot & 63);
        self.alive_bits[word] |= mask;
        self.dirty_bits[word] |= mask;
        self.live_count += 1;
        slot
    }

    /// Ensures a specific slot index is allocated and writes `value` into it (useful for 1:1 indexed tables).
    pub fn write_slot(&mut self, slot: u32, value: T) {
        self.ensure_capacity_for_slot(slot);
        if slot >= self.high_water {
            self.high_water = slot + 1;
        }
        let (ci, oi) = self.locate(slot);
        self.chunks[ci][oi] = value;
        let word = (slot as usize) >> 6;
        let mask = 1u64 << (slot & 63);
        if (self.alive_bits[word] & mask) == 0 {
            self.alive_bits[word] |= mask;
            self.live_count += 1;
        }
        self.dirty_bits[word] |= mask;
    }

    pub fn free(&mut self, slot: u32) -> bool {
        if slot >= self.high_water {
            return false;
        }
        let word = (slot as usize) >> 6;
        let mask = 1u64 << (slot & 63);
        if word >= self.alive_bits.len() || (self.alive_bits[word] & mask) == 0 {
            return false;
        }
        self.alive_bits[word] &= !mask;
        self.dirty_bits[word] &= !mask;
        let (ci, oi) = self.locate(slot);
        self.chunks[ci][oi] = T::default();
        self.free_slots.push(slot);
        self.live_count -= 1;
        true
    }

    #[inline]
    pub fn is_alive(&self, slot: u32) -> bool {
        if slot >= self.high_water {
            return false;
        }
        let word = (slot as usize) >> 6;
        let mask = 1u64 << (slot & 63);
        word < self.alive_bits.len() && (self.alive_bits[word] & mask) != 0
    }

    #[inline]
    pub fn is_dirty(&self, slot: u32) -> bool {
        if slot >= self.high_water {
            return false;
        }
        let word = (slot as usize) >> 6;
        let mask = 1u64 << (slot & 63);
        word < self.dirty_bits.len() && (self.dirty_bits[word] & mask) != 0
    }

    #[inline]
    pub fn mark_dirty(&mut self, slot: u32) {
        if self.is_alive(slot) {
            let word = (slot as usize) >> 6;
            self.dirty_bits[word] |= 1u64 << (slot & 63);
        }
    }

    #[inline]
    pub fn clear_dirty(&mut self, slot: u32) {
        let word = (slot as usize) >> 6;
        if word < self.dirty_bits.len() {
            self.dirty_bits[word] &= !(1u64 << (slot & 63));
        }
    }

    pub fn clear(&mut self) {
        self.chunks.clear();
        self.alive_bits.clear();
        self.dirty_bits.clear();
        self.free_slots.clear();
        self.high_water = 0;
        self.live_count = 0;
    }

    #[inline]
    pub fn clear_all_dirty(&mut self) {
        for w in &mut self.dirty_bits {
            *w = 0;
        }
    }

    #[inline]
    pub fn get(&self, slot: u32) -> Option<&T> {
        if !self.is_alive(slot) {
            return None;
        }
        let (ci, oi) = self.locate(slot);
        Some(&self.chunks[ci][oi])
    }

    #[inline]
    pub fn get_mut(&mut self, slot: u32) -> Option<&mut T> {
        if !self.is_alive(slot) {
            return None;
        }
        let word = (slot as usize) >> 6;
        self.dirty_bits[word] |= 1u64 << (slot & 63);
        let (ci, oi) = self.locate(slot);
        Some(&mut self.chunks[ci][oi])
    }

    #[inline]
    fn locate(&self, slot: u32) -> (usize, usize) {
        let s = slot as usize;
        (s / self.slots_per_chunk, s % self.slots_per_chunk)
    }

    /// Visits every dirty alive slot in ascending index order and clears its dirty bit.
    pub fn drain_dirty_slots(&mut self, mut f: impl FnMut(u32, &T)) {
        for word_idx in 0..self.dirty_bits.len() {
            let mut bits = self.dirty_bits[word_idx] & self.alive_bits[word_idx];
            if bits == 0 {
                self.dirty_bits[word_idx] = 0;
                continue;
            }
            self.dirty_bits[word_idx] = 0;
            let base = (word_idx as u32) << 6;
            while bits != 0 {
                let tz = bits.trailing_zeros();
                let slot = base + tz;
                let (ci, oi) = self.locate(slot);
                f(slot, &self.chunks[ci][oi]);
                bits &= bits - 1;
            }
        }
    }
}

/// Column-major 4×4 identity matrix.
pub const MAT4_IDENTITY: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
];

/// Composes a column-major 4×4 matrix from TRS (`position`, unit `rotation` xyzw, `scale`).
#[inline]
pub fn compose_trs_mat4(row: &LocalTransformRow) -> [f32; 16] {
    let [x, y, z, w] = row.rotation;
    let [sx, sy, sz] = row.scale;
    let x2 = x + x;
    let y2 = y + y;
    let z2 = z + z;
    let xx = x * x2;
    let xy = x * y2;
    let xz = x * z2;
    let yy = y * y2;
    let yz = y * z2;
    let zz = z * z2;
    let wx = w * x2;
    let wy = w * y2;
    let wz = w * z2;
    [
        (1.0 - (yy + zz)) * sx,
        (xy + wz) * sx,
        (xz - wy) * sx,
        0.0,
        (xy - wz) * sy,
        (1.0 - (xx + zz)) * sy,
        (yz + wx) * sy,
        0.0,
        (xz + wy) * sz,
        (yz - wx) * sz,
        (1.0 - (xx + yy)) * sz,
        0.0,
        row.position[0],
        row.position[1],
        row.position[2],
        1.0,
    ]
}

/// Exact column-major 4×4 matrix inverse (returns `MAT4_IDENTITY` if singular).
#[inline]
pub fn invert_mat4(m: &[f32; 16]) -> [f32; 16] {
    let (a00, a01, a02, a03) = (m[0], m[1], m[2], m[3]);
    let (a10, a11, a12, a13) = (m[4], m[5], m[6], m[7]);
    let (a20, a21, a22, a23) = (m[8], m[9], m[10], m[11]);
    let (a30, a31, a32, a33) = (m[12], m[13], m[14], m[15]);
    let b00 = a00 * a11 - a01 * a10;
    let b01 = a00 * a12 - a02 * a10;
    let b02 = a00 * a13 - a03 * a10;
    let b03 = a01 * a12 - a02 * a11;
    let b04 = a01 * a13 - a03 * a11;
    let b05 = a02 * a13 - a03 * a12;
    let b06 = a20 * a31 - a21 * a30;
    let b07 = a20 * a32 - a22 * a30;
    let b08 = a20 * a33 - a23 * a30;
    let b09 = a21 * a32 - a22 * a31;
    let b10 = a21 * a33 - a23 * a31;
    let b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if !det.is_finite() || det.abs() <= 1e-12 {
        return MAT4_IDENTITY;
    }
    let inv = 1.0 / det;
    [
        (a11 * b11 - a12 * b10 + a13 * b09) * inv,
        (a02 * b10 - a01 * b11 - a03 * b09) * inv,
        (a31 * b05 - a32 * b04 + a33 * b03) * inv,
        (a22 * b04 - a21 * b05 - a23 * b03) * inv,
        (a12 * b08 - a10 * b11 - a13 * b07) * inv,
        (a00 * b11 - a02 * b08 + a03 * b07) * inv,
        (a32 * b02 - a30 * b05 - a33 * b01) * inv,
        (a20 * b05 - a22 * b02 + a23 * b01) * inv,
        (a10 * b10 - a11 * b08 + a13 * b06) * inv,
        (a01 * b08 - a00 * b10 - a03 * b06) * inv,
        (a30 * b04 - a31 * b02 + a33 * b00) * inv,
        (a21 * b02 - a20 * b04 - a23 * b00) * inv,
        (a11 * b07 - a10 * b09 - a12 * b06) * inv,
        (a00 * b09 - a01 * b07 + a02 * b06) * inv,
        (a31 * b01 - a30 * b03 - a32 * b00) * inv,
        (a20 * b03 - a21 * b01 + a22 * b00) * inv,
    ]
}

/// Column-major 4×4 matrix multiplication `a * b`.
#[inline]
pub fn mul_mat4(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for col in 0..4 {
        let b0 = b[col * 4];
        let b1 = b[col * 4 + 1];
        let b2 = b[col * 4 + 2];
        let b3 = b[col * 4 + 3];
        out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    out
}

#[inline]
fn mat4_bits_equal(a: &[f32; 16], b: &[f32; 16]) -> bool {
    for i in 0..16 {
        if a[i].to_bits() != b[i].to_bits() {
            return false;
        }
    }
    true
}

/// Complete set of 4 O(N) native numeric slabs owned by `RenderKernelCore`.
pub struct SceneSlabs {
    pub local_transforms: NativeSlab<LocalTransformRow>,
    pub global_transforms: NativeSlab<[f32; 16]>,
    pub hierarchy: NativeSlab<HierarchyNode>,
    pub bone_matrices: NativeSlab<[f32; 16]>,
    /// Slot -> object_id direct binding for direct-world-matrix frontends (e.g. Three.js).
    slot_object_ids: Vec<u32>,
    /// Cached topological order (parents strictly before children) rebuilt only when hierarchy changes.
    topo_order: Vec<u32>,
    hierarchy_dirty: bool,
    retained_skin_bindings: Vec<Option<SkinBoneBinding>>,
    active_skin_joints: Vec<u32>,
}

impl Default for SceneSlabs {
    fn default() -> Self {
        Self::new()
    }
}

impl SceneSlabs {
    pub fn new() -> Self {
        Self {
            local_transforms: NativeSlab::new(),
            global_transforms: NativeSlab::new(),
            hierarchy: NativeSlab::new(),
            bone_matrices: NativeSlab::new(),
            slot_object_ids: Vec::new(),
            topo_order: Vec::new(),
            hierarchy_dirty: false,
            retained_skin_bindings: Vec::new(),
            active_skin_joints: Vec::new(),
        }
    }

    pub fn clear(&mut self) {
        self.local_transforms.clear();
        self.global_transforms.clear();
        self.hierarchy.clear();
        self.bone_matrices.clear();
        self.slot_object_ids.clear();
        self.topo_order.clear();
        self.hierarchy_dirty = false;
        self.retained_skin_bindings.clear();
        self.active_skin_joints.clear();
    }

    /// Ensures a specific unified transform slot is registered with `parent_slot` and `object_id`.
    pub fn upsert_node(&mut self, slot: u32, parent_slot: u32, object_id: u32) {
        if !self.global_transforms.is_alive(slot) {
            self.global_transforms.write_slot(slot, MAT4_IDENTITY);
            self.global_transforms.clear_dirty(slot);
        }
        if !self.local_transforms.is_alive(slot) {
            self.local_transforms.write_slot(slot, LocalTransformRow::default());
        }
        let mut topo_changed = true;
        if let Some(existing) = self.hierarchy.get(slot).copied() {
            if existing.parent_slot == parent_slot && existing.object_id == object_id {
                topo_changed = false;
            }
        }
        if topo_changed {
            self.hierarchy.write_slot(
                slot,
                HierarchyNode {
                    parent_slot,
                    object_id,
                    depth: 0,
                    flags: 0,
                    _reserved: 0,
                },
            );
            self.bind_slot_object(slot, object_id);
            self.hierarchy_dirty = true;
            self.local_transforms.mark_dirty(slot);
        }
    }

    /// Writes a local TRS row directly into `local_transforms[slot]`, ensuring slot residency.
    pub fn set_local_transform(&mut self, slot: u32, row: LocalTransformRow) {
        if !self.global_transforms.is_alive(slot) {
            self.global_transforms.write_slot(slot, MAT4_IDENTITY);
            self.global_transforms.clear_dirty(slot);
        }
        if !self.hierarchy.is_alive(slot) {
            self.hierarchy.write_slot(slot, HierarchyNode::default());
            self.hierarchy_dirty = true;
        }
        self.local_transforms.write_slot(slot, row);
    }

    /// Allocates a unified transform slot across local, global, and hierarchy tables.
    pub fn alloc_transform_slot(
        &mut self,
        local: LocalTransformRow,
        parent_slot: u32,
        object_id: u32,
    ) -> u32 {
        let slot = self.global_transforms.alloc(MAT4_IDENTITY);
        self.local_transforms.write_slot(slot, local);
        self.hierarchy.write_slot(
            slot,
            HierarchyNode {
                parent_slot,
                object_id,
                depth: 0,
                flags: 0,
                _reserved: 0,
            },
        );
        self.bind_slot_object(slot, object_id);
        self.hierarchy_dirty = true;
        slot
    }

    pub fn free_transform_slot(&mut self, slot: u32) {
        self.local_transforms.free(slot);
        self.global_transforms.free(slot);
        self.hierarchy.free(slot);
        if (slot as usize) < self.slot_object_ids.len() {
            self.slot_object_ids[slot as usize] = 0;
        }
        self.hierarchy_dirty = true;
    }

    pub fn set_parent(&mut self, slot: u32, parent_slot: u32) {
        if let Some(node) = self.hierarchy.get_mut(slot) {
            if node.parent_slot != parent_slot {
                node.parent_slot = parent_slot;
                self.hierarchy_dirty = true;
                self.local_transforms.mark_dirty(slot);
            }
        }
    }

    #[inline]
    pub fn bind_slot_object(&mut self, slot: u32, object_id: u32) {
        let idx = slot as usize;
        if idx >= self.slot_object_ids.len() {
            self.slot_object_ids.resize(idx + 1, 0);
        }
        self.slot_object_ids[idx] = object_id;
        if let Some(node) = self.hierarchy.get_mut(slot) {
            node.object_id = object_id;
        }
    }

    fn rebuild_topo_order(&mut self) {
        self.topo_order.clear();
        let hw = self.hierarchy.high_water();
        if hw == 0 {
            self.hierarchy_dirty = false;
            return;
        }
        // Compute depths with cycle guard (depth capped at 255).
        let mut max_depth = 0usize;
        let mut depths = vec![0u16; hw as usize];
        let mut alive_slots = Vec::with_capacity(self.hierarchy.live_count() as usize);
        for slot in 0..hw {
            if !self.hierarchy.is_alive(slot) {
                continue;
            }
            alive_slots.push(slot);
            let mut d = 0u16;
            let mut cur = self.hierarchy.get(slot).map_or(INVALID_SLAB_SLOT, |n| n.parent_slot);
            while cur != INVALID_SLAB_SLOT && cur < hw && self.hierarchy.is_alive(cur) && d < 255 {
                d += 1;
                cur = self.hierarchy.get(cur).map_or(INVALID_SLAB_SLOT, |n| n.parent_slot);
            }
            depths[slot as usize] = d;
            if (d as usize) > max_depth {
                max_depth = d as usize;
            }
        }
        // Counting sort by depth for O(N) topological ordering (parents strictly before children).
        let mut counts = vec![0usize; max_depth + 1];
        for &slot in &alive_slots {
            counts[depths[slot as usize] as usize] += 1;
        }
        let mut offsets = vec![0usize; max_depth + 1];
        let mut acc = 0usize;
        for d in 0..=max_depth {
            offsets[d] = acc;
            acc += counts[d];
        }
        self.topo_order.resize(alive_slots.len(), 0);
        for &slot in &alive_slots {
            let d = depths[slot as usize] as usize;
            self.topo_order[offsets[d]] = slot;
            offsets[d] += 1;
            if let Some(node) = self.hierarchy.get_mut(slot) {
                node.depth = d as u16;
            }
        }
        self.hierarchy_dirty = false;
    }

    /// Propagates dirty local TRS rows along topological hierarchy into `global_transforms`
    /// and updates bound objects in `RetainedRenderScene` with 64 B bitwise equality filtering.
    /// Returns the number of global transforms actually updated.
    pub fn propagate_hierarchy_transforms(&mut self, scene: &mut RetainedRenderScene) -> u32 {
        if self.hierarchy_dirty {
            self.rebuild_topo_order();
        }
        let topo_len = self.topo_order.len();
        if topo_len == 0 {
            return 0;
        }
        let mut updated = 0u32;
        for i in 0..topo_len {
            let slot = self.topo_order[i];
            let Some(&node) = self.hierarchy.get(slot) else {
                continue;
            };
            let parent_dirty =
                node.parent_slot != INVALID_SLAB_SLOT && self.global_transforms.is_dirty(node.parent_slot);
            let local_dirty = self.local_transforms.is_dirty(slot);
            if !local_dirty && !parent_dirty {
                continue;
            }
            let Some(&local) = self.local_transforms.get(slot) else {
                continue;
            };
            let local_mat = compose_trs_mat4(&local);
            let world_mat = if node.parent_slot != INVALID_SLAB_SLOT {
                if let Some(&parent_mat) = self.global_transforms.get(node.parent_slot) {
                    mul_mat4(&parent_mat, &local_mat)
                } else {
                    local_mat
                }
            } else {
                local_mat
            };
            self.local_transforms.clear_dirty(slot);

            let prev_opt = self.global_transforms.get(slot).copied();
            if prev_opt.is_none_or(|prev| !mat4_bits_equal(&prev, &world_mat)) {
                self.global_transforms.write_slot(slot, world_mat);
                if node.object_id != 0 {
                    scene.set_object_transform_direct(node.object_id, world_mat);
                }
                updated += 1;
            } else if parent_dirty {
                // Keep bit cleared so unchanged subtrees stop cascading.
                self.global_transforms.clear_dirty(slot);
            }
        }
        self.global_transforms.clear_all_dirty();
        updated
    }

    /// Flushes directly-written `global_transforms` dirty slots (for frontends such as Three.js
    /// that author world matrices straight into slab memory) into `RetainedRenderScene`.
    pub fn flush_direct_global_transforms(&mut self, scene: &mut RetainedRenderScene) -> u32 {
        let mut updated = 0u32;
        let slot_object_ids = &self.slot_object_ids;
        self.global_transforms.drain_dirty_slots(|slot, mat| {
            let oid = slot_object_ids.get(slot as usize).copied().unwrap_or(0);
            if oid != 0 && scene.set_object_transform_direct(oid, *mat) {
                updated += 1;
            }
        });
        updated
    }

    /// Registers or updates retained skin bone bindings keyed by `dst_joint_index`.
    /// Passing `bone_transform_slot == INVALID_SLAB_SLOT` unregisters that joint slot.
    pub fn upsert_skin_bindings(&mut self, bindings: &[SkinBoneBinding]) {
        for b in bindings {
            let dst = b.dst_joint_index as usize;
            if b.bone_transform_slot == INVALID_SLAB_SLOT {
                if dst < self.retained_skin_bindings.len() && self.retained_skin_bindings[dst].take().is_some() {
                    self.bone_matrices.free(b.dst_joint_index);
                    if let Some(pos) = self.active_skin_joints.iter().position(|&j| j == b.dst_joint_index) {
                        self.active_skin_joints.swap_remove(pos);
                    }
                }
                continue;
            }
            if dst >= self.retained_skin_bindings.len() {
                self.retained_skin_bindings.resize(dst + 1, None);
            }
            let is_new = self.retained_skin_bindings[dst].is_none();
            self.retained_skin_bindings[dst] = Some(*b);
            if is_new {
                self.active_skin_joints.push(b.dst_joint_index);
            }
        }
    }

    /// Recomputes all retained skinning joint matrices in Rust after hierarchy propagation.
    pub fn recompute_retained_skinned_joints(&mut self, scene: &mut RetainedRenderScene) -> u32 {
        if self.active_skin_joints.is_empty() {
            return 0;
        }
        let mut min_joint = u32::MAX;
        let mut max_joint = 0u32;
        let mut computed = 0u32;
        let mut cached_root_slot = INVALID_SLAB_SLOT;
        let mut cached_root_inv = MAT4_IDENTITY;
        for i in 0..self.active_skin_joints.len() {
            let dst_idx = self.active_skin_joints[i];
            let Some(b) = self.retained_skin_bindings.get(dst_idx as usize).and_then(|x| *x) else {
                continue;
            };
            let Some(&bone_world) = self.global_transforms.get(b.bone_transform_slot) else {
                continue;
            };
            let bone_local = if b.root_inv_slot != INVALID_SLAB_SLOT {
                if let Some(&root_world) = self.global_transforms.get(b.root_inv_slot) {
                    if cached_root_slot != b.root_inv_slot {
                        cached_root_slot = b.root_inv_slot;
                        cached_root_inv = invert_mat4(&root_world);
                    }
                    mul_mat4(&cached_root_inv, &bone_world)
                } else {
                    bone_world
                }
            } else {
                bone_world
            };
            let joint_mat = mul_mat4(&bone_local, &b.inv_bind_matrix);
            let dst = dst_idx as usize;
            let already_seeded = self.bone_matrices.is_alive(dst_idx);
            if dst >= scene.skin_joints.len() {
                scene.skin_joints.resize(dst + 1, MAT4_IDENTITY);
            } else if already_seeded && mat4_bits_equal(&scene.skin_joints[dst], &joint_mat) {
                continue;
            }
            self.bone_matrices.write_slot(dst_idx, joint_mat);
            scene.skin_joints[dst] = joint_mat;
            if dst_idx < min_joint {
                min_joint = dst_idx;
            }
            if dst_idx > max_joint {
                max_joint = dst_idx;
            }
            computed += 1;
        }
        if computed > 0 {
            scene.skin_dirty_ranges.push((min_joint, max_joint - min_joint + 1));
        }
        computed
    }

    /// Computes skinning joint matrices in Rust from `global_transforms` and writes them
    /// directly into `bone_matrices` and `RetainedRenderScene::skin_joints`.
    pub fn compute_skinned_joints(
        &mut self,
        bindings: &[SkinBoneBinding],
        scene: &mut RetainedRenderScene,
    ) -> u32 {
        if bindings.is_empty() {
            return 0;
        }
        let mut min_joint = u32::MAX;
        let mut max_joint = 0u32;
        let mut computed = 0u32;
        let mut cached_root_slot = INVALID_SLAB_SLOT;
        let mut cached_root_inv = MAT4_IDENTITY;
        for b in bindings {
            let Some(&bone_world) = self.global_transforms.get(b.bone_transform_slot) else {
                continue;
            };
            let bone_local = if b.root_inv_slot != INVALID_SLAB_SLOT {
                if let Some(&root_world) = self.global_transforms.get(b.root_inv_slot) {
                    if cached_root_slot != b.root_inv_slot {
                        cached_root_slot = b.root_inv_slot;
                        cached_root_inv = invert_mat4(&root_world);
                    }
                    mul_mat4(&cached_root_inv, &bone_world)
                } else {
                    bone_world
                }
            } else {
                // World-space skinning fast path: skip root_inv multiplication.
                bone_world
            };
            let joint_mat = mul_mat4(&bone_local, &b.inv_bind_matrix);
            self.bone_matrices.write_slot(b.dst_joint_index, joint_mat);
            let dst = b.dst_joint_index as usize;
            if dst >= scene.skin_joints.len() {
                scene.skin_joints.resize(dst + 1, MAT4_IDENTITY);
            }
            scene.skin_joints[dst] = joint_mat;
            if b.dst_joint_index < min_joint {
                min_joint = b.dst_joint_index;
            }
            if b.dst_joint_index > max_joint {
                max_joint = b.dst_joint_index;
            }
            computed += 1;
        }
        if computed > 0 {
            scene
                .skin_dirty_ranges
                .push((min_joint, max_joint - min_joint + 1));
        }
        computed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arena::FrameBumpArena;
    use crate::cull::{execute_cull, CullParams};
    use crate::scene::{
        MaterialMeta, MeshMeta, SubmeshRange, DELTA_FLAG_BASELINE, OBJ_FLAG_FRUSTUM_CULLED,
        OBJ_FLAG_VISIBLE, OP_UPSERT_OBJECTS, SCENE_DELTA_HEADER_BYTES, SCENE_DELTA_MAGIC,
        SCENE_DELTA_VERSION,
    };

    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    fn push_f32(buf: &mut Vec<u8>, v: f32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn native_slab_chunk_growth_keeps_prior_chunk_pointers_stable_and_recycles() {
        let mut slab: NativeSlab<[f32; 16]> = NativeSlab::new();
        assert_eq!(slab.slots_per_chunk(), 2048);
        let first = slab.alloc(MAT4_IDENTITY);
        assert_eq!(first, 0);
        let ptr0 = slab.chunk_ptr(0).unwrap();

        // Cross chunk boundary (> 2048 slots).
        for i in 1..2500u32 {
            let mut m = MAT4_IDENTITY;
            m[12] = i as f32;
            let s = slab.alloc(m);
            assert_eq!(s, i);
        }
        assert_eq!(slab.chunk_count(), 2);
        // First chunk pointer MUST NOT have relocated.
        assert_eq!(slab.chunk_ptr(0).unwrap(), ptr0);
        assert_eq!(slab.live_count(), 2500);

        // Free and recycle slot 42.
        assert!(slab.free(42));
        assert!(!slab.is_alive(42));
        assert_eq!(slab.live_count(), 2499);
        let reused = slab.alloc(MAT4_IDENTITY);
        assert_eq!(reused, 42);
        assert_eq!(slab.live_count(), 2500);
    }

    #[test]
    fn hierarchy_propagation_updates_world_transforms_and_culls_accurately() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene
            .meshes
            .insert(MeshMeta {
                vertex_layout_id: 0,
                index_count: 3,
                vertex_count: 3,
                is_uint32_index: false,
                topology: 0,
                submeshes: vec![SubmeshRange {
                    first_index: 0,
                    index_count: 3,
                    base_vertex: 0,
                    first_vertex: 0,
                    vertex_count: 3,
                }],
            })
            .unwrap();
        let mat = scene
            .materials
            .insert(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 0,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 2000,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        // Insert object 10 at origin with local AABB [-1, 1]^3.
        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 10); // object_id
        push_u32(&mut payload, mesh);
        push_u32(&mut payload, 1); // layer_mask
        push_u32(&mut payload, mat);
        push_u32(&mut payload, 1); // submesh_count
        push_u32(&mut payload, OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED);
        push_u32(&mut payload, 0); // skin_slot
        push_u32(&mut payload, 2000u32 << 16);
        for &v in &[-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
            push_f32(&mut payload, v);
        }
        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);
        scene.apply_scene_delta(&delta).unwrap();

        let mut slabs = SceneSlabs::new();
        let parent = slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [100.0, 0.0, 0.0],
                scale: [2.0, 2.0, 2.0],
                ..Default::default()
            },
            INVALID_SLAB_SLOT,
            0,
        );
        let child = slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [5.0, 3.0, 0.0],
                ..Default::default()
            },
            parent,
            10,
        );
        let updated = slabs.propagate_hierarchy_transforms(&mut scene);
        assert_eq!(updated, 2);
        let child_world = slabs.global_transforms.get(child).unwrap();
        // World pos = parent.pos + parent.scale * child.pos = (100 + 2*5, 0 + 2*3, 0) = (110, 6, 0).
        assert!((child_world[12] - 110.0).abs() < 1e-5);
        assert!((child_world[13] - 6.0).abs() < 1e-5);
        assert!((child_world[0] - 2.0).abs() < 1e-5);

        // Second call with no dirty mutations must do 0 updates.
        assert_eq!(slabs.propagate_hierarchy_transforms(&mut scene), 0);

        // Object 10 is now at x=110 -> frustum cull with identity VP ([-1,1]) must cull it!
        let mut arena = FrameBumpArena::with_capacity(64, 64, 64, 64);
        let cull = execute_cull(
            1,
            &scene,
            &CullParams {
                view_proj: MAT4_IDENTITY,
                camera_pos: [0.0, 0.0, 0.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            },
            &mut arena,
        );
        assert_eq!(cull.visible_rows_len, 0);

        // Move parent back so child lands at origin -> visible again.
        slabs.local_transforms.get_mut(parent).unwrap().position = [-10.0, -6.0, 0.0];
        assert_eq!(slabs.propagate_hierarchy_transforms(&mut scene), 2);
        let cull2 = execute_cull(
            2,
            &scene,
            &CullParams {
                view_proj: MAT4_IDENTITY,
                camera_pos: [0.0, 0.0, 0.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            },
            &mut arena,
        );
        assert_eq!(cull2.visible_rows_len, 1);
    }

    #[test]
    fn compute_skinned_joints_supports_world_space_and_local_space_paths() {
        let mut scene = RetainedRenderScene::new();
        let mut slabs = SceneSlabs::new();
        let bone = slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [10.0, 0.0, 0.0],
                ..Default::default()
            },
            INVALID_SLAB_SLOT,
            0,
        );
        let root_inv = slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [4.0, 0.0, 0.0],
                ..Default::default()
            },
            INVALID_SLAB_SLOT,
            0,
        );
        slabs.propagate_hierarchy_transforms(&mut scene);

        let mut inv_bind = MAT4_IDENTITY;
        inv_bind[12] = -2.0;

        // Joint 0: world-space fast path (10 - 2 = 8); Joint 1: local-space with root_inv (-4 + 10 - 2 = 4).
        let bindings = [
            SkinBoneBinding {
                bone_transform_slot: bone,
                root_inv_slot: INVALID_SLAB_SLOT,
                dst_joint_index: 0,
                _pad: 0,
                inv_bind_matrix: inv_bind,
            },
            SkinBoneBinding {
                bone_transform_slot: bone,
                root_inv_slot: root_inv,
                dst_joint_index: 1,
                _pad: 0,
                inv_bind_matrix: inv_bind,
            },
        ];
        assert_eq!(slabs.compute_skinned_joints(&bindings, &mut scene), 2);
        assert!((scene.skin_joints[0][12] - 8.0).abs() < 1e-5);
        assert!((scene.skin_joints[1][12] - 4.0).abs() < 1e-5);
        assert_eq!(scene.skin_dirty_ranges, vec![(0, 2)]);
    }

    #[test]
    fn apply_delta_recomputes_existing_skinned_joints_when_new_binding_upserts_same_frame() {
        use crate::scene::{
            DELTA_FLAG_BASELINE, OP_SLAB_COMPUTE_SKIN_JOINTS, OP_SLAB_SET_LOCAL_TRS,
            OP_SLAB_UPSERT_NODES, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
        };
        fn build_delta(rev: u32, base_rev: u32, flags: u32, op_count: u32, payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(64 + payload.len());
            out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes()); // epoch
            out.extend_from_slice(&rev.to_le_bytes());
            out.extend_from_slice(&base_rev.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&op_count.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.resize(64, 0);
            out.extend_from_slice(payload);
            out
        }

        let mut scene = RetainedRenderScene::new();
        let mut slabs = SceneSlabs::new();

        // Frame 1: register bone A at x=10 (dst_joint_index = 0) and bone B at x=20.
        let mut p1 = Vec::new();
        p1.extend_from_slice(&(OP_SLAB_UPSERT_NODES as u32).to_le_bytes());
        p1.extend_from_slice(&2u32.to_le_bytes());
        for s in [0u32, 1u32] {
            p1.extend_from_slice(&s.to_le_bytes());
            p1.extend_from_slice(&INVALID_SLAB_SLOT.to_le_bytes());
            p1.extend_from_slice(&0u32.to_le_bytes());
        }
        p1.extend_from_slice(&(OP_SLAB_SET_LOCAL_TRS as u32).to_le_bytes());
        p1.extend_from_slice(&2u32.to_le_bytes());
        for (s, x) in [(0u32, 10.0f32), (1u32, 20.0f32)] {
            p1.extend_from_slice(&s.to_le_bytes());
            for f in [x, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0f32] {
                p1.extend_from_slice(&f.to_le_bytes());
            }
        }
        p1.extend_from_slice(&(OP_SLAB_COMPUTE_SKIN_JOINTS as u32).to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&0u32.to_le_bytes());
        p1.extend_from_slice(&INVALID_SLAB_SLOT.to_le_bytes());
        p1.extend_from_slice(&0u32.to_le_bytes());
        p1.extend_from_slice(&0u32.to_le_bytes());
        for f in MAT4_IDENTITY {
            p1.extend_from_slice(&f.to_le_bytes());
        }
        let d1 = build_delta(1, 0, DELTA_FLAG_BASELINE, 3, &p1);
        scene.apply_scene_delta_with_slabs(&mut slabs, &d1).unwrap();
        assert!((scene.skin_joints[0][12] - 10.0).abs() < 1e-5);

        // Frame 2: move bone 0 to x=35 AND simultaneously bind dst_joint_index=1 -> bone 1.
        let mut p2 = Vec::new();
        p2.extend_from_slice(&(OP_SLAB_SET_LOCAL_TRS as u32).to_le_bytes());
        p2.extend_from_slice(&1u32.to_le_bytes());
        p2.extend_from_slice(&0u32.to_le_bytes());
        for f in [35.0f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0f32] {
            p2.extend_from_slice(&f.to_le_bytes());
        }
        p2.extend_from_slice(&(OP_SLAB_COMPUTE_SKIN_JOINTS as u32).to_le_bytes());
        p2.extend_from_slice(&1u32.to_le_bytes());
        p2.extend_from_slice(&1u32.to_le_bytes());
        p2.extend_from_slice(&INVALID_SLAB_SLOT.to_le_bytes());
        p2.extend_from_slice(&1u32.to_le_bytes());
        p2.extend_from_slice(&0u32.to_le_bytes());
        for f in MAT4_IDENTITY {
            p2.extend_from_slice(&f.to_le_bytes());
        }
        let d2 = build_delta(2, 1, 0, 2, &p2);
        scene.apply_scene_delta_with_slabs(&mut slabs, &d2).unwrap();
        assert!((scene.skin_joints[0][12] - 35.0).abs() < 1e-5);
        assert!((scene.skin_joints[1][12] - 20.0).abs() < 1e-5);
    }
}

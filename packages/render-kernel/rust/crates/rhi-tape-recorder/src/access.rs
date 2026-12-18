//! Per-capture Read-Before-Write (RBW) vs Write-Before-Read (WBR) access tracking for
//! pre-capture buffers and textures.
//!
//! Runs exclusively while `Recording` (`0` idle cost). Conservative soundness rules:
//! - Any read, `LoadOp::Load`, partial write, `ReadWrite` storage binding, or `WriteOnly`
//!   storage texture (which may only touch sparse dirty tiles) classifies as `ReadBeforeWrite`.
//! - Only a provable full-resource overwrite before first read (full `writeBuffer`, full
//!   `copyBufferToBuffer`, full `clearBuffer`, or clearing/overwriting every `(layer, mip)`
//!   subresource of a texture) classifies as `WriteBeforeRead`.

use std::collections::{HashMap, HashSet};

use wgpu::wgt;

use crate::resource_table::{
    BindingAccess, EntryId, ResourceNamespace, ResourceTable, TextureViewMeta,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum FirstAccess {
    #[default]
    Untouched,
    ReadBeforeWrite,
    WriteBeforeRead,
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ResourceAccessRecord {
    pub first_access: FirstAccess,
    pub has_read: bool,
    pub written_during_capture: bool,
    pub written_after_read: bool,
    pub written_by_gpu: bool,
    /// Bitmask of `(layer * mip_level_count + mip)` subresources fully overwritten while
    /// `first_access == Untouched` (for textures with `<= 64` total subresources, e.g. CSM arrays).
    cleared_subresource_mask: u64,
}

#[derive(Debug, Default)]
pub(crate) struct AccessTracker {
    records: HashMap<EntryId, ResourceAccessRecord>,
}

impl AccessTracker {
    pub fn get(&self, entry_id: EntryId) -> ResourceAccessRecord {
        self.records.get(&entry_id).copied().unwrap_or_default()
    }

    #[inline]
    fn is_pre_capture_data_resource(table: &ResourceTable, entry_id: EntryId) -> bool {
        table.entries.get(&entry_id).is_some_and(|e| {
            !e.created_during_capture
                && matches!(
                    e.namespace,
                    ResourceNamespace::Buffer | ResourceNamespace::Texture
                )
        })
    }

    #[inline]
    fn record_write(&mut self, entry_id: EntryId, by_gpu: bool) -> &mut ResourceAccessRecord {
        let rec = self.records.entry(entry_id).or_default();
        rec.written_during_capture = true;
        if by_gpu {
            rec.written_by_gpu = true;
        }
        if rec.has_read {
            rec.written_after_read = true;
        }
        rec
    }

    pub fn note_read(&mut self, table: &ResourceTable, entry_id: EntryId) {
        if !Self::is_pre_capture_data_resource(table, entry_id) {
            return;
        }
        let rec = self.records.entry(entry_id).or_default();
        rec.has_read = true;
        if rec.first_access == FirstAccess::Untouched {
            rec.first_access = FirstAccess::ReadBeforeWrite;
        }
    }

    pub fn note_partial_write(&mut self, table: &ResourceTable, entry_id: EntryId, by_gpu: bool) {
        if !Self::is_pre_capture_data_resource(table, entry_id) {
            return;
        }
        let rec = self.record_write(entry_id, by_gpu);
        if rec.first_access == FirstAccess::Untouched {
            rec.first_access = FirstAccess::ReadBeforeWrite;
        }
    }

    pub fn note_full_buffer_write(
        &mut self,
        table: &ResourceTable,
        entry_id: EntryId,
        by_gpu: bool,
    ) {
        if !Self::is_pre_capture_data_resource(table, entry_id) {
            return;
        }
        let rec = self.record_write(entry_id, by_gpu);
        if rec.first_access == FirstAccess::Untouched {
            rec.first_access = FirstAccess::WriteBeforeRead;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn note_texture_subresources_full_write(
        &mut self,
        table: &ResourceTable,
        tex_id: EntryId,
        base_layer: u32,
        layer_count: u32,
        base_mip: u32,
        mip_count: u32,
        by_gpu: bool,
    ) {
        let Some(entry) = table.entries.get(&tex_id) else {
            return;
        };
        if entry.created_during_capture || entry.namespace != ResourceNamespace::Texture {
            return;
        }
        let Some(meta) = entry.texture_meta else {
            return;
        };
        let rec = self.record_write(tex_id, by_gpu);
        if rec.first_access != FirstAccess::Untouched {
            return;
        }

        let total_layers = meta.depth_or_array_layers.max(1);
        let total_mips = meta.mip_level_count.max(1);
        if base_layer == 0
            && layer_count >= total_layers
            && base_mip == 0
            && mip_count >= total_mips
        {
            rec.first_access = FirstAccess::WriteBeforeRead;
            return;
        }

        let total_sub = (total_layers as u64).saturating_mul(total_mips as u64);
        if total_sub == 0 || total_sub > 64 {
            rec.first_access = FirstAccess::ReadBeforeWrite;
            return;
        }

        let end_layer = base_layer.saturating_add(layer_count).min(total_layers);
        let end_mip = base_mip.saturating_add(mip_count).min(total_mips);
        for l in base_layer..end_layer {
            for m in base_mip..end_mip {
                let bit = (l as u64) * (total_mips as u64) + (m as u64);
                if bit < 64 {
                    rec.cleared_subresource_mask |= 1u64 << bit;
                }
            }
        }
        let all_mask = if total_sub == 64 {
            u64::MAX
        } else {
            (1u64 << total_sub) - 1
        };
        if rec.cleared_subresource_mask == all_mask {
            rec.first_access = FirstAccess::WriteBeforeRead;
        }
    }

    pub fn note_render_attachment_clear(
        &mut self,
        table: &ResourceTable,
        vm: TextureViewMeta,
        depth_slice: Option<u32>,
    ) {
        let Some(tex_meta) = table
            .entries
            .get(&vm.parent_texture_id)
            .and_then(|e| e.texture_meta)
        else {
            return;
        };
        if tex_meta.dimension == wgt::TextureDimension::D3 {
            if let Some(z) = depth_slice {
                self.note_texture_subresources_full_write(
                    table,
                    vm.parent_texture_id,
                    z,
                    1,
                    vm.base_mip_level,
                    1,
                    true,
                );
            } else if tex_meta.depth_or_array_layers <= 1 {
                self.note_texture_subresources_full_write(
                    table,
                    vm.parent_texture_id,
                    0,
                    1,
                    vm.base_mip_level,
                    1,
                    true,
                );
            } else {
                self.note_partial_write(table, vm.parent_texture_id, true);
            }
        } else {
            let layer_count = vm.array_layer_count.unwrap_or_else(|| {
                tex_meta
                    .depth_or_array_layers
                    .saturating_sub(vm.base_array_layer)
            });
            let mip_count = vm
                .mip_level_count
                .unwrap_or_else(|| tex_meta.mip_level_count.saturating_sub(vm.base_mip_level));
            self.note_texture_subresources_full_write(
                table,
                vm.parent_texture_id,
                vm.base_array_layer,
                layer_count,
                vm.base_mip_level,
                mip_count,
                true,
            );
        }
    }

    pub fn note_as_build_deps_read(&mut self, table: &ResourceTable, as_entry_id: EntryId) {
        let mut stack = vec![as_entry_id];
        let mut visited = HashSet::new();
        while let Some(id) = stack.pop() {
            if !visited.insert(id) {
                continue;
            }
            let Some(entry) = table.entries.get(&id) else {
                continue;
            };
            match entry.namespace {
                ResourceNamespace::Buffer | ResourceNamespace::Texture => {
                    self.note_read(table, id);
                }
                ResourceNamespace::Blas | ResourceNamespace::Tlas => {
                    if let Some(build) = &entry.last_as_build {
                        for &dep in &build.build_deps {
                            stack.push(dep);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    pub fn note_bind_group_access(&mut self, table: &ResourceTable, bg_entry_id: EntryId) {
        let Some(bg_ent) = table.entries.get(&bg_entry_id) else {
            return;
        };
        for &(res_id, access) in &bg_ent.bg_resource_access {
            match access {
                BindingAccess::Read => {
                    if table
                        .entries
                        .get(&res_id)
                        .is_some_and(|e| e.namespace == ResourceNamespace::Tlas)
                    {
                        self.note_as_build_deps_read(table, res_id);
                    } else {
                        self.note_read(table, res_id);
                    }
                }
                BindingAccess::Write => {
                    // StorageTexture WriteOnly may only write dirty tiles/regions (e.g. Surface Cache).
                    self.note_partial_write(table, res_id, true);
                }
                BindingAccess::ReadWrite => {
                    self.note_read(table, res_id);
                    self.note_partial_write(table, res_id, true);
                }
            }
        }
    }
}

// Copyright 2025 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Transient resource trimming, GPU memory accounting, intermediate layer texture sizing,
//! and dynamic resource/atlas texture growth for the `wgpu` backend.

use super::{
    GpuResources, Programs, Renderer, create_arena_buffer,
    create_filter_original_texture_bind_group,
};
use crate::{
    filter::FilterContext, gradient_cache::GradientRampCache, render::common::ScratchTexture,
    schedule::Schedule,
};
use vello_common::geometry::SizeU16;
use wgpu::{Device, Extent3d, Texture, TextureView, TextureViewDescriptor};

impl Renderer {
    /// Returns the estimated GPU memory (in bytes) currently retained by this renderer's
    /// atlas, intermediate layer/scratch, data textures, and strip/instance arenas.
    pub fn gpu_memory_bytes(&self) -> u64 {
        let r = &self.programs.resources;
        let tex_bytes = |t: &Texture, bpp: u64| -> u64 {
            let ext = t.size();
            u64::from(ext.width)
                .saturating_mul(u64::from(ext.height))
                .saturating_mul(bpp)
        };
        let mut total = 0u64;
        for t in &r.atlas_textures {
            total = total.saturating_add(tex_bytes(t, 4));
        }
        for parity in &r.layer_textures {
            for view in parity {
                total = total.saturating_add(tex_bytes(view.texture(), 4));
            }
        }
        if let Some(ref scratch) = r.scratch_texture {
            total = total.saturating_add(tex_bytes(scratch.get().texture(), 4));
        }
        total = total.saturating_add(tex_bytes(&r.alphas_texture, 16));
        total = total.saturating_add(tex_bytes(&r.encoded_paints_texture, 16));
        total = total.saturating_add(tex_bytes(&r.filter_data_texture, 16));
        total = total.saturating_add(tex_bytes(&r.gradient_texture, 4));
        total = total.saturating_add(self.programs.strips_arena.capacity);
        for slab in &self.programs.instance_arena.slabs {
            total = total.saturating_add(slab.capacity);
        }
        total
    }

    /// Releases transient intermediate layer/scratch textures, layer bind-group caches, and
    /// dynamic strip/instance arenas, resetting the intermediate texture size to
    /// `layers_config.min_texture_size`. Persistent glyph/image atlases are preserved so
    /// caller-owned [`crate::Resources`] caches remain valid.
    ///
    /// Callers should ensure in-flight GPU work referencing these textures has drained first.
    /// Returns the estimated GPU bytes freed.
    pub fn trim_transient_textures(&mut self, device: &Device) -> u64 {
        let freed = self
            .programs
            .trim_transient_textures(device, self.layers_config.min_texture_size);
        self.encoded_paints.clear();
        self.encoded_paints.shrink_to_fit();
        self.paint_idxs.clear();
        self.paint_idxs.shrink_to_fit();
        #[cfg(feature = "text")]
        {
            self.atlas_clear_scratch.clear();
            self.atlas_clear_scratch.shrink_to_fit();
        }
        freed
    }
}

impl Programs {
    pub(super) fn create_intermediate_texture(
        device: &Device,
        size: SizeU16,
        label: &'static str,
    ) -> TextureView {
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: Extent3d {
                width: u32::from(size.width()),
                height: u32::from(size.height()),
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });

        texture.create_view(&TextureViewDescriptor::default())
    }

    pub(super) fn prepare_intermediate_textures(&mut self, device: &Device, schedule: &Schedule) {
        let requirements = schedule.intermediate_texture_requirements();
        let texture_size = requirements.size;
        let current_size = self.resources.texture_size;
        let allocations = requirements.allocations;
        let layer_pages = allocations.layer_pages;
        let scratch_required = allocations.scratch;
        let size_changed = current_size != texture_size;

        if size_changed {
            self.resources.layer_config_buffer.destroy();
            self.resources.layer_config_buffer = Self::create_config_buffer(
                device,
                u32::from(texture_size.width()),
                u32::from(texture_size.height()),
                self.resources.resource_texture_dimension_2d,
            );
        }

        for (index, textures) in self.resources.layer_textures.iter_mut().enumerate() {
            let required_page_count = layer_pages[index];
            // Note: Currently, `texture_size` only grows across frames, so if this condition
            // is true it means that the new required size is larger than what we currently have.
            if size_changed {
                for texture in textures.iter_mut() {
                    texture.texture().destroy();
                    *texture = Self::create_intermediate_texture(
                        device,
                        texture_size,
                        "Layer Intermediate Texture",
                    );
                }
            }

            textures.extend((textures.len()..required_page_count).map(|_| {
                Self::create_intermediate_texture(
                    device,
                    texture_size,
                    "Layer Intermediate Texture",
                )
            }));
        }
        let scratch_changed = (self.resources.scratch_texture.is_some() && size_changed)
            || (self.resources.scratch_texture.is_none() && scratch_required);
        if scratch_changed {
            if let Some(old_scratch) = self.resources.scratch_texture.take() {
                old_scratch.get().texture().destroy();
            }
            self.resources.scratch_texture = Some(ScratchTexture::new(
                Self::create_intermediate_texture(device, texture_size, "Scratch Texture"),
            ));
        }

        self.resources.texture_size = texture_size;

        if size_changed {
            self.clear_layer_bind_group_caches();
        }

        if scratch_changed {
            self.update_scratch_bind_groups(device);
        }
    }

    pub(super) fn clear_layer_bind_group_caches(&mut self) {
        self.strip_layer_bind_groups.clear();
        self.blend_layer_bind_groups.clear();
        self.filter_pair_bind_groups.clear();
    }

    pub(super) fn trim_transient_textures(
        &mut self,
        device: &Device,
        min_texture_size: SizeU16,
    ) -> u64 {
        let mut freed = 0u64;
        self.clear_layer_bind_group_caches();
        for textures in &mut self.resources.layer_textures {
            for view in textures.drain(..) {
                let tex = view.texture();
                let ext = tex.size();
                freed = freed.saturating_add(
                    u64::from(ext.width)
                        .saturating_mul(u64::from(ext.height))
                        .saturating_mul(4),
                );
                tex.destroy();
            }
            textures.shrink_to_fit();
        }
        if let Some(old_scratch) = self.resources.scratch_texture.take() {
            let tex = old_scratch.get().texture();
            let ext = tex.size();
            freed = freed.saturating_add(
                u64::from(ext.width)
                    .saturating_mul(u64::from(ext.height))
                    .saturating_mul(4),
            );
            tex.destroy();
            self.resources.filter_original_bind_group = create_filter_original_texture_bind_group(
                device,
                &self.filter_input_bind_group_layouts[1],
                &self.resources.placeholder_external_texture_view,
            );
            self.resources.scratch_copy_bind_group = Self::create_copy_bind_group(
                device,
                &self.copy_bind_group_layout,
                &self.resources.placeholder_external_texture_view,
            );
        }
        if self.resources.texture_size != min_texture_size {
            self.resources.layer_config_buffer.destroy();
            self.resources.layer_config_buffer = Self::create_config_buffer(
                device,
                u32::from(min_texture_size.width()),
                u32::from(min_texture_size.height()),
                self.resources.resource_texture_dimension_2d,
            );
            self.resources.texture_size = min_texture_size;
        }
        if self.strips_arena.capacity > 0 {
            freed = freed.saturating_add(self.strips_arena.capacity);
            self.strips_arena.buffer.destroy();
            self.strips_arena.buffer = create_arena_buffer(device, 0);
            self.strips_arena.capacity = 0;
            self.strips_arena.cursor = 0;
        }
        self.strips_arena.staging.clear();
        self.strips_arena.staging.shrink_to_fit();
        for slab in self.instance_arena.slabs.drain(..) {
            freed = freed.saturating_add(slab.capacity);
            slab.buffer.destroy();
        }
        self.instance_arena.slabs.shrink_to_fit();
        self.instance_arena.active = 0;
        self.instance_arena.cursor = 0;
        self.instance_arena.total_used = 0;
        self.encoded_paints_data.clear();
        self.encoded_paints_data.shrink_to_fit();
        self.filter_data.clear();
        self.filter_data.shrink_to_fit();
        freed
    }

    pub(super) fn update_scratch_bind_groups(&mut self, device: &Device) {
        let scratch_view = self.resources.scratch_view();
        let filter_original_bind_group = create_filter_original_texture_bind_group(
            device,
            &self.filter_input_bind_group_layouts[1],
            scratch_view,
        );
        let scratch_copy_bind_group =
            Self::create_copy_bind_group(device, &self.copy_bind_group_layout, scratch_view);

        self.resources.filter_original_bind_group = filter_original_bind_group;
        self.resources.scratch_copy_bind_group = scratch_copy_bind_group;
    }

    pub(super) fn maybe_resize_filter_tex(
        &mut self,
        device: &Device,
        resource_texture_dimension_2d: u32,
        filter_context: &FilterContext,
    ) {
        let Some(required_filter_height) =
            filter_context.required_filter_data_height(resource_texture_dimension_2d)
        else {
            return;
        };
        debug_assert!(
            self.resources.filter_data_texture.width() == resource_texture_dimension_2d,
            "Filter texture width must match resource texture dimensions"
        );
        let current_filter_height = self.resources.filter_data_texture.height();
        if required_filter_height > current_filter_height {
            let required_filter_size =
                (resource_texture_dimension_2d * required_filter_height) << 4;
            self.filter_data.resize(required_filter_size as usize, 0);

            let filter_texture = Self::create_filter_data_texture(
                device,
                resource_texture_dimension_2d,
                required_filter_height,
            );
            self.resources.filter_data_texture.destroy();
            self.resources.filter_data_texture = filter_texture;
            self.resources.filter_base_bind_group = Self::create_filter_base_bind_group(
                device,
                &self.filter_bind_group_layout,
                &self
                    .resources
                    .filter_data_texture
                    .create_view(&TextureViewDescriptor::default()),
            );
        }
    }

    /// Update the alpha texture size if needed.
    pub(super) fn maybe_resize_alphas_tex(
        &mut self,
        device: &Device,
        resource_texture_dimension_2d: u32,
        alphas_len: usize,
    ) {
        let required_alpha_height = u32::try_from(alphas_len)
            .unwrap()
            // There are 16 1-byte alpha values per texel.
            .div_ceil(resource_texture_dimension_2d << 4);
        debug_assert!(
            self.resources.alphas_texture.width() == resource_texture_dimension_2d,
            "Alpha texture width must match resource texture dimensions"
        );
        let current_alpha_height = self.resources.alphas_texture.height();
        if required_alpha_height > current_alpha_height {
            // We need to resize the alpha texture to fit the new alpha data.
            assert!(
                required_alpha_height <= resource_texture_dimension_2d,
                "Alpha texture height exceeds resource texture dimensions"
            );

            // The alpha texture encodes 16 1-byte alpha values per texel, with 4 alpha values packed in each channel
            let alphas_texture = Self::create_alphas_texture(
                device,
                resource_texture_dimension_2d,
                required_alpha_height,
            );
            self.resources.alphas_texture.destroy();
            self.resources.alphas_texture = alphas_texture;
            self.strip_layer_bind_groups.clear();
            self.blend_layer_bind_groups.clear();
        }
    }

    /// Update the encoded paints texture size if needed.
    pub(super) fn maybe_resize_encoded_paints_tex(
        &mut self,
        device: &Device,
        resource_texture_dimension_2d: u32,
        paint_idxs: &[u32],
    ) {
        let required_texels = paint_idxs.last().unwrap();
        let required_encoded_paints_height =
            required_texels.div_ceil(resource_texture_dimension_2d);
        debug_assert!(
            self.resources.encoded_paints_texture.width() == resource_texture_dimension_2d,
            "Encoded paints texture width must match resource texture dimensions"
        );
        let current_encoded_paints_height = self.resources.encoded_paints_texture.height();
        if required_encoded_paints_height > current_encoded_paints_height {
            assert!(
                required_encoded_paints_height <= resource_texture_dimension_2d,
                "Encoded paints texture height exceeds resource texture dimensions"
            );
            let required_encoded_paints_size =
                (resource_texture_dimension_2d * required_encoded_paints_height) << 4;
            self.encoded_paints_data
                .resize(required_encoded_paints_size as usize, 0);
            let encoded_paints_texture = Self::create_encoded_paints_texture(
                device,
                resource_texture_dimension_2d,
                required_encoded_paints_height,
            );
            self.resources.encoded_paints_texture.destroy();
            self.resources.encoded_paints_texture = encoded_paints_texture;

            // Since the encoded paints texture has changed, we need to update the strip bind groups.
            self.resources.encoded_paints_bind_group = Self::create_encoded_paints_bind_group(
                device,
                &self.encoded_paints_bind_group_layout,
                &self
                    .resources
                    .encoded_paints_texture
                    .create_view(&TextureViewDescriptor::default()),
            );
        }
    }

    /// Update the gradient texture size if needed.
    pub(super) fn maybe_resize_gradient_tex(
        &mut self,
        device: &Device,
        resource_texture_dimension_2d: u32,
        gradient_cache: &GradientRampCache,
    ) {
        let gradient_pixels = (gradient_cache.luts_size() / 4) as u32; // 4 bytes per RGBA8 pixel
        let required_gradient_height = gradient_pixels.div_ceil(resource_texture_dimension_2d);
        debug_assert!(
            self.resources.gradient_texture.width() == resource_texture_dimension_2d,
            "Gradient texture width must match resource texture dimensions"
        );
        let current_gradient_height = self.resources.gradient_texture.height();
        if required_gradient_height > current_gradient_height {
            assert!(
                required_gradient_height <= resource_texture_dimension_2d,
                "Gradient texture height exceeds resource texture dimensions"
            );
            let gradient_texture = Self::create_gradient_texture(
                device,
                resource_texture_dimension_2d,
                required_gradient_height,
            );
            self.resources.gradient_texture.destroy();
            self.resources.gradient_texture = gradient_texture;

            // Since the gradient texture has changed, we need to update the gradient bind group.
            self.resources.gradient_bind_group = Self::create_gradient_bind_group(
                device,
                &self.gradient_bind_group_layout,
                &self
                    .resources
                    .gradient_texture
                    .create_view(&TextureViewDescriptor::default()),
            );
        }
    }

    /// Create any newly allocated atlas textures.
    pub(super) fn maybe_create_atlas_textures(
        device: &Device,
        resources: &mut GpuResources,
        required_atlas_count: u32,
    ) {
        let (width, height) = resources.atlas_size;
        while resources.atlas_textures.len() < required_atlas_count as usize {
            let texture = Self::create_atlas_texture(device, width, height);
            let texture_view = texture.create_view(&TextureViewDescriptor::default());
            resources.atlas_textures.push(texture);
            resources.atlas_texture_views.push(texture_view);
        }
    }
}

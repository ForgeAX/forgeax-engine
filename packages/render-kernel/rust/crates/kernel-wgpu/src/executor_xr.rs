//! OpenXR presentation, multiview execution, UI quad layer upload, and eye readback
//! methods for `WgpuKernelExecutor`.

#[allow(unused_imports)]
use super::*;

impl WgpuKernelExecutor {
    /// Constructs a `WgpuKernelExecutor` from an externally created Vulkan/wgpu device
    /// (e.g., OpenXR `XR_KHR_vulkan_enable2` wrapped via `wgpu_hal::vulkan::Instance::from_raw`
    /// and `Adapter::device_from_raw`), reusing all 4-BGL scene state and pipeline/SPIR-V caches.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_external_device(
        adapter: Option<wgpu::Adapter>,
        device: wgpu::Device,
        queue: wgpu::Queue,
        xr_presentation: Option<crate::xr_presentation::OpenXrPresentationState>,
    ) -> Result<Self, NativeKernelError> {
        let (adapter_name, backend_name, adapter_driver, adapter_driver_info) =
            match adapter.as_ref() {
                Some(a) => {
                    let info = a.get_info();
                    (
                        info.name,
                        format!("{:?}", info.backend),
                        info.driver,
                        info.driver_info,
                    )
                }
                None => (
                    "external-openxr-device".to_owned(),
                    "ExternalVulkan".to_owned(),
                    String::new(),
                    String::new(),
                ),
            };
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        let rhi_tape_recorder = Some(
            forgeax_rhi_tape_recorder::RhiTapeRecorderController::install(
                &device,
                wgpu::TextureFormat::Rgba8Unorm,
            ),
        );
        let scene_4bgl = Self::init_scene_4bgl(adapter.as_ref(), &device, &queue, None, None);
        let pipeline_cache = adapter
            .as_ref()
            .and_then(|a| crate::pipeline_cache::PersistentPipelineCache::load(a, &device));
        let spirv_cache = adapter
            .as_ref()
            .and_then(|a| crate::spirv_cache::PersistentSpirvCache::new_for_adapter(a, &device));
        let shader_compiler = std::sync::Arc::new(SharedShaderCompiler::new(
            device.clone(),
            adapter.as_ref().map(|a| a.get_info().backend),
            spirv_cache,
        ));
        let xr_color_format = xr_presentation.as_ref().map(|x| x.color_format);
        Ok(Self {
            adapter,
            device_features: device.features(),
            device,
            queue,
            adapter_name,
            backend_name,
            adapter_driver,
            adapter_driver_info,
            pass_timing: None,
            next_pass_timing_ticket: 1,
            pass_labels: std::sync::Arc::default(),
            scene_4bgl,
            hzb_occlusion: None,
            hzb_two_phase_pending: None,
            scene_accel: SceneAccelerationState::new(),
            scene_accel_requested_this_frame: false,
            scene_accel_ever_used: false,
            #[cfg(not(target_arch = "wasm32"))]
            surface_cache: crate::surface_cache::SurfaceCacheState::new(),
            #[cfg(not(target_arch = "wasm32"))]
            runtime_card_template_builds: 0,
            #[cfg(not(target_arch = "wasm32"))]
            rt_sync_readbacks: 0,
            executed_frame_count: 0,
            surface: None,
            xr_presentation,
            xr_color_format,
            host_surface_format: None,
            surface_suspended: false,
            surface_presents: 0,
            device_generation: 1,
            recovery_count: 0,
            meshes: SlotVec::new(),
            textures: HashMap::new(),
            borrowed_textures: HashSet::new(),
            dynamic_textures: HashMap::new(),
            buffers: HashMap::new(),
            buffer_write_gen: HashMap::new(),
            next_buffer_write_gen: 1,
            material_rt_wpo_shaders: HashMap::new(),
            samplers: HashMap::new(),
            sampler_address_modes: HashMap::new(),
            shaders: HashMap::new(),
            materials: SlotVec::new(),
            pool_textures: HashMap::new(),
            pso_by_key: HashMap::new(),
            pso_by_key_msaa: HashMap::new(),
            pso_by_key_fmt: HashMap::new(),
            pso_by_slot: Vec::new(),
            pso_by_slot_overflow: HashMap::new(),
            pso_by_slot_msaa: Vec::new(),
            pso_by_slot_msaa_overflow: HashMap::new(),
            frame_binding_sets: HashMap::new(),
            frame_bg_cache: Vec::new(),
            frame_bg_index: HashMap::new(),
            pass_fullscreen_bgs: Vec::new(),
            pass_shadow_bgs: Vec::new(),
            pass_fss_view_bgs: Vec::new(),
            pass_custom_bgs: Vec::new(),
            pass_compute_bgs: Vec::new(),
            frame_uniform_buffer: None,
            frame_uniform_capacity: 0,
            mipgen_shader: None,
            mipgen_sampler: None,
            mipgen_pipelines: HashMap::new(),
            pending_readbacks: HashMap::new(),
            work_done_requested: 0,
            work_done_completed: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
            pending_staging_bytes: 0,
            pending_destroy_bytes: 0,
            pending_purge_bytes: 0,
            peak_mesh_retiring_bytes: 0,
            in_flight_submissions: VecDeque::new(),
            pipeline_cache,
            shader_compiler,
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
            #[cfg(feature = "vello-gpu")]
            ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass::default(),
            #[cfg(feature = "vello-gpu")]
            ui_compositor: crate::ui_compositor::UiCompositorHost::default(),
            #[cfg(feature = "vello-gpu")]
            pending_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_rasterized: false,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_had_live_backdrop: false,
            #[cfg(feature = "vello-gpu")]
            vello_ui_raster_count: 0,
            #[cfg(feature = "vello-gpu")]
            ui_oracle_config: crate::ui_oracle::KernelUiOracleConfig::from_env(),
            last_exec_breakdown: FrameExecBreakdown::default(),
            #[cfg(feature = "vello-gpu")]
            frame_vello_ui_ns: 0,
            frame_uploads: crate::staging_ring::FrameUploadStaging::new(),
            observed_opaque_pass: None,
            observed_transparent_pass: None,
            pso_prewarm_resource_gen: 0,
            last_prewarmed_resource_gen: 0,
            last_prewarmed_object_count: 0,
            compiled_psos_this_frame: 0,
            #[cfg(test)]
            debug_bind_counts: std::cell::Cell::new((0, 0, 0)),
            #[cfg(test)]
            debug_compute_bg_binds: std::cell::Cell::new(0),
            mobile_post_trim_sync_frames: 0,
            split_layout_intern: HashMap::new(),
            next_split_layout_id: 1,
            prewarm_scratch: super::executor_memory::PrewarmScratch::default(),
            frame_batch: FrameBatchState::default(),
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_capture_scope_depth: 0,
        })
    }

    pub fn attach_openxr_presentation(
        &mut self,
        xr: crate::xr_presentation::OpenXrPresentationState,
    ) {
        self.xr_color_format = Some(xr.color_format);
        self.xr_presentation = Some(xr);
    }

    pub fn detach_openxr_presentation(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        Self::poll_device_on(&self.device);
        self.xr_presentation = None;
        self.xr_color_format = None;
    }

    pub fn wait_openxr_frame(
        &mut self,
    ) -> Result<crate::xr_presentation::OpenXrWaitedFrame, NativeKernelError> {
        let xr = self.xr_presentation.as_mut().ok_or_else(|| {
            NativeKernelError::SurfaceError("no OpenXR presentation attached".to_owned())
        })?;
        xr.driver
            .wait_frame()
            .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))
    }

    /// Executes one OpenXR stereo frame (Phase 1 dual-pass into 2-layer `D2Array`
    /// swapchain) enforcing strict `frame_token` matching and `begin_frame`/`end_frame`
    /// pairing even when `should_render == false`.
    pub fn execute_openxr_eye_streams(
        &mut self,
        frame_token: u64,
        predicted_display_time_ns: i64,
        should_render: bool,
        left_stream: (&[u32], &[u8]),
        right_stream: (&[u32], &[u8]),
    ) -> Result<crate::xr_presentation::OpenXrExecutedFrame, NativeKernelError> {
        let mut xr = self.xr_presentation.take().ok_or_else(|| {
            NativeKernelError::SurfaceError("no OpenXR presentation attached".to_owned())
        })?;
        let result = (|| {
            xr.driver
                .begin_frame(frame_token)
                .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;

            let mut color_image_index = None;
            let mut left_draws = 0u32;
            let mut right_draws = 0u32;

            if should_render {
                let (c_idx, d_idx) = xr
                    .driver
                    .acquire_projection_images()
                    .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;
                let img = xr.color_images.get(c_idx as usize).ok_or_else(|| {
                    NativeKernelError::SurfaceError(format!(
                        "OpenXR color swapchain index {c_idx} out of bounds ({})",
                        xr.color_images.len()
                    ))
                })?;
                let depth_img = match d_idx {
                    Some(di) => Some(xr.depth_images.get(di as usize).ok_or_else(|| {
                        NativeKernelError::SurfaceError(format!(
                            "OpenXR depth swapchain index {di} out of bounds ({})",
                            xr.depth_images.len()
                        ))
                    })?),
                    None => None,
                };
                let exec_res = (|| {
                    let ld = self.execute_physical_stream_with_targets(
                        left_stream.0,
                        left_stream.1,
                        Some(&img.eye_views[0]),
                        depth_img.map(|d| &d.eye_views[0]),
                    )?;
                    let rd = self.execute_physical_stream_with_targets(
                        right_stream.0,
                        right_stream.1,
                        Some(&img.eye_views[1]),
                        depth_img.map(|d| &d.eye_views[1]),
                    )?;
                    Ok::<(u32, u32), NativeKernelError>((ld, rd))
                })();
                let rel_res = xr
                    .driver
                    .release_projection_images()
                    .map_err(|e| NativeKernelError::SurfaceError(e.to_string()));
                let (ld, rd) = exec_res?;
                rel_res?;
                left_draws = ld;
                right_draws = rd;
                color_image_index = Some(c_idx);
                #[cfg(not(target_arch = "wasm32"))]
                Self::poll_device_on(&self.device);
                self.surface_presents += 1;
            }

            xr.driver
                .end_frame(&crate::xr_presentation::OpenXrFrameSubmitDesc {
                    frame_token,
                    predicted_display_time_ns,
                    should_render,
                    submit_depth: xr.depth_format.is_some(),
                    ui_layer_count: xr.ui_layers.len() as u32,
                })
                .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;

            Ok(crate::xr_presentation::OpenXrExecutedFrame {
                frame_token,
                rendered: should_render,
                color_image_index,
                left_draws,
                right_draws,
            })
        })();
        self.xr_presentation = Some(xr);
        result
    }

    /// Executes one OpenXR stereo frame via **Phase 2 Single-Pass Multiview**
    /// (`multiview_mask = 0b11` writing both `D2Array` layers in a single pass via
    /// `@builtin(view_index)`). Fails closed with `xr-feature-not-enabled` when the
    /// active GPU device does not expose `wgpu::Features::MULTIVIEW`.
    pub fn execute_openxr_multiview_stream(
        &mut self,
        frame_token: u64,
        predicted_display_time_ns: i64,
        should_render: bool,
        multiview_stream: (&[u32], &[u8]),
    ) -> Result<crate::xr_presentation::OpenXrExecutedFrame, NativeKernelError> {
        if should_render && !self.device_features.contains(wgpu::Features::MULTIVIEW) {
            return Err(NativeKernelError::SurfaceError(
                "xr-feature-not-enabled: wgpu::Features::MULTIVIEW is not enabled on this device"
                    .to_owned(),
            ));
        }
        let mut xr = self.xr_presentation.take().ok_or_else(|| {
            NativeKernelError::SurfaceError("no OpenXR presentation attached".to_owned())
        })?;
        let result = (|| {
            xr.driver
                .begin_frame(frame_token)
                .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;

            let mut color_image_index = None;
            let mut draws = 0u32;

            if should_render {
                let (c_idx, d_idx) = xr
                    .driver
                    .acquire_projection_images()
                    .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;
                let img = xr.color_images.get(c_idx as usize).ok_or_else(|| {
                    NativeKernelError::SurfaceError(format!(
                        "OpenXR color swapchain index {c_idx} out of bounds ({})",
                        xr.color_images.len()
                    ))
                })?;
                let depth_img = match d_idx {
                    Some(di) => Some(xr.depth_images.get(di as usize).ok_or_else(|| {
                        NativeKernelError::SurfaceError(format!(
                            "OpenXR depth swapchain index {di} out of bounds ({})",
                            xr.depth_images.len()
                        ))
                    })?),
                    None => None,
                };
                let exec_res = self.execute_physical_stream_with_targets(
                    multiview_stream.0,
                    multiview_stream.1,
                    Some(&img.multiview_view),
                    depth_img.map(|d| &d.multiview_view),
                );
                let rel_res = xr
                    .driver
                    .release_projection_images()
                    .map_err(|e| NativeKernelError::SurfaceError(e.to_string()));
                draws = exec_res?;
                rel_res?;
                color_image_index = Some(c_idx);
                #[cfg(not(target_arch = "wasm32"))]
                Self::poll_device_on(&self.device);
                self.surface_presents += 1;
            }

            xr.driver
                .end_frame(&crate::xr_presentation::OpenXrFrameSubmitDesc {
                    frame_token,
                    predicted_display_time_ns,
                    should_render,
                    submit_depth: xr.depth_format.is_some(),
                    ui_layer_count: xr.ui_layers.len() as u32,
                })
                .map_err(|e| NativeKernelError::SurfaceError(e.to_string()))?;

            Ok(crate::xr_presentation::OpenXrExecutedFrame {
                frame_token,
                rendered: should_render,
                color_image_index,
                left_draws: draws,
                right_draws: draws,
            })
        })();
        self.xr_presentation = Some(xr);
        result
    }

    /// Uploads/rasterizes an OpenXR UI Quad Layer (`XrCompositionLayerQuad`) ONLY
    /// when `dirty == true` or the layer has not yet produced valid content.
    /// Static HUD frames skip GPU work and keep `raster_count` constant (`0` incremental cost).
    pub fn update_openxr_ui_layer_rgba(
        &mut self,
        layer_id: u32,
        dirty: bool,
        rgba_pixels: Option<&[u8]>,
    ) -> Result<bool, NativeKernelError> {
        let xr = self.xr_presentation.as_mut().ok_or_else(|| {
            NativeKernelError::SurfaceError("no OpenXR presentation attached".to_owned())
        })?;
        let layer = xr.ui_layers.get_mut(&layer_id).ok_or_else(|| {
            NativeKernelError::SurfaceError(format!("unknown OpenXR UI layer {layer_id}"))
        })?;
        if !dirty && layer.has_valid_content {
            return Ok(false);
        }
        if let Some(pixels) = rgba_pixels {
            let expected = (layer.width as usize) * (layer.height as usize) * 4;
            if pixels.len() < expected {
                return Err(NativeKernelError::SurfaceError(format!(
                    "OpenXR UI layer {layer_id} pixel buffer too small ({} < {expected})",
                    pixels.len()
                )));
            }
            if let Some((tex, _)) = layer.images.first() {
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    &pixels[..expected],
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(layer.width * 4),
                        rows_per_image: Some(layer.height),
                    },
                    wgpu::Extent3d {
                        width: layer.width,
                        height: layer.height,
                        depth_or_array_layers: 1,
                    },
                );
            }
        }
        layer.has_valid_content = true;
        layer.raster_count = layer.raster_count.saturating_add(1);
        Ok(true)
    }

    pub fn openxr_ui_layer_raster_count(&self, layer_id: u32) -> Option<u64> {
        self.xr_presentation
            .as_ref()
            .and_then(|xr| xr.ui_layers.get(&layer_id))
            .map(|layer| layer.raster_count)
    }

    /// Reads back RGBA8 pixels from one eye layer (`eye = 0 | 1`) of a simulated
    /// OpenXR color swapchain image for Tier 1 visual/pixel verification.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn readback_openxr_eye_rgba(
        &self,
        image_index: u32,
        eye: usize,
    ) -> Result<Vec<u8>, NativeKernelError> {
        let xr = self.xr_presentation.as_ref().ok_or_else(|| {
            NativeKernelError::SurfaceError("no OpenXR presentation attached".to_owned())
        })?;
        if eye >= 2 {
            return Err(NativeKernelError::SurfaceError(format!(
                "invalid OpenXR eye index {eye}; expected 0 or 1"
            )));
        }
        let img = xr.color_images.get(image_index as usize).ok_or_else(|| {
            NativeKernelError::SurfaceError(format!(
                "OpenXR color swapchain index {image_index} out of bounds"
            ))
        })?;
        let w = xr.width;
        let h = xr.height;
        let unpadded_bpr = w * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_bpr = unpadded_bpr.div_ceil(align) * align;
        let buf_size = u64::from(padded_bpr) * u64::from(h);
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("openxr.eye.readback"),
            size: buf_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("openxr.eye.readback.enc"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &img.texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: eye as u32,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bpr),
                    rows_per_image: Some(h),
                },
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        Self::poll_device_on(&self.device);
        rx.recv()
            .map_err(|e| NativeKernelError::SurfaceError(format!("readback channel error: {e}")))?
            .map_err(|e| NativeKernelError::SurfaceError(format!("readback map error: {e}")))?;
        let mapped = slice.get_mapped_range().map_err(|e| {
            NativeKernelError::SurfaceError(format!("readback mapped range error: {e}"))
        })?;
        let mut out = vec![0u8; (w * h * 4) as usize];
        for row in 0..h as usize {
            let src_start = row * padded_bpr as usize;
            let dst_start = row * unpadded_bpr as usize;
            out[dst_start..dst_start + unpadded_bpr as usize]
                .copy_from_slice(&mapped[src_start..src_start + unpadded_bpr as usize]);
        }
        drop(mapped);
        staging.unmap();
        Ok(out)
    }
}

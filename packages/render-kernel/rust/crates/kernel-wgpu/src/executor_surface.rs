//! Surface configuration, attachment and presentation state for `WgpuKernelExecutor`.

#[allow(unused_imports)]
use super::*;

impl WgpuKernelExecutor {
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn build_surface_configuration(
        adapter: &wgpu::Adapter,
        surface: &wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<wgpu::SurfaceConfiguration, NativeKernelError> {
        let caps = surface.get_capabilities(adapter);
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|f| !f.is_srgb())
            .or_else(|| caps.formats.first().copied())
            .ok_or_else(|| {
                NativeKernelError::SurfaceError("surface reported no supported formats".to_owned())
            })?;
        let alpha_mode = if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            wgpu::CompositeAlphaMode::Opaque
        } else {
            caps.alpha_modes
                .first()
                .copied()
                .unwrap_or(wgpu::CompositeAlphaMode::Opaque)
        };
        let preferred_present_mode = crate::present_mode::resolve_preferred_present_mode();
        let present_mode = crate::present_mode::select_surface_present_mode(
            &caps.present_modes,
            preferred_present_mode,
        );
        if preferred_present_mode != wgpu::PresentMode::Fifo
            || present_mode != wgpu::PresentMode::Fifo
        {
            crate::platform_log::log_info(
                "ForgeaxWgpu",
                &format!(
                    "[kernel-wgpu] surface present_mode={present_mode:?} (requested={preferred_present_mode:?}, supported={:?})",
                    caps.present_modes
                ),
            );
        }
        let usage = (wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC)
            & caps.usages;
        let usage = if usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            usage
        } else {
            wgpu::TextureUsages::RENDER_ATTACHMENT
        };
        let mut config = surface
            .get_default_config(adapter, width.max(1), height.max(1))
            .ok_or_else(|| {
                NativeKernelError::SurfaceError(
                    "adapter cannot present to the native surface".to_owned(),
                )
            })?;
        config.usage = usage;
        config.format = format;
        config.present_mode = present_mode;
        config.desired_maximum_frame_latency = 2;
        config.alpha_mode = alpha_mode;
        config.view_formats = vec![];
        Ok(config)
    }

    pub(super) fn configure_surface_checked(
        device: &wgpu::Device,
        surface: &wgpu::Surface<'static>,
        config: &wgpu::SurfaceConfiguration,
    ) -> Result<(), NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let val_scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
            let oom_scope = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let int_scope = device.push_error_scope(wgpu::ErrorFilter::Internal);
            surface.configure(device, config);
            let int_err = pollster::block_on(int_scope.pop());
            let oom_err = pollster::block_on(oom_scope.pop());
            let val_err = pollster::block_on(val_scope.pop());
            if let Some(err) = val_err.or(oom_err).or(int_err) {
                return Err(NativeKernelError::SurfaceError(format!(
                    "surface.configure failed: {err}"
                )));
            }
            Ok(())
        }
        #[cfg(target_arch = "wasm32")]
        {
            surface.configure(device, config);
            Ok(())
        }
    }

    pub fn resize_surface(&mut self, width: u32, height: u32) -> Result<(), NativeKernelError> {
        let mut config_err = None;
        if let Some(ref mut s) = self.surface {
            if width == 0 || height == 0 {
                // Minimized window (especially Windows DXGI): pause presentation without error.
                s.config.width = 0;
                s.config.height = 0;
                return Ok(());
            }
            if s.config.width == width && s.config.height == height {
                // Ignore redundant identical-size OS resize/DPI/focus notifications so we never
                // stall the GPU or reconfigure/clear an already-sized swapchain.
                return Ok(());
            }
            // Drain GPU work before reconfiguring swapchain (required on Windows DX12/DXGI).
            Self::poll_device_on(&self.device);
            s.config.width = width;
            s.config.height = height;
            #[cfg(not(target_arch = "wasm32"))]
            let _scope_guard = self.shader_compiler.lock_error_scope();
            if let Err(err) = Self::configure_surface_checked(&self.device, &s.surface, &s.config) {
                config_err = Some(err);
            }
        }
        if let Some(err) = config_err {
            self.surface = None;
            self.surface_suspended = true;
            return Err(err);
        }
        Ok(())
    }

    pub fn detach_surface(&mut self) {
        if self.surface.is_some() {
            self.surface_suspended = true;
        }
        self.surface = None;
    }

    /// Hot-attaches a newly created OS surface (e.g. Android `surfaceCreated` after background
    /// resume or iOS `CAMetalLayer` recreation) onto the existing `wgpu::Device`, preserving all
    /// resident GPU meshes, textures, shaders, and pipelines without reloading the scene.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn attach_surface(
        &mut self,
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<String, NativeKernelError> {
        Self::poll_device_on(&self.device);
        self.surface = None;
        self.surface_suspended = true;
        let adapter = self.adapter.as_ref().ok_or_else(|| {
            NativeKernelError::SurfaceError(
                "cannot attach surface without a retained wgpu adapter".to_owned(),
            )
        })?;
        let config = Self::build_surface_configuration(adapter, &surface, width, height)?;
        let format = config.format;
        {
            let _scope_guard = self.shader_compiler.lock_error_scope();
            Self::configure_surface_checked(&self.device, &surface, &config)?;
        }
        self.surface = Some(NativeSurfaceState {
            surface,
            config,
            format,
        });
        self.surface_suspended = false;
        Ok(format_to_webgpu_name(format))
    }

    /// Attaches a surface the host configured itself, for hosts that create the device
    /// asynchronously (a browser canvas) and therefore cannot use the blocking constructors.
    pub fn attach_configured_surface(
        &mut self,
        surface: wgpu::Surface<'static>,
        config: wgpu::SurfaceConfiguration,
    ) -> Result<String, NativeKernelError> {
        let format = config.format;
        Self::configure_surface_checked(&self.device, &surface, &config)?;
        self.surface = Some(NativeSurfaceState {
            surface,
            config,
            format,
        });
        self.surface_suspended = false;
        Ok(format_to_webgpu_name(format))
    }

    /// Reconfigures the attached surface to present in `color_space`. Returns `false` when no
    /// surface is attached; the caller checks support before asking.
    pub fn set_surface_color_space(
        &mut self,
        color_space: wgpu::SurfaceColorSpace,
    ) -> Result<bool, NativeKernelError> {
        let Some(state) = self.surface.as_mut() else {
            return Ok(false);
        };
        if state.config.color_space == color_space {
            return Ok(true);
        }
        let previous = state.config.color_space;
        state.config.color_space = color_space;
        if let Err(err) = Self::configure_surface_checked(&self.device, &state.surface, &state.config)
        {
            state.config.color_space = previous;
            return Err(err);
        }
        Ok(true)
    }

    pub fn surface_format_name(&self) -> Option<String> {
        self.xr_color_format
            .or_else(|| self.surface.as_ref().map(|s| s.format))
            .or(self.host_surface_format)
            .map(format_to_webgpu_name)
    }

    /// Declares the format of the textures a host passes as the presentation target. Pipelines
    /// that draw to the swapchain are built for it.
    pub fn set_host_surface_format(&mut self, format: Option<wgpu::TextureFormat>) {
        self.host_surface_format = format;
    }

    pub fn surface_presents(&self) -> u64 {
        self.surface_presents
    }
}

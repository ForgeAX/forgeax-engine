use super::{AdapterContext, AdapterContextLock, EglContext, Surface};
use crate::gles::{
    presentation::{Contents, Route, Use},
    CommandBuffer, Texture, TextureInner,
};
use glow::HasContext;
use khronos_egl as egl;
use parking_lot::Mutex;

type ClipControl = unsafe extern "system" fn(u32, u32);

#[derive(Debug)]
pub struct Window {
    surface: egl::Surface,
    pub(in crate::gles) raw: glow::Renderbuffer,
    framebuffer: glow::Framebuffer,
    width: i32,
    height: i32,
    clip: ClipControl,
    contents: Mutex<Contents>,
}

// The swapchain owns this handle. All EGL and GL calls are serialized by
// its adapter context, and only the currently acquired image may be submitted.
unsafe impl Send for Window {}
unsafe impl Sync for Window {}

impl Window {
    pub(super) fn new(
        owner: &Surface,
        gl: &glow::Context,
        config: &crate::SurfaceConfiguration,
        surface: egl::Surface,
        raw: glow::Renderbuffer,
        framebuffer: glow::Framebuffer,
    ) -> Option<Self> {
        if config.format != wgt::TextureFormat::Rgba8Unorm
            || config.usage != wgt::TextureUses::COLOR_TARGET
            || config.composite_alpha_mode != wgt::CompositeAlphaMode::Opaque
            || !config.view_formats.is_empty()
            || !gl.supported_extensions().contains("GL_EXT_clip_control")
        {
            return None;
        }
        let display = owner.egl.display;
        let api = &owner.egl.instance;
        let attribute = |key| api.get_config_attrib(display, owner.config, key).ok();
        if [
            egl::RED_SIZE,
            egl::GREEN_SIZE,
            egl::BLUE_SIZE,
            egl::ALPHA_SIZE,
        ]
        .into_iter()
        .any(|k| attribute(k) != Some(8))
            || attribute(egl::SAMPLE_BUFFERS) != Some(0)
            || (owner.supports_srgb()
                && api
                    .query_surface(display, surface, egl::GL_COLORSPACE)
                    .ok()?
                    != egl::GL_COLORSPACE_LINEAR)
            || api
                .query_surface(display, surface, egl::RENDER_BUFFER)
                .ok()?
                != egl::BACK_BUFFER
        {
            return None;
        }
        let address = api.get_proc_address("glClipControlEXT")?;
        // SAFETY: the current context advertises the extension and both
        // parameters of glClipControlEXT are GLenum.
        let clip = unsafe { core::mem::transmute::<extern "system" fn(), ClipControl>(address) };
        Some(Self {
            surface,
            raw,
            framebuffer,
            clip,
            width: config.extent.width as i32,
            height: config.extent.height as i32,
            contents: Mutex::new(Contents::Offscreen),
        })
    }

    pub(super) fn acquire(&self) {
        *self.contents.lock() = Contents::Offscreen;
    }

    fn matches_extent(&self, egl: &EglContext) -> bool {
        let value = |key| {
            egl.instance
                .query_surface(egl.display, self.surface, key)
                .ok()
        };
        value(egl::WIDTH) == Some(self.width) && value(egl::HEIGHT) == Some(self.height)
    }

    pub(super) fn present_direct(&self, egl: &EglContext) -> Result<bool, crate::SurfaceError> {
        match *self.contents.lock() {
            Contents::Offscreen => Ok(false),
            Contents::Window if self.matches_extent(egl) => Ok(true),
            Contents::Window => Err(crate::SurfaceError::Outdated),
            Contents::Lost => Err(crate::SurfaceError::Lost),
        }
    }

    fn bind(&self, egl: &EglContext) -> Result<bool, crate::DeviceError> {
        match egl.instance.make_current(
            egl.display,
            Some(self.surface),
            Some(self.surface),
            Some(egl.raw),
        ) {
            Ok(()) => Ok(self.matches_extent(egl)),
            Err(egl::Error::ContextLost) => Err(crate::DeviceError::Lost),
            Err(error) => {
                log::warn!("EGL window unavailable: {error}");
                Ok(false)
            }
        }
    }

    unsafe fn restore(&self, gl: &glow::Context) {
        // A later submission can need the contents of an earlier direct pass.
        unsafe {
            gl.disable(glow::SCISSOR_TEST);
            gl.color_mask(true, true, true, true);
            gl.bind_framebuffer(glow::READ_FRAMEBUFFER, None);
            gl.bind_framebuffer(glow::DRAW_FRAMEBUFFER, Some(self.framebuffer));
            gl.blit_framebuffer(
                0,
                self.height,
                self.width,
                0,
                0,
                0,
                self.width,
                self.height,
                glow::COLOR_BUFFER_BIT,
                glow::NEAREST,
            );
            gl.bind_framebuffer(glow::DRAW_FRAMEBUFFER, None);
        }
    }
}

#[derive(Default)]
pub(in crate::gles) struct Submission<'a> {
    selected: Option<&'a Window>,
    active: bool,
}

impl<'a> Submission<'a> {
    pub(in crate::gles) unsafe fn prepare<'c>(
        context: &'c AdapterContext,
        images: &[&'a Texture],
        buffers: &[&CommandBuffer],
    ) -> Result<(AdapterContextLock<'c>, Self), crate::DeviceError> {
        let gl = context.lock_inner();
        let mut result = Self::default();
        let Some(egl) = &context.egl else {
            return Ok((gl, result));
        };
        let mut current = false;
        for image in images {
            let TextureInner::AndroidWindow(window) = &image.inner else {
                continue;
            };
            let usage = if images.len() == 1 {
                buffers
                    .iter()
                    .fold(Use::Unused, |a, b| a.then(b.window_use))
            } else {
                Use::Offscreen
            };
            let mut contents = window.contents.lock();
            let route = usage.route(*contents);
            if route == Route::Skip {
                continue;
            }
            current = window.bind(egl)?;
            if !current {
                // Once the back buffer owns the image, a lost window cannot
                // be replaced by the stale renderbuffer.
                if *contents == Contents::Window {
                    *contents = Contents::Lost;
                }
            } else if route == Route::Draw {
                *contents = Contents::Window;
                result.selected = Some(window);
            } else {
                unsafe { window.restore(&gl) };
                *contents = Contents::Offscreen;
            }
        }
        if !current {
            egl.instance
                .make_current(egl.display, egl.pbuffer, egl.pbuffer, Some(egl.raw))
                .map_err(|_| crate::DeviceError::Lost)?;
        }
        Ok((gl, result))
    }

    pub(in crate::gles) fn begin(&mut self) -> bool {
        if let Some(window) = self.selected {
            unsafe { (window.clip)(glow::UPPER_LEFT, glow::NEGATIVE_ONE_TO_ONE) };
            self.active = true;
        }
        self.active
    }

    pub(in crate::gles) fn end(&mut self) {
        if self.active {
            if let Some(window) = self.selected {
                unsafe { (window.clip)(glow::LOWER_LEFT, glow::NEGATIVE_ONE_TO_ONE) };
            }
            self.active = false;
        }
    }

    pub(in crate::gles) fn active(&self) -> bool {
        self.active
    }

    pub(in crate::gles) fn y(&self, rect: &crate::Rect<i32>) -> i32 {
        if let (true, Some(window)) = (self.active, self.selected) {
            crate::gles::presentation::window_y(window.height, rect.y, rect.h)
        } else {
            rect.y
        }
    }
}

impl Drop for Submission<'_> {
    fn drop(&mut self) {
        self.end();
    }
}

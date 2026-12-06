//! Explicit swapchain `PresentMode` configuration for native surfaces.
//! Defaults to `wgpu::PresentMode::Fifo` (zero tearing) while allowing host options
//! (`NativeWindowOptions.presentMode`) or `FORGEAX_PRESENT_MODE` to request `Immediate`
//! or `Mailbox` for uncapped frame-rate A/B benchmarking across macOS, Windows, Linux,
//! Android, and iOS.

use std::sync::Mutex;

static PREFERRED_PRESENT_MODE: Mutex<Option<wgpu::PresentMode>> = Mutex::new(None);

/// Parses a human-readable present mode name into `wgpu::PresentMode`.
pub fn parse_present_mode(raw: &str) -> Option<wgpu::PresentMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "fifo" | "vsync" | "on" => Some(wgpu::PresentMode::Fifo),
        "fifo-relaxed" | "fifo_relaxed" | "fiforelaxed" => Some(wgpu::PresentMode::FifoRelaxed),
        "immediate" | "off" | "none" | "uncapped" => Some(wgpu::PresentMode::Immediate),
        "mailbox" => Some(wgpu::PresentMode::Mailbox),
        "auto-vsync" | "auto_vsync" | "autovsync" => Some(wgpu::PresentMode::AutoVsync),
        "auto-no-vsync" | "auto_no_vsync" | "autonovsync" => Some(wgpu::PresentMode::AutoNoVsync),
        _ => None,
    }
}

/// Sets (or clears) the explicit process-wide preferred swapchain present mode.
pub fn set_preferred_present_mode(mode: Option<wgpu::PresentMode>) {
    let mut guard = PREFERRED_PRESENT_MODE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = mode;
}

/// Parses and sets the preferred swapchain present mode from an optional host option string.
/// Leaves any existing process-wide override untouched when `raw` is `None`.
pub fn set_preferred_present_mode_str(raw: Option<&str>) {
    if let Some(text) = raw {
        if let Some(mode) = parse_present_mode(text) {
            set_preferred_present_mode(Some(mode));
        }
    }
}

/// Resolves the requested present mode: explicit host setting -> `FORGEAX_PRESENT_MODE` env -> `Fifo`.
pub fn resolve_preferred_present_mode() -> wgpu::PresentMode {
    if let Some(mode) = *PREFERRED_PRESENT_MODE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
    {
        return mode;
    }
    if let Ok(raw) = std::env::var("FORGEAX_PRESENT_MODE") {
        if let Some(mode) = parse_present_mode(&raw) {
            return mode;
        }
    }
    wgpu::PresentMode::Fifo
}

/// Selects the best supported `wgpu::PresentMode` from `supported` given `preferred`.
/// Always falls back safely to `Fifo` (or `supported[0]`) when an unlocked mode is unsupported.
pub fn select_surface_present_mode(
    supported: &[wgpu::PresentMode],
    preferred: wgpu::PresentMode,
) -> wgpu::PresentMode {
    if supported.contains(&preferred) {
        return preferred;
    }
    let fallbacks: &[wgpu::PresentMode] = match preferred {
        wgpu::PresentMode::Immediate | wgpu::PresentMode::AutoNoVsync => &[
            wgpu::PresentMode::Immediate,
            wgpu::PresentMode::Mailbox,
            wgpu::PresentMode::AutoNoVsync,
            wgpu::PresentMode::Fifo,
        ],
        wgpu::PresentMode::Mailbox => &[
            wgpu::PresentMode::Mailbox,
            wgpu::PresentMode::Immediate,
            wgpu::PresentMode::AutoNoVsync,
            wgpu::PresentMode::Fifo,
        ],
        wgpu::PresentMode::FifoRelaxed | wgpu::PresentMode::AutoVsync => &[
            wgpu::PresentMode::FifoRelaxed,
            wgpu::PresentMode::Fifo,
            wgpu::PresentMode::AutoVsync,
        ],
        wgpu::PresentMode::Fifo => &[wgpu::PresentMode::Fifo],
    };
    for candidate in fallbacks {
        if supported.contains(candidate) {
            return *candidate;
        }
    }
    supported
        .first()
        .copied()
        .unwrap_or(wgpu::PresentMode::Fifo)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_present_mode_handles_aliases_and_rejects_unknown() {
        assert_eq!(parse_present_mode("fifo"), Some(wgpu::PresentMode::Fifo));
        assert_eq!(
            parse_present_mode("IMMEDIATE"),
            Some(wgpu::PresentMode::Immediate)
        );
        assert_eq!(
            parse_present_mode("mailbox"),
            Some(wgpu::PresentMode::Mailbox)
        );
        assert_eq!(
            parse_present_mode("fifo-relaxed"),
            Some(wgpu::PresentMode::FifoRelaxed)
        );
        assert_eq!(
            parse_present_mode("auto-no-vsync"),
            Some(wgpu::PresentMode::AutoNoVsync)
        );
        assert_eq!(parse_present_mode("bogus"), None);
    }

    #[test]
    fn select_surface_present_mode_honors_preferred_and_falls_back_safely() {
        let desktop = [
            wgpu::PresentMode::Fifo,
            wgpu::PresentMode::Mailbox,
            wgpu::PresentMode::Immediate,
        ];
        assert_eq!(
            select_surface_present_mode(&desktop, wgpu::PresentMode::Fifo),
            wgpu::PresentMode::Fifo
        );
        assert_eq!(
            select_surface_present_mode(&desktop, wgpu::PresentMode::Immediate),
            wgpu::PresentMode::Immediate
        );
        assert_eq!(
            select_surface_present_mode(&desktop, wgpu::PresentMode::Mailbox),
            wgpu::PresentMode::Mailbox
        );

        let mailbox_only = [wgpu::PresentMode::Fifo, wgpu::PresentMode::Mailbox];
        assert_eq!(
            select_surface_present_mode(&mailbox_only, wgpu::PresentMode::Immediate),
            wgpu::PresentMode::Mailbox
        );

        let fifo_only = [wgpu::PresentMode::Fifo];
        assert_eq!(
            select_surface_present_mode(&fifo_only, wgpu::PresentMode::Immediate),
            wgpu::PresentMode::Fifo
        );
    }

    #[test]
    fn explicit_setter_overrides_default_and_clears_cleanly() {
        set_preferred_present_mode(None);
        set_preferred_present_mode_str(Some("immediate"));
        assert_eq!(
            resolve_preferred_present_mode(),
            wgpu::PresentMode::Immediate
        );
        set_preferred_present_mode(None);
    }
}

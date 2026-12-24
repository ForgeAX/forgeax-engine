use super::RenderChunks::{self, Bounded, QueuedGlDisplay};

#[test]
fn only_warm_queued_gl_display_can_defer_the_last_drain() {
    for (submitted, compiled, trim, batch) in [
        (0, 0, 0, false),
        (6, 1, 0, false),
        (6, 0, 1, false),
        (6, 0, 0, true),
    ] {
        let cold = RenderChunks::android_gl(submitted, compiled, trim, batch, true);
        assert_eq!(cold, Bounded(1));
        assert!(cold.split_after(1, true));
    }
    let observed = RenderChunks::android_gl(6, 0, 0, false, false);
    assert!(!observed.split_after(3, false));
    assert!(observed.split_after(4, true));
    assert_eq!(
        RenderChunks::android_gl(6, 0, 0, false, true),
        QueuedGlDisplay
    );
}

#[test]
fn a_warm_display_keeps_its_last_overlay_and_bounds_long_streams() {
    let chunks = RenderChunks::android_gl(6, 0, 0, false, true);
    // Five render passes, then a fullscreen pass with the in-place UI reservation.
    for ops in 1..=5 {
        assert!(!chunks.split_after(ops, false));
    }
    assert!(!chunks.split_after(6 + 32, true));
    assert!(chunks.split_after(6 + 32, false));
    assert!(chunks.split_after(8, false));
    assert!(!chunks.split_after(8, true));
    #[cfg(feature = "vello-gpu")]
    {
        assert!(!chunks.reserve_ui(false));
        assert!(chunks.reserve_ui(true));
    }
}

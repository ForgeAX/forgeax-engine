use super::*;
use forgeax_render_kernel_core::planner::cmd_header;

#[test]
fn vello_overlay_requires_one_unmodified_fullscreen_draw_and_the_same_surface() {
    let words = [
        cmd_header(PHYS_DRAW_FULLSCREEN, 5),
        1,
        2,
        3,
        4,
        cmd_header(PHYS_END_RENDER_PASS, 1),
        cmd_header(PHYS_RASTER_NATIVE_UI, 3),
        SURFACE_SWAPCHAIN_HANDLE,
        8,
    ];
    assert_eq!(fullscreen_overlay(&words), Some(8));
    for n in 0..words.len() {
        assert_eq!(fullscreen_overlay(&words[..n]), None);
    }
    for (index, word) in [
        (0, cmd_header(PHYS_SET_SCISSOR, 5)),
        (0, cmd_header(PHYS_DRAW_FULLSCREEN, 4)),
        (5, cmd_header(PHYS_DRAW_FULLSCREEN, 5)),
        (6, cmd_header(PHYS_COPY_TEXTURE, 10)),
        (6, cmd_header(PHYS_RASTER_NATIVE_UI, 4)),
        (7, 19),
    ] {
        let mut different = words;
        different[index] = word;
        assert_eq!(fullscreen_overlay(&different), None);
    }
}

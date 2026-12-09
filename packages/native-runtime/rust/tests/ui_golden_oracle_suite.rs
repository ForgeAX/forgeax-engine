//! Full-Pipeline Golden Differential Oracle & 4-Dimensional Adversarial Counterexample Suite
//! (W8 Verification-First Gate for ForgeaX WGPU UI Architecture Phases 0 -> 4).

#![cfg(all(feature = "ui", feature = "render", feature = "canvas2d"))]

use forgeax_native_runtime::ui_golden_oracle::{
    compare_rgba_oracle, load_default_oracle_test_font, UiDifferentialOracleHarness,
    UiOraclePixelPolicy,
};
use forgeax_native_runtime::ui_oracle_benchmarks::run_four_workload_benchmarks;
use std::path::PathBuf;

fn make_harness(name: &str, html: &str, w: u32, h: u32) -> UiDifferentialOracleHarness {
    let font = load_default_oracle_test_font();
    UiDifferentialOracleHarness::with_base_url(
        name,
        html,
        w,
        h,
        1.0,
        &font,
        Some("https://ui-oracle.test/".to_owned()),
        UiOraclePixelPolicy::default(),
    )
    .expect("create UiDifferentialOracleHarness")
}

/// Red-to-Green Falsifier Self-Test: proves that even a tiny 2x2 stale/ghost interior pixel
/// discrepancy is immediately caught by `compare_rgba_oracle` AND automatically dumps valid
/// `*_candidate.png`, `*_golden.png`, and 16x amplified `*_diff_heatmap.png` files with a
/// yellow reticle box.
#[test]
fn oracle_falsifier_catches_synthetic_ghost_and_dumps_diff_pngs() {
    let artifact_dir = PathBuf::from("/tmp/forgeax-ui-oracle-artifacts/falsifier-selftest");
    let _ = std::fs::remove_dir_all(&artifact_dir);
    let policy = UiOraclePixelPolicy {
        artifact_dir: artifact_dir.clone(),
        ..Default::default()
    };

    let w = 96u32;
    let h = 72u32;
    let mut golden = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let off = ((y * w + x) * 4) as usize;
            golden[off..off + 4].copy_from_slice(&[28, 44, 68, 255]);
        }
    }
    let mut candidate = golden.clone();
    // Inject a 2x2 stale ghost patch at (40..41, 30..31)
    for y in 30..=31 {
        for x in 40..=41 {
            let off = ((y * w + x) * 4) as usize;
            candidate[off..off + 4].copy_from_slice(&[29, 44, 68, 255]); // Even a 1-LSB interior delta must fail!
        }
    }

    let err = compare_rgba_oracle(
        "falsifier_1lsb_interior_ghost",
        1,
        "ui_layer",
        w,
        h,
        &candidate,
        &golden,
        &[],
        &policy,
    )
    .expect_err("1-LSB flat interior ghost pixel must fail strict 0-tolerance interior gate");

    assert_eq!(err.stats.interior_max_channel_diff, 1);
    assert_eq!(err.stats.out_of_bounds_pixels, 4);
    let artifacts = err.artifacts.expect("failure must dump PNG artifacts");
    assert!(artifacts.candidate_png.is_file());
    assert!(artifacts.golden_png.is_file());
    assert!(artifacts.diff_heatmap_png.is_file());

    let diff_img = image::open(&artifacts.diff_heatmap_png)
        .expect("decode diff heatmap PNG")
        .to_rgba8();
    assert_eq!(diff_img.dimensions(), (w, h));
    // Reticle border at (40 - 3, 30 - 3) = (37, 27) must be vivid yellow [255, 240, 0, 255]
    assert_eq!(diff_img.get_pixel(37, 27).0, [255, 240, 0, 255]);
    // Out-of-bounds interior pixel at (40, 30) must be highlighted in hot amber/red (R == 255)
    assert_eq!(diff_img.get_pixel(40, 30).0[0], 255);
}

/// Dimension 1A: CSS selector invalidation counterexamples (`[style*="..."]`, `:has([style])`,
/// `:has(.active)`, `+`, `~`, `:nth-child`, `:empty`, `:not()`, and `data-*` attributes).
#[test]
fn d1_css_selectors_has_siblings_nth_empty_and_attr_linkage() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; background: #101826; font-family: "DejaVu Sans", sans-serif; }
  #card { width: 260px; padding: 10px; background: #1e293b; border: 2px solid #334155; }
  #card:has([style*="rgb(239, 68, 68)"]) { border-color: #ef4444; background: #3b1824; }
  #card:has(.hot) { padding-left: 22px; }
  .probe[style*="color"] { background: #0f766e; }
  .trigger.on + .adj { background: #2563eb; transform: translateX(8px); }
  .trigger.on ~ .gen { opacity: 0.55; background: #9333ea; }
  #list > div { height: 18px; margin-bottom: 3px; background: #334155; }
  #list > div:nth-child(2n+1) { background: #0284c7; }
  #slot { height: 16px; background: #16a34a; }
  #slot:empty { background: #dc2626; height: 8px; }
  .pill:not([data-muted="1"]) { border-left: 6px solid #facc15; }
</style>
</head>
<body>
  <div id="card">
    <div id="p0" class="probe" style="height:18px;">Probe</div>
    <div id="trig" class="trigger" style="height:14px;">T</div>
    <div id="adj" class="adj" style="height:16px;">Adj</div>
    <div id="gen" class="gen" style="height:16px;">Gen</div>
    <div id="slot"></div>
    <div id="pill" class="pill" style="height:16px;">Pill</div>
    <div id="list">
      <div id="r1">1</div>
      <div id="r2">2</div>
      <div id="r3">3</div>
    </div>
  </div>
</body>
</html>"#;

    let mut h = make_harness("d1_css_selectors_linkage", html, 320, 240);
    h.step_frame(0, 0.0, |_| Ok(())).unwrap();

    // Frame 1: inline style mutation triggering `[style*="color"]` and ancestor `:has([style*="..."])`
    h.step_frame(1, 16.0, |m| {
        m.set_style("#p0", "color", "rgb(239, 68, 68)")
    })
    .unwrap();

    // Frame 2: class toggle triggering `+`, `~`, and `:has(.hot)`
    h.step_frame(2, 32.0, |m| {
        m.set_attribute("#trig", "class", Some("trigger on hot"))
    })
    .unwrap();

    // Frame 3: populate `:empty` target -> leaves `:empty`, changes height & siblings
    h.step_frame(3, 48.0, |m| m.set_text_content("#slot", "Filled"))
        .unwrap();

    // Frame 4: clear `:empty` target back to empty + toggle `data-muted="1"` on `:not(...)`
    h.step_frame(4, 64.0, |m| {
        m.set_text_content("#slot", "")?;
        m.set_attribute("#pill", "data-muted", Some("1"))
    })
    .unwrap();

    // Frame 5: remove first list child `#r1` -> shifts `:nth-child(2n+1)` parity on `#r2`, `#r3`
    h.step_frame(5, 80.0, |m| m.remove_all("#r1")).unwrap();
}

/// Dimension 1B: In-place `set_style` lazy serialization roundtrip, `!important` precedence &
/// revocation, shorthand/longhand interleaving, property removal, and `A -> B -> A` roundtrip.
#[test]
fn d1_set_style_inplace_roundtrip_important_shorthand_and_aba() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; background: #0f172a; font-family: "DejaVu Sans", sans-serif; }
  .box { width: 140px; height: 64px; background: rgb(37, 99, 235); margin: 12px; border: 2px solid rgb(148, 163, 184); }
  .forced { background: rgb(22, 163, 74) !important; }
</style>
</head>
<body>
  <div id="box" class="box" style="margin-left: 24px; opacity: 0.85;">StyleBox</div>
</body>
</html>"#;

    let mut h = make_harness("d1_set_style_roundtrip", html, 260, 160);
    h.step_frame(0, 0.0, |m| {
        m.assert_style_attr_and_computed_equal("#box", &["margin-left", "opacity", "background-color"])
    })
    .unwrap();

    // Frame 1: `A -> B` mutation + shorthand `margin` overriding `margin-left`, then longhand `margin-top`
    h.step_frame(1, 16.0, |m| {
        m.set_style("#box", "margin", "8px 16px")?;
        m.set_style("#box", "margin-top", "28px")?;
        m.set_style("#box", "background-color", "rgb(220, 38, 38)")?;
        m.assert_style_attr_and_computed_equal("#box", &["margin-top", "margin-left", "background-color"])
    })
    .unwrap();

    // Frame 2: stylesheet `!important` class vs inline `!important` override
    h.step_frame(2, 32.0, |m| {
        m.set_attribute("#box", "class", Some("box forced"))?;
        m.set_style_with_priority("#box", "background-color", "rgb(234, 179, 8)", "important")?;
        m.assert_style_attr_and_computed_equal("#box", &["background-color"])
    })
    .unwrap();

    // Frame 3: remove inline `!important` -> falls back cleanly to `.forced` green `!important`
    h.step_frame(3, 48.0, |m| {
        m.remove_style_property("#box", "background-color")?;
        m.assert_style_attr_and_computed_equal("#box", &["background-color"])
    })
    .unwrap();

    // Frame 4: `B -> A` full roundtrip back to initial class & non-zero initial inline styles
    h.step_frame(4, 64.0, |m| {
        m.set_attribute("#box", "class", Some("box"))?;
        m.remove_style_property("#box", "margin")?;
        m.set_style("#box", "margin-left", "24px")?;
        m.set_style("#box", "opacity", "0.85")?;
        m.assert_style_attr_and_computed_equal("#box", &["margin-left", "opacity", "background-color"])
    })
    .unwrap();
}

/// Dimension 1C: Keyframe animation delay, constant plateau (`20%..80%`), exact 1st-frame wakeup
/// leaving plateau (`82%`), `fill-mode: both`, `display: none -> block` restart, and
/// `visibility: hidden` parent with `visibility: visible` child counterexample.
#[test]
fn d1_animation_plateau_wakeup_delay_fillmode_and_parent_hidden_child_visible() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  @keyframes hudBanner {
    0%   { opacity: 0.20; transform: translateX(0px); }
    20%  { opacity: 1.00; transform: translateX(40px); }
    80%  { opacity: 1.00; transform: translateX(40px); }
    100% { opacity: 0.35; transform: translateX(90px); }
  }
  body { margin: 0; background: #111827; font-family: "DejaVu Sans", sans-serif; color: #fff; }
  #anim {
    width: 110px;
    height: 36px;
    margin: 14px;
    background: #38bdf8;
    animation: hudBanner 1000ms linear 200ms 1 both;
  }
  #ghost-parent {
    visibility: hidden;
    width: 180px;
    height: 54px;
    margin: 14px;
    background: #ef4444;
    padding: 8px;
  }
  #visible-child {
    visibility: visible;
    width: 100px;
    height: 28px;
    background: #22c55e;
  }
</style>
</head>
<body>
  <div id="anim">LOC</div>
  <div id="ghost-parent">
    <div id="visible-child">VISIBLE</div>
  </div>
</body>
</html>"#;

    let mut h = make_harness("d1_anim_plateau_and_visibility", html, 280, 180);
    // Delay phase (0ms, 100ms), ramp (300ms = 10%), plateau (450ms = 25%, 700ms = 50%, 950ms = 75%),
    // exact post-plateau wakeup (1020ms = 82%), and finished forwards hold (1300ms > 1200ms)
    for (idx, t) in [0.0, 100.0, 300.0, 450.0, 700.0, 950.0, 1020.0, 1300.0]
        .into_iter()
        .enumerate()
    {
        let receipt = h.step_frame(idx, t, |_| Ok(())).unwrap();
        // `#visible-child` must be captured as visible even though `#ghost-parent` is hidden!
        assert!(receipt.visible_node_count >= 3);
    }

    // Toggle `display: none` -> `display: block` restart + toggle child visibility
    h.step_frame(8, 1350.0, |m| m.set_style("#anim", "display", "none"))
        .unwrap();
    h.step_frame(9, 1400.0, |m| m.set_style("#anim", "display", "block"))
        .unwrap();
}

/// Dimension 1D: Fixed `overflow: hidden` HUD counter jump vs auto-sized container text-wrap
/// expansion pushing siblings, plus `transform` preserving layout size while updating overflow.
#[test]
fn d1_fixed_vs_auto_text_wrap_relayout_and_transform_overflow() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; background: #0b1320; font-family: "DejaVu Sans", sans-serif; color: #f8fafc; }
  #fixed-hud { width: 90px; height: 26px; overflow: hidden; background: #1d4ed8; margin: 10px; }
  #auto-box { width: 130px; background: #334155; padding: 6px; margin: 10px; font-size: 13px; line-height: 16px; }
  #below-sibling { width: 130px; height: 24px; background: #ea580c; margin: 10px; }
  #scroll-host { width: 120px; height: 50px; overflow: auto; background: #1e293b; margin: 10px; position: relative; }
  #xf-item { width: 60px; height: 24px; background: #10b981; }
</style>
</head>
<body>
  <div id="fixed-hud">7</div>
  <div id="auto-box">Short</div>
  <div id="below-sibling">Below</div>
  <div id="scroll-host"><div id="xf-item">XF</div></div>
</body>
</html>"#;

    let mut h = make_harness("d1_text_wrap_and_transform", html, 260, 240);
    h.step_frame(0, 0.0, |_| Ok(())).unwrap();

    // Fixed container text jump
    h.step_frame(1, 16.0, |m| m.set_text_content("#fixed-hud", "999,888,777"))
        .unwrap();

    // Auto-sized container wraps to 3+ lines -> MUST push `#below-sibling` y downward identically
    h.step_frame(2, 32.0, |m| {
        m.set_text_content(
            "#auto-box",
            "Long multi-line mission objective description that wraps across multiple rows",
        )
    })
    .unwrap();

    // CSS transform translates `#xf-item` inside `#scroll-host`
    h.step_frame(3, 48.0, |m| {
        m.set_style("#xf-item", "transform", "translate(75px, 32px) scale(1.15)")
    })
    .unwrap();
}

/// Dimension 2A: 3-slot `VELLO_POOL_SLOTS` multi-frame CJK + Latin + digits + text-shadow +
/// subpixel coordinates + gradient fill + nested `border-radius` `overflow: hidden` + rotation.
#[test]
fn d2_cjk_latin_multiframe_3slot_glyph_and_nested_rounded_clips() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; background: #0f172a; font-family: "DejaVu Sans", "PingFang SC", sans-serif; color: #f8fafc; }
  #outer-clip {
    position: absolute;
    left: 14.5px;
    top: 12.25px;
    width: 285px;
    height: 150px;
    border-radius: 18px;
    overflow: hidden;
    background: linear-gradient(135deg, #1e3a8a, #0f766e);
    padding: 10px;
    box-sizing: border-box;
  }
  #inner-clip {
    width: 250px;
    height: 96px;
    border-radius: 12px;
    overflow: hidden;
    background: rgba(15, 23, 42, 0.72);
    padding: 8px;
    transform: rotate(4deg);
  }
  #title { font-size: 16px; font-weight: bold; text-shadow: 1px 1px 2px #000; }
  #sub { font-size: 12px; color: #bae6fd; margin-top: 4px; }
</style>
</head>
<body>
  <div id="outer-clip">
    <div id="inner-clip">
      <div id="title">战场罗盘 HUD · Alpha 01</div>
      <div id="sub">繁體中文 · 日本語 · 한국어 · 98.6%</div>
    </div>
  </div>
</body>
</html>"#;

    let mut h = make_harness("d2_cjk_latin_3slot_rounded_clip", html, 320, 190);
    let phrases = [
        ("战场罗盘 HUD · Frame 00", "生命值 100% · 弹药 30/120 · N 015°"),
        ("区域警戒 · Coastal Lodge Motel", "护甲 88% · 延迟 14ms · NE 048°"),
        ("迈阿密港口 · Miami Sweep", "体力 76% · 帧率 120fps · E 092°"),
        ("监狱外围 · Prison Sector", "温度 36.5℃ · 坐标 (412, 889) · SE 135°"),
        ("多槽图集轮转 · Slot Cycle 4", "粗体 Bold / 斜体 · CJK Glyph Check"),
        ("亚像素裁剪 · Subpixel Clip 5", "圆角嵌套 Border-Radius + Transform"),
        ("多字号混排 · Slot Cycle 6", "ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789"),
    ];
    for (f, (t1, t2)) in phrases.iter().enumerate() {
        h.step_frame(f, (f as f64) * 16.667, |m| {
            m.set_text_content("#title", t1)?;
            m.set_text_content("#sub", t2)?;
            m.set_style(
                "#inner-clip",
                "transform",
                &format!("rotate({}deg)", (f as i32) * 2 - 4),
            )
        })
        .unwrap();
    }
}

/// Dimension 2B: 14 corner frosted-glass `backdrop-filter: blur(...)` cards + two adjacent cards
/// separated by `< 3 * sigma` (critical blur halo overlap) + screen-edge clamp + mixed sigmas +
/// dynamic viewport resize.
#[test]
fn d2_14_corner_frosted_glass_sub_3sigma_halo_and_edge_clamp() {
    // 14 corner cards + 2 critical `< 3 * sigma` neighbors (`#near-a` and `#near-b` only 8px apart
    // with `blur(6px)` => `3 * sigma = 18px > 8px`) + edge-clamped card at `left: 0px; top: 0px`
    let mut cards = String::new();
    let coords: [(i32, i32, i32, i32, u32); 14] = [
        (0, 0, 56, 30, 6),      // flush top-left edge clamp
        (64, 4, 52, 28, 6),     // 8px gap from card 0 (< 3*sigma = 18px critical halo!)
        (122, 4, 48, 28, 4),    // mixed sigma (4px)
        (252, 4, 56, 28, 6),
        (314, 0, 46, 30, 6),    // flush top-right edge clamp (314+46 = 360)
        (4, 38, 52, 30, 8),     // larger sigma (8px)
        (304, 38, 52, 30, 8),
        (4, 138, 56, 28, 6),
        (68, 140, 52, 26, 6),   // 8px gap (< 3*sigma)
        (240, 140, 52, 26, 6),
        (300, 138, 56, 28, 6),
        (0, 172, 74, 28, 6),    // flush bottom-left edge clamp (172+28 = 200)
        (140, 168, 80, 28, 10), // sigma 10px
        (286, 172, 74, 28, 6),  // flush bottom-right edge clamp
    ];
    for (i, (x, y, w, ch, sigma)) in coords.iter().enumerate() {
        cards.push_str(&format!(
            r#"<div id="g{i}" class="g" style="left:{x}px;top:{y}px;width:{w}px;height:{ch}px;backdrop-filter:blur({sigma}px);">G{i}</div>"#
        ));
    }
    let html = format!(
        r#"<!DOCTYPE html>
<html>
<head>
<style>
  body {{ margin: 0; overflow: hidden; font-family: "DejaVu Sans", sans-serif; font-size: 10px; color: #fff; }}
  .g {{ position: absolute; border-radius: 7px; background: rgba(24, 36, 56, 0.36); padding: 3px 5px; box-sizing: border-box; }}
</style>
</head>
<body>{cards}</body>
</html>"#
    );

    let mut h = make_harness("d2_14_frosted_cards_sub3sigma", &html, 360, 200);
    h.enable_procedural_backdrop(1);

    // Frame 0: initial 14-card frosted render + composited blur verification
    let r0 = h.step_frame(0, 0.0, |_| Ok(())).unwrap();
    assert!(r0.composited_frame_diff.is_some());

    // Frame 1: clean UI frame with live backdrop -> Vello must NOT re-rasterize, blur still matches Golden!
    let r1 = h.step_frame(1, 16.0, |_| Ok(())).unwrap();
    assert_eq!(
        r1.candidate_vello_raster_count, r0.candidate_vello_raster_count,
        "static frosted-glass UI must skip redundant Vello rasterization on clean frame"
    );

    // Frame 2: nudge `#g1` gap from 8px to 6px (deeper inside `< 3*sigma` halo)
    h.step_frame(2, 32.0, |m| m.set_style("#g1", "left", "62px"))
        .unwrap();

    // Frame 3: viewport resize (`360x200` -> `400x220`) forcing full target & blur reallocation
    h.step_frame(3, 48.0, |m| m.set_viewport(400, 220, 1.0))
        .unwrap();
}

/// Dimension 3A: Element `A -> B -> C` movement clearing old `box-shadow` / `outline` outsets
/// with zero ghosting, plus translucent badge updated atop a translucent panel without erasing
/// holes in the underlying layer.
#[test]
fn d3_element_move_clear_box_shadow_and_translucent_stack_no_hole_punch() {
    let html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; overflow: hidden; font-family: "DejaVu Sans", sans-serif; color: #fff; }
  #translucent-base {
    position: absolute;
    left: 20px;
    top: 20px;
    width: 260px;
    height: 140px;
    border-radius: 12px;
    background: rgba(30, 64, 175, 0.48);
  }
  #translucent-overlay {
    position: absolute;
    left: 48px;
    top: 44px;
    width: 110px;
    height: 48px;
    border-radius: 8px;
    background: rgba(244, 63, 94, 0.52);
  }
  #mover {
    position: absolute;
    left: 18px;
    top: 18px;
    width: 64px;
    height: 32px;
    border-radius: 6px;
    background: #10b981;
    box-shadow: 0 6px 12px rgba(0, 0, 0, 0.70);
    outline: 2px solid #facc15;
  }
</style>
</head>
<body>
  <div id="translucent-base">
    <div id="translucent-overlay">ALPHA 1</div>
  </div>
  <div id="mover">MOVE</div>
</body>
</html>"#;

    let mut h = make_harness("d3_move_clear_and_translucent_stack", html, 320, 190);
    h.enable_procedural_backdrop(5);

    h.step_frame(0, 0.0, |_| Ok(())).unwrap();
    // Move `A -> B`
    h.step_frame(1, 16.0, |m| {
        m.set_style("#mover", "left", "124px")?;
        m.set_style("#mover", "top", "74px")
    })
    .unwrap();
    // Mutate translucent child stacked over translucent base (must never punch a clear hole!)
    h.step_frame(2, 32.0, |m| {
        m.set_text_content("#translucent-overlay", "ALPHA 2")?;
        m.set_style("#translucent-overlay", "background-color", "rgba(168, 85, 247, 0.55)")
    })
    .unwrap();
    // Move `B -> C` via CSS transform + resize
    h.step_frame(3, 48.0, |m| {
        m.set_style("#mover", "transform", "translate(88px, 42px)")
    })
    .unwrap();
}

/// Dimension 3B: `<canvas>` dynamic GPU texture sandwiched in CSS stacking-context Z-order
/// (`bottom HTML z:1` -> `<canvas> z:2` -> `top HTML badge z:3`) + dynamic canvas texture
/// updates + container scrolling & opacity animation.
#[test]
fn d3_canvas_sandwich_z_order_and_dynamic_scroll_animation() {
    let mut rows = String::new();
    for i in 0..24 {
        rows.push_str(&format!(r#"<div class="item">Row {i:02}</div>"#));
    }
    let html = format!(
        r#"<!DOCTYPE html>
<html>
<head>
<style>
  body {{ margin: 0; background: #0f172a; font-family: "DejaVu Sans", sans-serif; color: #fff; }}
  #bottom-panel {{
    position: absolute;
    left: 24px;
    top: 24px;
    width: 130px;
    height: 110px;
    z-index: 1;
    background: rgb(29, 78, 216);
    border-radius: 10px;
  }}
  #mid-canvas {{
    position: absolute;
    left: 64px;
    top: 44px;
    width: 96px;
    height: 80px;
    z-index: 2;
  }}
  #top-badge {{
    position: absolute;
    left: 96px;
    top: 64px;
    width: 92px;
    height: 44px;
    z-index: 3;
    background: rgb(225, 29, 72);
    border-radius: 8px;
  }}
  #scroller {{
    position: absolute;
    left: 204px;
    top: 20px;
    width: 100px;
    height: 130px;
    overflow-y: scroll;
    background: #1e293b;
  }}
  .item {{ height: 20px; font-size: 11px; line-height: 20px; padding-left: 4px; }}
</style>
</head>
<body>
  <div id="bottom-panel">BOTTOM</div>
  <canvas id="mid-canvas" width="96" height="80"></canvas>
  <div id="top-badge">TOP Z3</div>
  <div id="scroller">{rows}</div>
</body>
</html>"#
    );

    let mut h = make_harness("d3_canvas_sandwich_z_order", &html, 320, 180);
    let make_canvas_pixels = |g_val: u8| -> Vec<u8> {
        let mut px = vec![0u8; 96 * 80 * 4];
        for chunk in px.chunks_exact_mut(4) {
            chunk.copy_from_slice(&[16, g_val, 80, 255]);
        }
        px
    };

    let c0 = make_canvas_pixels(200);
    h.step_frame(0, 0.0, |m| {
        m.bind_canvas_rgba("#mid-canvas", 2, 96, 80, &c0)
    })
    .unwrap();

    // Verify physical Z-order pixels directly on Candidate UI readback:
    // - (40, 40): Bottom panel only -> blue (B > 180, R < 60)
    // - (80, 56): Canvas overlaps Bottom panel -> emerald green (G == 200, R == 16)
    // - (120, 80): Top badge overlaps Canvas -> crimson red (R > 200, G < 50)
    let (_, _, rgba) = h
        .candidate_exec
        .readback_dynamic_texture_rgba8(1)
        .expect("readback UI texture");
    let px = |x: u32, y: u32| -> [u8; 4] {
        let off = ((y * 320 + x) * 4) as usize;
        [rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]]
    };
    assert!(px(40, 40)[2] > 180 && px(40, 40)[0] < 60, "bottom panel visible at (40,40)");
    assert_eq!(px(80, 56), [16, 200, 80, 255], "mid <canvas> must occlude bottom HTML");
    assert!(px(120, 80)[0] > 200 && px(120, 80)[1] < 50, "top HTML must occlude <canvas>");

    // Subsequent frames: update `<canvas>` texture + scroll `#scroller` + animate `#top-badge`
    for f in 1..=4 {
        let c_next = make_canvas_pixels(120 + (f as u8) * 20);
        h.step_frame(f, (f as f64) * 16.667, |m| {
            m.bind_canvas_rgba("#mid-canvas", 2, 96, 80, &c_next)?;
            m.scroll_to("#scroller", 0.0, (f * 30) as f64)?;
            m.set_style("#top-badge", "transform", &format!("translateY({}px)", f * 3))
        })
        .unwrap();
    }
}

/// Dimension 4: Executes all 4 representative workloads (Idle Steady-State, Camera Sweep Local
/// HUD, Continuous Animation + List Scroll, and 72-Frame Lifecycle / 3x Scene-Switch Memory
/// Stress), writes machine-readable JSON, and verifies steady-state & VRAM reclamation invariants.
#[test]
fn d4_four_representative_workloads_benchmark_json_and_vram_gate() {
    let out_path = std::env::var("FORGEAX_UI_ORACLE_BENCH_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from("/tmp/forgeax-ui-oracle-artifacts/ui-arch-benchmark-baseline.json")
        });
    let report = run_four_workload_benchmarks(Some(&out_path))
        .expect("run 4 representative UI workloads");
    assert!(out_path.is_file(), "benchmark JSON must be written to disk");
    assert_eq!(report.workloads.len(), 4);

    for w in &report.workloads {
        assert!(w.oracle_verification.passed, "Oracle spot-check failed for {}", w.id);
        assert!(w.oracle_verification.geometry_zero_deviation);
        assert_eq!(w.oracle_verification.out_of_bounds_pixels, 0);
        assert!(w.stages_us.total_frame.p50 <= w.stages_us.total_frame.p95);
        assert!(w.stages_us.total_frame.p95 <= w.stages_us.total_frame.p99);
        assert!(w.stages_us.total_frame.p99 <= w.stages_us.total_frame.max);
    }

    let idle = &report.workloads[0];
    assert_eq!(idle.id, "idle_steady_state");
    assert_eq!(
        idle.raster_metrics.vello_gpu_raster_runs, 0,
        "Idle steady-state frames must execute 0 redundant Vello GPU raster passes"
    );

    let lifecycle = &report.workloads[3];
    assert_eq!(lifecycle.id, "lifecycle_scene_switch_memory_stress");
    assert_eq!(lifecycle.raster_metrics.frames_measured, 72);
    assert!(
        lifecycle.memory_watermarks_bytes.gpu_ui_vram_after_reclaim_bytes
            < lifecycle.memory_watermarks_bytes.gpu_ui_vram_peak_bytes,
        "Scene-switch teardown + cache trim must reclaim transient UI & blur VRAM (peak={} vs after={})",
        lifecycle.memory_watermarks_bytes.gpu_ui_vram_peak_bytes,
        lifecycle.memory_watermarks_bytes.gpu_ui_vram_after_reclaim_bytes
    );
}

use super::*;

fn test_doc(html: &str) -> UiDocument {
    UiDocument::new(html, 240, 160, 1.0, vec![]).unwrap()
}

fn test_doc_with_font(html: &str) -> UiDocument {
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    UiDocument::new(html, 240, 200, 1.0, font).unwrap()
}

fn find_el(doc: &UiDocument, selector: &str) -> u64 {
    doc.query(doc.root(), selector).unwrap()[0]
}

#[test]
fn red_green_hud_locname_plateau_skips_stylo_traversal_and_wakes_on_exact_boundary() {
    let html = "<style>\
        body { margin: 0; }\
        .hud-locname.on {\
            width: 80px; height: 24px; background: red;\
            animation: locfade 1000ms linear infinite;\
        }\
        @keyframes locfade {\
            0% { opacity: 0; }\
            10% { opacity: 1; }\
            90% { opacity: 1; }\
            100% { opacity: 0; }\
        }\
    </style>\
    <div class='hud-locname on'></div>";
    let mut doc = test_doc(html);
    let hud = find_el(&doc, ".hud-locname");
    assert!(!doc.paint().unwrap().is_empty());
    // At t=0ms we are in the 0%..10% ramp: immediate tick required.
    assert!(doc.needs_clock_tick());
    assert_eq!(doc.next_animation_wake_ms(), 0.0);

    // First frame inside 10%..90% plateau settles opacity = 1 and arms wake at 900ms.
    doc.set_time(150.0).unwrap();
    let _ = doc.paint().unwrap();
    assert_eq!(doc.computed_style(hud, "opacity").unwrap(), "1");
    assert!(!doc.needs_clock_tick());
    assert!((doc.next_animation_wake_ms() - 900.0).abs() < 1e-3);
    let settled_layout_ver = doc.layout_version();

    // Subsequent frames inside 10%..90% plateau must not dirty, must not bump layout_version,
    // and must visit 0 elements in Stylo even if resolve_with_repaint is called directly.
    for t in [200.0, 350.0, 500.0, 750.0, 899.0] {
        doc.set_time(t).unwrap();
        assert!(!doc.is_dirty(), "set_time({t}) inside plateau must not dirty document");
        assert!(!doc.needs_clock_tick(), "plateau at {t}ms must report needs_clock_tick=false");
        assert!((doc.next_animation_wake_ms() - 900.0).abs() < 1e-3);
        assert!(!doc.document.resolve_with_repaint(t / 1000.0));
        let visited = doc.document.last_stylo_phases_us()[4];
        assert_eq!(visited, 0, "plateau frame at {t}ms must visit 0 Stylo elements");
        assert_eq!(doc.layout_version(), settled_layout_ver);
    }

    // Exact boundary wake at 900ms and first ramp sample at 950ms: 0 frame lag, 0 style drift.
    doc.set_time(900.0).unwrap();
    assert!(doc.is_dirty(), "reaching plateau end 900ms must wake document");
    doc.resolve();
    assert!(doc.needs_clock_tick(), "90%..100% fade-out ramp requires per-frame ticks");

    doc.set_time(950.0).unwrap();
    let opacity: f32 = doc.computed_style(hud, "opacity").unwrap().parse().unwrap();
    assert!(
        (opacity - 0.5).abs() < 0.02,
        "first frame into 90%..100% ramp at 950ms must sample ~0.5, got {opacity}"
    );

    // Second iteration plateau [1100ms, 1900ms) must re-enter sleep and wake at 1900ms.
    doc.set_time(1150.0).unwrap();
    let _ = doc.paint().unwrap();
    assert_eq!(doc.computed_style(hud, "opacity").unwrap(), "1");
    assert!(!doc.needs_clock_tick());
    assert!((doc.next_animation_wake_ms() - 1900.0).abs() < 1e-3);

    doc.set_time(1500.0).unwrap();
    assert!(!doc.is_dirty());
    doc.set_time(1950.0).unwrap();
    let op2: f32 = doc.computed_style(hud, "opacity").unwrap().parse().unwrap();
    assert!((op2 - 0.5).abs() < 0.02, "second cycle exit at 1950ms got {op2}");
}

#[test]
fn animation_delay_fill_modes_and_display_none_restart_lifecycle() {
    // 1. animation-delay + fill-mode: backwards / none / forwards / both
    let mut doc = test_doc(
        "<style>\
            body { margin: 0; }\
            #back { width: 30px; height: 20px; opacity: 0.25; animation: anim 600ms linear 400ms backwards; }\
            #fwd  { width: 30px; height: 20px; opacity: 0.25; animation: anim 600ms linear 400ms forwards; }\
            #both { width: 30px; height: 20px; opacity: 0.25; animation: anim 600ms linear 400ms both; }\
            @keyframes anim { 0% { opacity: 1; } 100% { opacity: 0; } }\
        </style>\
        <div id='back'></div><div id='fwd'></div><div id='both'></div>",
    );
    let back = find_el(&doc, "#back");
    let fwd = find_el(&doc, "#fwd");
    let both = find_el(&doc, "#both");
    let _ = doc.paint().unwrap();

    // During 0..400ms delay: backwards & both hold 0% (1.0), forwards holds base (0.25),
    // and the document sleeps until 400.0ms!
    assert_eq!(doc.computed_style(back, "opacity").unwrap(), "1");
    assert_eq!(doc.computed_style(both, "opacity").unwrap(), "1");
    assert_eq!(doc.computed_style(fwd, "opacity").unwrap(), "0.25");
    assert!(!doc.needs_clock_tick());
    assert!((doc.next_animation_wake_ms() - 400.0).abs() < 1e-3);

    doc.set_time(200.0).unwrap();
    assert!(!doc.is_dirty(), "delay phase before 400ms must not wake Stylo");

    // Instant wake at end of animation-delay (400ms -> 700ms midpoint -> 1000ms completion).
    doc.set_time(400.0).unwrap();
    assert!(doc.is_dirty(), "exact delay boundary 400ms must wake document");
    let _ = doc.paint().unwrap();
    assert!(doc.needs_clock_tick());

    doc.set_time(700.0).unwrap();
    for id in [back, fwd, both] {
        let v: f32 = doc.computed_style(id, "opacity").unwrap().parse().unwrap();
        assert!((v - 0.5).abs() < 0.02, "midpoint at 700ms expected 0.5, got {v}");
    }

    doc.set_time(1000.0).unwrap();
    let _ = doc.paint().unwrap();
    // At completion: backwards reverts to base 0.25; forwards & both retain 0.
    assert_eq!(doc.computed_style(back, "opacity").unwrap(), "0.25");
    assert_eq!(doc.computed_style(fwd, "opacity").unwrap(), "0");
    assert_eq!(doc.computed_style(both, "opacity").unwrap(), "0");
    assert!(!doc.needs_clock_tick());
    assert_eq!(doc.next_animation_wake_ms(), f64::INFINITY);

    // Subsequent class & inline style mutations must NOT drop forwards/both fill values.
    doc.set_attribute(fwd, "class", Some("mutated".into())).unwrap();
    doc.set_style(fwd, "color", "rgb(0, 255, 0)", "").unwrap();
    doc.set_attribute(both, "class", Some("mutated".into())).unwrap();
    assert_eq!(doc.computed_style(fwd, "opacity").unwrap(), "0");
    assert_eq!(doc.computed_style(both, "opacity").unwrap(), "0");

    // 2. display:none -> block restarts animation cleanly.
    doc.set_style(both, "display", "none", "").unwrap();
    doc.set_time(1100.0).unwrap();
    let _ = doc.paint().unwrap();
    doc.set_style(both, "display", "block", "").unwrap();
    doc.set_time(1200.0).unwrap();
    let _ = doc.paint().unwrap();
    // Restarted at t=1200ms with 400ms delay -> wake at 1600ms, backwards fill = 1.
    assert_eq!(doc.computed_style(both, "opacity").unwrap(), "1");
    assert!((doc.next_animation_wake_ms() - 1600.0).abs() < 1e-3);
}

#[test]
fn parent_visibility_hidden_with_visible_descendant_never_misses_animation_updates() {
    // Both parent-animated (moving a visible child) and child-animated inside a
    // `visibility: hidden` parent must tick every frame without pruning.
    let mut doc = test_doc(
        "<style>\
            body { margin: 0; }\
            #hidden-parent {\
                position: absolute; left: 0; top: 0; width: 60px; height: 30px;\
                visibility: hidden;\
                animation: slide 1000ms linear infinite;\
            }\
            #visible-child {\
                width: 40px; height: 20px; background: red;\
                visibility: visible;\
                animation: pulse 1000ms linear infinite;\
            }\
            @keyframes slide { from { transform: translateX(0px); } to { transform: translateX(100px); } }\
            @keyframes pulse { from { opacity: 0.2; } to { opacity: 1; } }\
        </style>\
        <div id='hidden-parent'><div id='visible-child'></div></div>",
    );
    let child = find_el(&doc, "#visible-child");
    let _ = doc.paint().unwrap();
    assert!(
        doc.needs_clock_tick(),
        "visibility:hidden parent with visibility:visible child must remain actively ticking"
    );

    doc.set_time(500.0).unwrap();
    assert!(doc.is_dirty());
    let rect = doc.rect(child).unwrap();
    assert!(
        (rect[0] - 50.0).abs() < 1.0,
        "parent transform animation must translate visible child to x~50, got {:?}",
        rect
    );
    let child_op: f32 = doc.computed_style(child, "opacity").unwrap().parse().unwrap();
    assert!(
        (child_op - 0.6).abs() < 0.02,
        "visible child opacity animation must update to ~0.6, got {child_op}"
    );

    // When the child ALSO becomes visibility:hidden, the whole subtree is truly invisible
    // and infinite visual-only animations sleep; flipping child back to visible catches up immediately!
    doc.set_style(child, "visibility", "hidden", "").unwrap();
    let _ = doc.paint().unwrap();
    assert!(
        !doc.needs_clock_tick(),
        "fully hidden subtree with infinite visual-only animations should sleep"
    );
    assert_eq!(doc.next_animation_wake_ms(), f64::INFINITY);

    doc.set_time(750.0).unwrap();
    doc.set_style(child, "visibility", "visible", "").unwrap();
    let rect_after = doc.rect(child).unwrap();
    assert!(
        (rect_after[0] - 75.0).abs() < 1.0,
        "re-showing child at 750ms must catch up parent animation on the exact same frame, got {:?}",
        rect_after
    );
}

#[test]
fn in_place_set_style_lazy_serialization_important_shorthands_roundtrip_and_selectors() {
    // 1. Lazy serialization & 100% consistency across set_style_prop / attribute("style") / style_value / computed_style
    let mut doc = test_doc(
        "<style>\
            .card { border-top: 0px solid black; padding-left: 0px; }\
            .card:has([style]) { border-top-width: 4px; }\
            .card:has([style*='24px']) { padding-left: 18px; }\
            div[style*='120px'] { background-color: rgb(0, 255, 0); }\
        </style>\
        <section class='card'><div id='target'></div></section>\
        <div id='plain' style='width: 64px; opacity: 0.8'></div>",
    );
    let card = find_el(&doc, ".card");
    let target = find_el(&doc, "#target");
    let plain = find_el(&doc, "#plain");
    let _ = doc.paint().unwrap();

    // Verify lazy flag works when no [style] selector depends on it (on a standalone doc):
    {
        let mut pure_doc = test_doc("<div id='hud'></div>");
        let hud = find_el(&pure_doc, "#hud");
        pure_doc.paint().unwrap();
        assert!(pure_doc.set_style_prop(hud, "opacity", "0.5", "").unwrap());
        assert!(
            pure_doc
                .node(hud)
                .unwrap()
                .element_data()
                .unwrap()
                .style_attr_dirty,
            "in-place set_style_prop must defer string serialization when no [style] selector exists"
        );
        // No-op repeat write returns false and does not mark dirty after resolve.
        pure_doc.paint().unwrap();
        assert!(!pure_doc.set_style_prop(hud, "opacity", "0.5", "").unwrap());
        assert!(!pure_doc.is_dirty());
        // Reading style_value reads directly without forcing full attribute serialization,
        // and reading attribute("style") lazily serializes exact canonical CSSOM output.
        assert_eq!(pure_doc.style_value(hud, "opacity").unwrap(), "0.5");
        assert_eq!(
            pure_doc.attribute(hud, "style").unwrap().as_deref(),
            Some("opacity: 0.5;")
        );
        // Dynamically inserting a `<style>` with `[style*="0.5"]` while `style_attr_dirty` is true must match!
        assert!(pure_doc.set_style_prop(hud, "width", "92px", "").unwrap());
        assert!(pure_doc.node(hud).unwrap().element_data().unwrap().style_attr_dirty);
        let style_el = pure_doc.create_element("style").unwrap();
        pure_doc
            .set_text_content(style_el, "div[style*='92px'] { color: rgb(12, 34, 56); }")
            .unwrap();
        let body = find_el(&pure_doc, "body");
        pure_doc.insert(body, style_el, 0).unwrap();
        assert_eq!(
            pure_doc.computed_style(hud, "color").unwrap(),
            "rgb(12, 34, 56)",
            "dynamically inserted [style*=...] rule must materialize dirty inline styles before matching"
        );
    }

    // 2. [style*="..."] and :has([style]) / :has([style*="..."]) selector linkage
    assert_eq!(doc.computed_style(card, "border-top-width").unwrap(), "0px");
    assert!(doc.set_style_prop(target, "width", "120px", "").unwrap());
    // Immediate querySelector / matches BEFORE resolve() must already match!
    assert!(doc.matches(target, "[style*='120px']").unwrap());
    assert!(doc.matches(card, ":has([style])").unwrap());
    assert_eq!(doc.query(doc.root(), "[style*='120px']").unwrap(), vec![target]);
    assert_eq!(doc.computed_style(target, "background-color").unwrap(), "rgb(0, 255, 0)");
    assert_eq!(doc.computed_style(card, "border-top-width").unwrap(), "4px");
    assert_eq!(doc.computed_style(card, "padding-left").unwrap(), "0px");

    doc.set_style_prop(target, "margin-left", "24px", "").unwrap();
    assert_eq!(doc.computed_style(card, "padding-left").unwrap(), "18px");

    // 3. !important override & revocation + shorthand/longhand interleaving + removeProperty + A->B->A
    assert_eq!(doc.computed_style(plain, "width").unwrap(), "64px");
    assert_eq!(doc.computed_style(plain, "opacity").unwrap(), "0.8");

    // A -> B -> A roundtrip with non-zero initial values
    doc.set_style(plain, "width", "140px", "").unwrap();
    assert_eq!(doc.computed_style(plain, "width").unwrap(), "140px");
    doc.set_style(plain, "width", "64px", "").unwrap();
    assert_eq!(doc.computed_style(plain, "width").unwrap(), "64px");

    // !important set -> normal revocation
    doc.set_style(plain, "color", "rgb(255, 0, 0)", "important").unwrap();
    assert_eq!(doc.style_priority(plain, "color").unwrap(), "important");
    assert_eq!(doc.computed_style(plain, "color").unwrap(), "rgb(255, 0, 0)");
    doc.set_style(plain, "color", "rgb(0, 0, 255)", "").unwrap();
    assert_eq!(doc.style_priority(plain, "color").unwrap(), "");
    assert_eq!(doc.computed_style(plain, "color").unwrap(), "rgb(0, 0, 255)");

    // Shorthand (`margin` / `border` / `background`) interleaved with longhands & remove_style_prop
    doc.set_style(plain, "margin", "10px", "").unwrap();
    doc.set_style(plain, "margin-left", "30px", "").unwrap();
    assert_eq!(doc.style_value(plain, "margin").unwrap(), "10px 10px 10px 30px");
    assert_eq!(doc.computed_style(plain, "margin-left").unwrap(), "30px");
    doc.set_style(plain, "margin", "8px", "").unwrap();
    assert_eq!(doc.computed_style(plain, "margin-left").unwrap(), "8px");
    let removed_left = doc.remove_style_prop(plain, "margin-left").unwrap();
    assert_eq!(removed_left, "8px");
    assert_eq!(doc.style_value(plain, "margin-left").unwrap(), "");
    assert_eq!(doc.computed_style(plain, "margin-left").unwrap(), "0px");

    doc.set_style(plain, "border", "2px solid rgb(200, 10, 20)", "").unwrap();
    doc.set_style(plain, "border-top-color", "rgb(1, 2, 3)", "").unwrap();
    assert_eq!(doc.computed_style(plain, "border-top-color").unwrap(), "rgb(1, 2, 3)");
    assert_eq!(doc.computed_style(plain, "border-bottom-color").unwrap(), "rgb(200, 10, 20)");

    doc.set_style(plain, "background", "rgb(11, 22, 33)", "").unwrap();
    doc.set_style(plain, "background-color", "rgb(44, 55, 66)", "").unwrap();
    assert_eq!(doc.computed_style(plain, "background-color").unwrap(), "rgb(44, 55, 66)");
}

#[test]
fn adaptive_container_text_wrap_expansion_triggers_parent_relayout() {
    let mut doc = test_doc_with_font(
        "<style>\
            body { margin: 0; font: 16px sans-serif; }\
            #wrap { width: 80px; display: flex; flex-direction: column; }\
            #label { line-height: 20px; }\
            #below { height: 16px; background: blue; }\
        </style>\
        <div id='wrap'><div id='label'>OK</div></div><div id='below'></div>",
    );
    let wrap = find_el(&doc, "#wrap");
    let label = find_el(&doc, "#label");
    let below = find_el(&doc, "#below");

    let before_wrap = doc.rect(wrap).unwrap();
    let before_below = doc.rect(below).unwrap();
    let before_ver = doc.layout_version();

    // Expanding textContent so it wraps across multiple lines inside an auto-height container
    // MUST grow `#wrap`, push `#below` downward, and increment `layout_version`.
    doc.set_text_content(
        label,
        "LONG WORD WRAPPING ACROSS MULTIPLE LINES INSIDE AUTO CONTAINER",
    )
    .unwrap();

    let after_wrap = doc.rect(wrap).unwrap();
    let after_below = doc.rect(below).unwrap();
    let after_ver = doc.layout_version();

    assert!(
        after_wrap[3] > before_wrap[3] * 2.0,
        "adaptive parent height must grow on text wrap: before={:?}, after={:?}",
        before_wrap,
        after_wrap
    );
    assert!(
        (after_below[1] - after_wrap[3]).abs() < 0.5 && after_below[1] > before_below[1],
        "following sibling must shift down with expanded parent: before={:?}, after={:?}",
        before_below,
        after_below
    );
    assert!(after_ver > before_ver, "layout_version must increment when container grows");
}

#[test]
fn red_green_fill_mode_forwards_survives_subsequent_set_style() {
    let mut doc = test_doc(
        "<style>\
            body { margin: 0; }\
            #box { width: 40px; height: 20px; opacity: 1; color: rgb(255, 0, 0); animation: hide 500ms linear forwards; }\
            @keyframes hide { from { opacity: 1; } to { opacity: 0; } }\
        </style>\
        <div id='box'></div>",
    );
    let box_id = find_el(&doc, "#box");
    doc.paint().unwrap();

    doc.set_time(600.0).unwrap();
    assert_eq!(doc.computed_style(box_id, "opacity").unwrap(), "0");

    doc.set_attribute(box_id, "class", Some("active".into())).unwrap();
    doc.set_style(box_id, "color", "rgb(0, 255, 0)", "").unwrap();
    assert_eq!(doc.computed_style(box_id, "color").unwrap(), "rgb(0, 255, 0)");
    assert_eq!(doc.computed_style(box_id, "opacity").unwrap(), "0");
}

#[test]
fn red_green_set_style_important_override_and_revocation() {
    let mut doc = test_doc("<div id='t' style='color: rgb(10, 20, 30)'></div>");
    let t = find_el(&doc, "#t");
    assert_eq!(doc.computed_style(t, "color").unwrap(), "rgb(10, 20, 30)");

    doc.set_style(t, "color", "rgb(255, 0, 0)", "important").unwrap();
    assert_eq!(doc.computed_style(t, "color").unwrap(), "rgb(255, 0, 0)");
    assert!(doc.attribute(t, "style").unwrap().unwrap().contains("!important"));

    doc.set_style(t, "color", "rgb(0, 0, 255)", "").unwrap();
    assert_eq!(doc.computed_style(t, "color").unwrap(), "rgb(0, 0, 255)");
    assert!(!doc.attribute(t, "style").unwrap().unwrap().contains("!important"));
}

#[test]
fn differential_oracle_incremental_plateau_pruning_matches_full_recompute_bit_for_bit() {
    let html = "<style>\
        body { margin: 0; background: #101820; }\
        .hud-locname.on {\
            position: absolute; left: 16px; top: 12px; width: 96px; height: 28px;\
            background: #e04030;\
            animation: banner 1000ms linear infinite alternate;\
        }\
        #delayed {\
            position: absolute; left: 16px; top: 56px; width: 64px; height: 24px;\
            background: #20a0ff; opacity: 0.2;\
            animation: pop 600ms ease 250ms both;\
        }\
        #vis-parent {\
            position: absolute; left: 120px; top: 20px; width: 60px; height: 60px;\
            visibility: hidden;\
            animation: drift 800ms linear infinite;\
        }\
        #vis-child {\
            width: 32px; height: 32px; background: #40e080; visibility: visible;\
        }\
        @keyframes banner {\
            0% { opacity: 0; transform: translateY(-10px); }\
            15% { opacity: 1; transform: translateY(0px); }\
            85% { opacity: 1; transform: translateY(0px); }\
            100% { opacity: 0.25; transform: translateY(8px); }\
        }\
        @keyframes pop {\
            0% { opacity: 0; }\
            30% { opacity: 1; }\
            70% { opacity: 1; }\
            100% { opacity: 0.5; }\
        }\
        @keyframes drift {\
            0% { transform: translateX(0px); }\
            25% { transform: translateX(20px); }\
            75% { transform: translateX(20px); }\
            100% { transform: translateX(40px); }\
        }\
    </style>\
    <div class='hud-locname on'></div>\
    <div id='delayed'></div>\
    <div id='vis-parent'><div id='vis-child'></div></div>";

    let mut candidate = test_doc(html);
    let cand_hud = find_el(&candidate, ".hud-locname");
    let cand_delayed = find_el(&candidate, "#delayed");
    let cand_child = find_el(&candidate, "#vis-child");

    let mut last_cand_rgba = candidate.paint().unwrap();
    assert!(!last_cand_rgba.is_empty());

    for step in 1..=44 {
        let t = (step as f64) * 50.0; // 50ms .. 2200ms (spans delay, forward & reverse plateaus, infinite cycles)
        if step == 12 {
            candidate
                .set_style_prop(cand_delayed, "background-color", "rgb(240, 180, 20)", "")
                .unwrap();
        }
        candidate.set_time(t).unwrap();
        let next_bytes = candidate.paint().unwrap();
        if !next_bytes.is_empty() {
            last_cand_rgba = next_bytes;
        }

        // Golden reference: non-incremental document starting at t=0 and forced to re-cascade
        // the entire tree on every step without plateau skipping.
        let mut oracle = test_doc(html);
        let _ = oracle.paint().unwrap();
        let ora_delayed = find_el(&oracle, "#delayed");
        for s in 1..=step {
            if s == 12 {
                oracle
                    .set_attribute(
                        ora_delayed,
                        "style",
                        Some("background-color: rgb(240, 180, 20);".into()),
                    )
                    .unwrap();
            }
            let ts = (s as f64) * 50.0;
            oracle.time_ms = ts;
            oracle.document.set_incremental_layout(false);
            let _ = oracle.document.resolve_with_repaint(ts / 1000.0);
        }
        oracle.dirty = true;
        let ora_rgba = oracle.paint().unwrap();

        let ora_hud = find_el(&oracle, ".hud-locname");
        let ora_child = find_el(&oracle, "#vis-child");
        for (cid, oid, prop) in [
            (cand_hud, ora_hud, "opacity"),
            (cand_hud, ora_hud, "transform"),
            (cand_delayed, ora_delayed, "opacity"),
            (cand_delayed, ora_delayed, "background-color"),
        ] {
            assert_eq!(
                candidate.computed_style(cid, prop).unwrap(),
                oracle.computed_style(oid, prop).unwrap(),
                "style mismatch on {prop} at t={t}ms"
            );
        }
        assert_eq!(
            candidate.rect(cand_child).unwrap(),
            oracle.rect(ora_child).unwrap(),
            "visible child rect mismatch at t={t}ms"
        );
        assert_eq!(
            last_cand_rgba, ora_rgba,
            "RGBA pixel buffer diverged from golden oracle at t={t}ms"
        );
    }
}

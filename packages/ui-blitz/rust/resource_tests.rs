use super::*;

fn resource_document(html: &str) -> UiDocument {
    UiDocument::with_resources(
        html,
        180,
        60,
        1.0,
        vec![],
        None,
        Some("https://ui.test/guide/".into()),
    )
    .unwrap()
}

#[test]
fn nested_stylesheets_resolve_against_their_source_and_transport_failure_unblocks() {
    let mut doc =
        resource_document("<link rel=stylesheet href=css/main.css><div id=box></div>");
    let requests = doc.resource_requests();
    assert_eq!(requests.len(), 1);
    let first = requests[0];
    assert_eq!(
        doc.resource_url(first).unwrap(),
        "https://ui.test/guide/css/main.css"
    );
    doc.resource_response(
        first,
        b"@import './nested.css'; #box { width: 90px; height: 20px }".to_vec(),
    )
    .unwrap();
    let nested = doc.resource_requests()[0];
    assert_eq!(
        doc.resource_url(nested).unwrap(),
        "https://ui.test/guide/css/nested.css"
    );
    doc.resource_failed(nested, "package resource absent".into())
        .unwrap();
    assert_eq!(
        doc.resource_errors(),
        vec![
            "https://ui.test/guide/css/nested.css",
            "package resource absent"
        ]
    );
    assert!(doc.resource_requests().is_empty());
    assert!(!doc.document.has_pending_critical_resources());
    let box_id = doc.query(doc.root(), "#box").unwrap()[0];
    assert_eq!(doc.rect(box_id).unwrap()[2], 90.0);
    assert!(doc.resource_response(first, vec![]).is_err());
}

#[test]
fn verified_data_url_image_requires_no_host_resource_reader() {
    let mut doc = resource_document(
        "<style>body{margin:0}img{width:20px;height:20px}</style><img src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='>",
    );
    assert!(doc.resource_requests().is_empty());
    assert!(doc.resource_errors().is_empty());
    let pixels = doc.paint().unwrap();
    let offset = (10 * 180 + 10) * 4;
    assert_eq!(&pixels[offset..offset + 4], &[255, 0, 0, 255]);
}

#[test]
fn removed_font_stylesheet_rejects_its_late_response() {
    let mut doc = resource_document(
        "<style id=font>@font-face{font-family:Late;src:url(late.woff2)}</style><style>span{display:inline-block;font:32px Late}</style><span>iiiWW</span>",
    );
    let requests = doc.resource_requests();
    assert_eq!(requests.len(), 1);
    let span = doc.query(doc.root(), "span").unwrap()[0];
    let before = doc.rect(span).unwrap()[2];
    let style = doc.query(doc.root(), "#font").unwrap()[0];
    doc.remove(style).unwrap();
    let font = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
    doc.resource_response(requests[0], font).unwrap();
    assert_eq!(
        doc.rect(span).unwrap()[2],
        before,
        "retired font source cannot change live text layout"
    );
}

#[test]
fn companion_png_decodes_into_real_image_pixels() {
    let mut doc = resource_document(
        "<style>body{margin:0}img{width:20px;height:20px}</style><img src=red.png>",
    );
    let id = doc.resource_requests()[0];
    doc.resource_response(
        id,
        vec![
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0,
            1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248,
            207, 192, 240, 31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68,
            174, 66, 96, 130,
        ],
    )
    .unwrap();
    assert!(doc.resource_errors().is_empty());
    let pixels = doc.paint().unwrap();
    let offset = (10 * 180 + 10) * 4;
    assert_eq!(&pixels[offset..offset + 4], &[255, 0, 0, 255]);
}

#[test]
fn malformed_font_and_image_report_the_real_requested_url() {
    let mut doc = resource_document(
        "<style>@font-face { font-family: Demo; src: url('bad.woff2') } img { width:20px; height:20px }</style><img src=bad.png>",
    );
    for id in doc.resource_requests() {
        doc.resource_response(id, b"invalid payload".to_vec())
            .unwrap();
    }
    let errors = doc.resource_errors();
    assert_eq!(errors.len(), 4);
    assert!(
        errors
            .iter()
            .any(|value| value == "https://ui.test/guide/bad.woff2")
    );
    assert!(
        errors
            .iter()
            .any(|value| value == "https://ui.test/guide/bad.png")
    );
    assert!(errors.iter().any(|value| value.contains("Invalid WOFF2")));
    assert!(UiDocument::new("", 10, 10, 1.0, b"invalid font".to_vec()).is_err());
}

#[test]
fn loaded_font_family_falls_back_for_missing_author_glyphs() {
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::with_resources(
        "<style>@font-face{font-family:PublishedFallback;src:url(fallback.woff2)}html,body{margin:0;background:white}span{display:block;color:black;font:32px/40px 'Inventory Fixture'}</style><span>× ± é €</span>",
        240, 40, 1.0, font, Some("Inventory Fixture".into()), Some("https://fonts.test/".into()),
    ).unwrap();
    let span = doc.query(doc.root(), "span").unwrap()[0];
    let uncovered = doc.paint().unwrap();
    let fallback = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
    for request in doc.resource_requests() {
        doc.resource_response(request, fallback.clone()).unwrap();
    }
    assert!(doc.resource_errors().is_empty());
    let implicit = doc.paint().unwrap();
    assert!(
        implicit != uncovered,
        "loading a covering font must replace missing-glyph runs"
    );
    let node = doc.document.get_node(NodeId::from_u64(span)).unwrap();
    let layout = &node
        .element_data()
        .unwrap()
        .inline_layout_data
        .as_ref()
        .unwrap()
        .layout;
    for line in layout.lines() {
        for run in line.runs() {
            assert!(
                run.clusters()
                    .flat_map(|cluster| cluster.glyphs())
                    .all(|glyph| glyph.id != 0),
                "every published symbol must select a covered glyph"
            );
        }
    }
    doc.set_attribute(
        span,
        "style",
        Some("font-family:'Inventory Fixture',PublishedFallback".into()),
    )
    .unwrap();
    assert!(
        doc.paint().unwrap() == implicit,
        "implicit fallback must preserve author precedence and use the published glyphs"
    );
}

#[test]
fn authored_latin_family_uses_published_bootstrap_for_missing_arrow() {
    let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc");
    let font =
        std::fs::read(package.join("files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
    let mut doc = UiDocument::with_resources(
        "<link rel=stylesheet href=index.css><style>@font-face{font-family:Companion;src:url(files/noto-sans-sc-latin-wght-normal.woff2)}body{margin:0;background:white}span{display:block;font:32px/40px Companion;color:black}</style><span>→</span>",
        80, 40, 1.0, font, Some("Noto Sans SC Variable".into()), Some("https://fonts.test/".into()),
    ).unwrap();
    loop {
        let requests = doc.resource_requests();
        if requests.is_empty() {
            break;
        }
        for id in requests {
            let url = doc.resource_url(id).unwrap();
            let path = url.strip_prefix("https://fonts.test/").unwrap();
            doc.resource_response(id, std::fs::read(package.join(path)).unwrap())
                .unwrap();
        }
    }
    assert!(doc.resource_errors().is_empty());
    let fallback = doc.paint().unwrap();
    let span = doc.query(doc.root(), "span").unwrap()[0];
    doc.set_attribute(
        span,
        "style",
        Some("font-family:'Noto Sans SC Variable'".into()),
    )
    .unwrap();
    let explicit = doc.paint().unwrap();
    assert!(
        fallback == explicit,
        "implicit fallback must use the published glyph, not tofu"
    );
    doc.set_text_content(span, "\u{10ffff}").unwrap();
    assert!(
        doc.paint().unwrap() != explicit,
        "arrow must differ from an uncovered glyph"
    );
}

#[test]
fn published_woff2_subsets_extend_system_ui_with_distinct_chinese_glyphs() {
    // Exact production font dependency, with OFL license, owned by DevKit.
    // No font discovery or machine-system font participates in this gate.
    let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc");
    let font =
        std::fs::read(package.join("files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
    let mut doc = UiDocument::with_resources(
        "<link rel=stylesheet href=index.css><style>body { margin:0; font:32px/40px system-ui; color:black; background:white }</style>你好中文",
        160, 40, 1.0, font, Some("Noto Sans SC Variable".into()), Some("https://fonts.test/".into()),
    ).unwrap();
    let mut count = 0;
    loop {
        let requests = doc.resource_requests();
        if requests.is_empty() {
            break;
        }
        for id in requests {
            let url = doc.resource_url(id).unwrap();
            let path = url.strip_prefix("https://fonts.test/").unwrap();
            doc.resource_response(id, std::fs::read(package.join(path)).unwrap())
                .unwrap();
            count += 1;
        }
    }
    assert!(
        count > 100,
        "complete companion stylesheet must be followed"
    );
    assert!(doc.resource_errors().is_empty());
    let pixels = doc.paint().unwrap();
    let tiles: Vec<Vec<u8>> = (0..4)
        .map(|tile| {
            (0..40)
                .flat_map(|y| {
                    pixels[(y * 160 + tile * 32) * 4..(y * 160 + tile * 32 + 32) * 4]
                        .iter()
                        .copied()
                })
                .collect()
        })
        .collect();
    for index in 0..4 {
        assert!(
            tiles[index]
                .chunks_exact(4)
                .filter(|pixel| pixel[0] < 128 && pixel[3] > 128)
                .count()
                > 50
        );
        for other in 0..index {
            assert_ne!(
                tiles[index], tiles[other],
                "Chinese coverage must not collapse to one missing-glyph box"
            );
        }
    }
}

#[test]
fn dom_write_dedup_keeps_clean_document_clean() {
    let mut doc = UiDocument::new(
        "<div id='label'>HP 100</div><div id='box'><span>ok</span></div><input id='inp' value='abc'>",
        160,
        80,
        1.0,
        vec![],
    )
    .unwrap();
    let label = doc.query(doc.root(), "#label").unwrap()[0];
    let box_el = doc.query(doc.root(), "#box").unwrap()[0];
    let inp = doc.query(doc.root(), "#inp").unwrap()[0];
    let _ = doc.paint().unwrap();
    assert!(!doc.is_dirty());

    // Identical writes must not mark the document dirty.
    doc.set_text_content(label, "HP 100").unwrap();
    assert!(!doc.is_dirty());
    doc.set_input_value(inp, "abc").unwrap();
    assert!(!doc.is_dirty());
    doc.set_inner_html(box_el, "<span>ok</span>").unwrap();
    let _ = doc.paint().unwrap();
    assert!(!doc.is_dirty());
    doc.set_inner_html(box_el, "<span>ok</span>").unwrap();
    assert!(!doc.is_dirty());

    // Real changes still dirty the document.
    doc.set_text_content(label, "HP 99").unwrap();
    assert!(doc.is_dirty());
}

#[test]
fn promoted_canvas_layer_clears_inline_image_and_reads_cached_rect() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}#mini{width:120px;height:80px;border-radius:12px}</style><canvas id='mini'></canvas>",
        200,
        120,
        2.0,
        vec![],
    )
    .unwrap();
    let mini = doc.query(doc.root(), "#mini").unwrap()[0];
    doc.set_canvas_image(mini, 2, 2, vec![255; 16]).unwrap();
    let _ = doc.paint().unwrap();
    assert!(!doc.is_dirty());

    doc.set_canvas_layer_promoted(mini, true).unwrap();
    assert!(doc.is_dirty());
    let _ = doc.paint().unwrap();
    assert!(!doc.is_dirty());

    // Promoting again is a no-op and keeps document clean.
    doc.set_canvas_layer_promoted(mini, true).unwrap();
    assert!(!doc.is_dirty());

    let rect = doc.element_layer_rect(mini).unwrap();
    assert_eq!(rect.len(), 7);
    assert!((rect[2] - 240.0).abs() < 1.0, "scaled width={}", rect[2]);
    assert!((rect[3] - 160.0).abs() < 1.0, "scaled height={}", rect[3]);
    assert!((rect[4] - 24.0).abs() < 1.0, "scaled radius={}", rect[4]);
    assert_eq!(rect[5..], [200.0, 120.0]);
}

#[test]
fn add_font_registers_bytes_and_rejects_invalid_font() {
    let mut doc = UiDocument::new("<p>Hello</p>", 120, 40, 1.0, vec![]).unwrap();
    let ttf = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let a = intern_shared_font_bytes(ttf.clone());
    let b = intern_shared_font_bytes(ttf.clone());
    assert!(
        Arc::ptr_eq(&a, &b),
        "identical font payloads must share one Arc<Vec<u8>> backing buffer"
    );
    doc.add_font(ttf, Some("DejaVuTest".into())).unwrap();
    assert!(doc.is_dirty());
    let err = doc.add_font(vec![0, 1, 2, 3], None).unwrap_err();
    assert!(err.contains("ui-invalid-font"), "unexpected error: {err}");
}

#[test]
fn set_text_content_mutates_single_text_child_in_place() {
    let mut doc = UiDocument::new("<span id='hud'>HP 100</span>", 120, 40, 1.0, vec![]).unwrap();
    let hud = doc.query(doc.root(), "#hud").unwrap()[0];
    let _ = doc.paint().unwrap();
    let children_before = doc.children(hud).unwrap();
    assert_eq!(children_before.len(), 1);
    let text_child_id = children_before[0];

    doc.set_text_content(hud, "HP 88").unwrap();
    assert!(doc.is_dirty());
    assert_eq!(doc.text_content(hud).unwrap(), "HP 88");
    let children_after = doc.children(hud).unwrap();
    assert_eq!(
        children_after,
        vec![text_child_id],
        "single text child should be mutated in place without recreating nodes"
    );
    assert!(
        !doc.has_detached_candidates(),
        "in-place text mutation should not mark detached GC candidates"
    );
}

#[test]
fn detached_candidate_tracking_reclaims_orphans_and_clears_when_clean() {
    let mut doc = UiDocument::new("<div id='host'></div>", 64, 64, 1.0, vec![]).unwrap();
    assert!(!doc.has_detached_candidates());
    let host = doc.query(doc.root(), "#host").unwrap()[0];
    let orphan = doc.create_element("span").unwrap();
    assert!(doc.has_detached_candidates());
    // While JS retains `orphan`, collect_detached must keep it alive and keep tracking.
    assert_eq!(doc.collect_detached(&[orphan]).unwrap(), 0);
    assert!(doc.has_detached_candidates());
    // Attaching `orphan` into the live tree leaves zero detached roots after collection.
    doc.insert(host, orphan, 0).unwrap();
    assert_eq!(doc.collect_detached(&[]).unwrap(), 0);
    assert!(!doc.has_detached_candidates());
    // Removing it without retaining lets collect_detached reclaim it and clear the flag.
    doc.remove(orphan).unwrap();
    assert!(doc.has_detached_candidates());
    assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
    assert!(!doc.has_detached_candidates());
}

#[test]
fn resolve_caches_layout_until_mutated_and_resize_box_metrics_matches() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}#box{box-sizing:content-box;width:100px;height:40px;padding:6px 8px;border:2px solid #fff;}</style><div id='box'></div>",
        320,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let box_id = doc.query(doc.root(), "#box").unwrap()[0];
    let v0 = doc.layout_version();
    let m0 = doc.resize_box_metrics(box_id).unwrap();
    assert!(doc.layout_resolved);
    assert_eq!(m0, vec![8.0, 6.0, 100.0, 40.0, 120.0, 56.0, 0.0]);
    // Repeated read without mutation must not bump layout_version or invalidate layout_resolved.
    let m1 = doc.resize_box_metrics(box_id).unwrap();
    assert_eq!(m1, m0);
    assert_eq!(doc.layout_version(), v0);
    // Mutating style invalidates layout_resolved, bumps layout_version, and updates metrics.
    doc.set_style(box_id, "width", "140px", "").unwrap();
    assert!(!doc.layout_resolved);
    assert!(doc.layout_version() > v0);
    let m2 = doc.resize_box_metrics(box_id).unwrap();
    assert!(doc.layout_resolved);
    assert_eq!(m2, vec![8.0, 6.0, 140.0, 40.0, 160.0, 56.0, 0.0]);
}

#[test]
fn shadow_root_child_remove_and_collect_rebuilds_host_layout() {
    let mut doc = UiDocument::new("<div id='host'></div>", 320, 200, 1.0, vec![]).unwrap();
    let host = doc.query(doc.root(), "#host").unwrap()[0];
    let shadow = doc.attach_shadow(host).unwrap();
    let child = doc.create_element("div").unwrap();
    doc.set_style(child, "width", "100px", "").unwrap();
    doc.set_style(child, "height", "40px", "").unwrap();
    doc.insert(shadow, child, 0).unwrap();
    let _ = doc.paint().unwrap();

    doc.remove(child).unwrap();
    assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
    // Must rebuild the shadow host's layout_children instead of panicking on a freed SlotMap key.
    let _ = doc.paint().unwrap();
    assert_eq!(doc.rect(host).unwrap()[3], 0.0);
}

#[test]
fn shadow_root_fixed_child_remove_and_collect_prunes_hoisted_layout() {
    let mut doc = UiDocument::new(
        "<div id='host'></div><div id='sibling'>ok</div>",
        320,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let host = doc.query(doc.root(), "#host").unwrap()[0];
    let sibling = doc.query(doc.root(), "#sibling").unwrap()[0];
    let shadow = doc.attach_shadow(host).unwrap();
    let modal = doc.create_element("div").unwrap();
    doc.set_style(modal, "position", "fixed", "").unwrap();
    doc.set_style(modal, "left", "10px", "").unwrap();
    doc.set_style(modal, "top", "10px", "").unwrap();
    doc.set_style(modal, "width", "80px", "").unwrap();
    doc.set_style(modal, "height", "60px", "").unwrap();
    doc.insert(shadow, modal, 0).unwrap();
    let _ = doc.paint().unwrap();

    doc.remove(modal).unwrap();
    assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
    doc.set_text_content(sibling, "updated").unwrap();
    let _ = doc.paint().unwrap();
}

#[test]
fn remove_and_drop_all_children_prunes_hoisted_and_layout_children() {
    let mut doc = UiDocument::new(
        "<div id='box'><div style='position:fixed;left:0;top:0;width:40px;height:40px'></div><div style='width:50px;height:30px'></div></div>",
        320,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let container = doc.query(doc.root(), "#box").unwrap()[0];
    let _ = doc.paint().unwrap();
    assert_eq!(doc.rect(container).unwrap()[3], 30.0);

    doc.document
        .mutate()
        .remove_and_drop_all_children(NodeId::from_u64(container));
    doc.mark_dirty();
    let _ = doc.paint().unwrap();
    assert_eq!(doc.rect(container).unwrap()[3], 0.0);
}

#[test]
fn unchanged_viewport_and_form_state_avoid_spurious_dirty_and_same_size_canvas_preserves_layout() {
    let mut doc = UiDocument::new(
        "<input id='cb' type='checkbox'><canvas id='cv' width='4' height='4'></canvas>",
        320,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let cb = doc.query(doc.root(), "#cb").unwrap()[0];
    let cv = doc.query(doc.root(), "#cv").unwrap()[0];
    let _ = doc.paint().unwrap();
    assert!(!doc.dirty);
    assert!(doc.layout_resolved);

    // No-op viewport and checkbox writes must not mark the document dirty.
    doc.set_viewport(320, 200, 1.0).unwrap();
    assert!(!doc.dirty);
    doc.set_input_checked(cb, false).unwrap();
    assert!(!doc.dirty);

    // Real state change marks dirty.
    doc.set_input_checked(cb, true).unwrap();
    assert!(doc.dirty);
    let _ = doc.paint().unwrap();
    assert!(!doc.dirty);

    // First raster upload invalidates layout; identical pixel bytes skip dirtying completely,
    // while changed same-size pixel updates preserve layout_resolved and skip Stylo/Taffy resolve.
    let px = std::sync::Arc::new(vec![255u8; 4 * 4 * 4]);
    doc.set_canvas_image_arc(cv, 4, 4, px.clone()).unwrap();
    let _ = doc.paint().unwrap();
    assert!(doc.layout_resolved);
    assert!(!doc.dirty);

    doc.set_canvas_image_arc(cv, 4, 4, px).unwrap();
    assert!(!doc.dirty);
    assert!(doc.layout_resolved);

    let px2 = std::sync::Arc::new(vec![128u8; 4 * 4 * 4]);
    doc.set_canvas_image_arc(cv, 4, 4, px2).unwrap();
    assert!(doc.dirty);
    assert!(doc.layout_resolved);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn paint_vello_gpu_skips_identical_fingerprint_even_with_backdrop_filter() {
    let mut doc = UiDocument::new(
        "<div id='hud' style='width:64px;height:32px;backdrop-filter:blur(12px);background:rgba(0,0,0,0.4)'>OK</div>",
        128,
        64,
        1.0,
        vec![],
    )
    .unwrap();
    let hud = doc.query(doc.root(), "#hud").unwrap()[0];
    let mut scene = vello_gpu::Scene::new(128, 64);
    let mut resources = vello_gpu::Resources::default();

    let first = doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap();
    assert!(first.is_some(), "initial paint must emit scene");
    assert!(
        scene.has_backdrop_filter() || !first.as_ref().unwrap().backdrop_blur_rects.is_empty(),
        "backdrop-filter must be encoded either in Vello scene or decoupled backdrop_blur_rects"
    );
    assert_eq!(doc.last_paint_profile().dirty_paints, 1);

    // Unstyled data-* attribute mutation marks layout_resolved dirty, resolves with zero
    // Stylo damage, and skips CPU paint_scene completely without incrementing paint_attempts.
    doc.set_attribute(hud, "data-state", Some("tooltip-1".to_owned()))
        .unwrap();
    assert!(doc.is_dirty());
    let second = doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap();
    assert!(
        second.is_none(),
        "zero-damage attribute mutation must skip CPU paint_scene and GPU re-queue"
    );
    assert_eq!(doc.last_paint_profile().dirty_paints, 1);
    assert_eq!(doc.last_paint_profile().paint_attempts, 1);

    // Stylo-damaged but visually identical mutation (cursor change) runs paint_scene,
    // computes an identical visual fingerprint, and skips GPU re-queuing even with backdrop-filter.
    doc.set_style(hud, "cursor", "pointer", "").unwrap();
    assert!(doc.is_dirty());
    let second_fp = doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap();
    assert!(
        second_fp.is_none(),
        "identical fingerprint with backdrop-filter must skip redundant GPU UI re-queue"
    );
    assert_eq!(doc.last_paint_profile().dirty_paints, 1);
    assert_eq!(doc.last_paint_profile().paint_attempts, 2);

    // Real visual change must immediately invalidate fingerprint and emit a fresh scene.
    doc.set_style(hud, "background", "rgba(255,0,0,0.5)", "")
        .unwrap();
    let third = doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap();
    assert!(third.is_some(), "visual style change must emit updated scene");
    assert_eq!(doc.last_paint_profile().dirty_paints, 2);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn non_visual_metadata_and_detached_canvas_mutations_skip_dirty_and_paint_scene() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}#hiddenCanvas{display:none}#hud{width:64px;height:32px;background:#222}</style><canvas id='hiddenCanvas' width='64' height='64'></canvas><div id='hud'>OK</div>",
        128,
        64,
        1.0,
        vec![],
    )
    .unwrap();
    let hud = doc.query(doc.root(), "#hud").unwrap()[0];
    let hidden_canvas = doc.query(doc.root(), "#hiddenCanvas").unwrap()[0];
    let mut scene = vello_gpu::Scene::new(128, 64);
    let mut resources = vello_gpu::Resources::default();

    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    assert_eq!(doc.last_paint_profile().paint_attempts, 1);
    assert!(!doc.is_dirty());

    // Non-visual metadata attributes (title, aria-valuenow) must update DOM state
    // without marking dirty or invoking paint_scene().
    doc.set_attribute(hud, "title", Some("Weapon A".to_owned()))
        .unwrap();
    doc.set_attribute(hud, "aria-valuenow", Some("85".to_owned()))
        .unwrap();
    assert!(!doc.is_dirty());
    assert_eq!(doc.attribute(hud, "title").unwrap().as_deref(), Some("Weapon A"));
    assert_eq!(doc.attribute(hud, "aria-valuenow").unwrap().as_deref(), Some("85"));
    assert!(doc.matches(hud, "[title='Weapon A'][aria-valuenow='85']").unwrap());
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_none());
    assert_eq!(doc.last_paint_profile().paint_attempts, 1);

    // Removing non-visual metadata attribute also keeps document clean.
    doc.set_attribute(hud, "title", None).unwrap();
    assert!(!doc.is_dirty());
    assert_eq!(doc.attribute(hud, "title").unwrap(), None);

    // Detached offscreen canvas width/height resizing must not dirty the document.
    let detached = doc.create_element("canvas").unwrap();
    doc.set_attribute(detached, "width", Some("256".to_owned())).unwrap();
    doc.set_attribute(detached, "height", Some("128".to_owned())).unwrap();
    doc.set_attribute(detached, "width", Some("0".to_owned())).unwrap();
    assert!(!doc.is_dirty());

    // Undisplayed (display:none) connected canvas width/height resizing must not dirty.
    doc.set_attribute(hidden_canvas, "width", Some("512".to_owned()))
        .unwrap();
    doc.set_attribute(hidden_canvas, "height", Some("512".to_owned()))
        .unwrap();
    assert!(!doc.is_dirty());
    assert_eq!(doc.attribute(hidden_canvas, "width").unwrap().as_deref(), Some("512"));
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_none());
    assert_eq!(doc.last_paint_profile().paint_attempts, 1);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn stylesheet_referencing_title_attribute_retains_dirty_invalidation() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}[title='hot']{background:red}</style><div id='hud' style='width:64px;height:32px'>OK</div>",
        128,
        64,
        1.0,
        vec![],
    )
    .unwrap();
    let hud = doc.query(doc.root(), "#hud").unwrap()[0];
    let mut scene = vello_gpu::Scene::new(128, 64);
    let mut resources = vello_gpu::Resources::default();

    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    assert!(!doc.is_dirty());

    doc.set_attribute(hud, "title", Some("hot".to_owned())).unwrap();
    assert!(doc.is_dirty(), "[title] selector in stylesheet must mark dirty");
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    assert_eq!(doc.last_paint_profile().dirty_paints, 2);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn paint_vello_gpu_skips_paint_scene_during_keyframe_plateau() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}.hud-locname{width:80px;height:24px;background:rgba(0,0,0,0.4);backdrop-filter:blur(8px);animation:banner 1000ms linear both}.hud-locname::after{content:'';display:block;width:40px;height:4px;background:red;animation:banner 1000ms linear both}@keyframes banner{0%,30%,70%{opacity:1}100%{opacity:0}}</style><div class='hud-locname'></div>",
        160,
        80,
        1.0,
        vec![],
    )
    .unwrap();
    let mut scene = vello_gpu::Scene::new(160, 80);
    let mut resources = vello_gpu::Resources::default();

    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    assert_eq!(doc.last_paint_profile().paint_attempts, 1);
    assert_eq!(doc.last_paint_profile().dirty_paints, 1);

    // During the 30%..70% keyframe plateau, clock ticks must resolve cleanly without
    // invoking paint_scene() or incrementing paint_attempts.
    for t in [350.0, 400.0, 500.0, 650.0] {
        doc.set_time(t).unwrap();
        assert!(
            doc.paint_vello_gpu(&mut scene, &mut resources, true)
                .unwrap()
                .is_none(),
            "plateau tick at {t}ms must not emit GPU scene"
        );
        assert_eq!(
            doc.last_paint_profile().paint_attempts,
            1,
            "plateau tick at {t}ms must skip CPU paint_scene completely"
        );
    }

    // Entering the fade-out segment must emit a fresh GPU scene.
    doc.set_time(850.0).unwrap();
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    assert_eq!(doc.last_paint_profile().paint_attempts, 2);
    assert_eq!(doc.last_paint_profile().dirty_paints, 2);

    // After fill-mode:both finishes, clock ticks must not dirty or re-paint.
    doc.set_time(1000.0).unwrap();
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_some());
    doc.set_time(1100.0).unwrap();
    assert!(!doc.is_dirty(), "finished animation must stop dirtying frames");
    assert!(doc.paint_vello_gpu(&mut scene, &mut resources, true).unwrap().is_none());
    assert_eq!(doc.last_paint_profile().paint_attempts, 3);
}

#[test]
fn resource_transport_caches_loaded_urls_coalesces_inflight_and_skips_caching_errors() {
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    // 1. Two simultaneous @font-face rules referencing the same URL coalesce into one host request.
    let mut doc = resource_document(
        "<div id='h1'></div><div id='h2'></div>\
         <style>@font-face{font-family:SharedA;src:url(shared.ttf)}</style>\
         <style>@font-face{font-family:SharedB;src:url(shared.ttf)}</style>",
    );
    let initial = doc.resource_requests();
    assert_eq!(
        initial.len(),
        1,
        "concurrent in-flight requests for the same URL must coalesce"
    );
    assert_eq!(
        doc.resource_url(initial[0]).unwrap(),
        "https://ui.test/guide/shared.ttf"
    );
    doc.resource_response(initial[0], font).unwrap();
    assert!(doc.resource_errors().is_empty());

    // 2. Mounting a new ShadowRoot referencing the same already-loaded font URL hits cache with zero host requests.
    let h1 = doc.query(doc.root(), "#h1").unwrap()[0];
    let shadow1 = doc.attach_shadow(h1).unwrap();
    let style1 = doc.create_element("style").unwrap();
    doc.set_text_content(
        style1,
        "@font-face{font-family:SharedC;src:url(shared.ttf)} span{font:20px SharedC}",
    )
    .unwrap();
    doc.insert(shadow1, style1, 0).unwrap();
    assert!(
        doc.resource_requests().is_empty(),
        "re-requesting a cached URL must not emit a new host fetch"
    );
    assert!(doc.resource_errors().is_empty());

    // 3. Transport failures must NOT be cached so a subsequent retry still issues a host request.
    let h2 = doc.query(doc.root(), "#h2").unwrap()[0];
    let link_fail = doc.create_element("link").unwrap();
    doc.set_attribute(link_fail, "rel", Some("stylesheet".into()))
        .unwrap();
    doc.set_attribute(link_fail, "href", Some("retry.css".into()))
        .unwrap();
    doc.insert(h2, link_fail, 0).unwrap();
    let failed_reqs = doc.resource_requests();
    assert_eq!(failed_reqs.len(), 1);
    doc.resource_failed(failed_reqs[0], "transient failure".into())
        .unwrap();
    let _ = doc.resource_errors();

    let link_retry = doc.create_element("link").unwrap();
    doc.set_attribute(link_retry, "rel", Some("stylesheet".into()))
        .unwrap();
    doc.set_attribute(link_retry, "href", Some("retry.css".into()))
        .unwrap();
    doc.insert(h2, link_retry, 0).unwrap();
    let retry_reqs = doc.resource_requests();
    assert_eq!(
        retry_reqs.len(),
        1,
        "failed URLs must not be cached and must be retried"
    );
    doc.resource_response(retry_reqs[0], b"#h2 { width: 48px; height: 12px }".to_vec())
        .unwrap();
    assert!(doc.resource_errors().is_empty());
    assert_eq!(doc.rect(h2).unwrap()[2], 48.0);

    // 4. Clearing transient caches on scene switch / memory pressure drops cached bytes and forces re-fetch.
    let freed = doc.clear_transient_caches();
    assert!(
        freed > 0,
        "clear_transient_caches must release cached URL resource bytes"
    );
    assert_eq!(
        doc.clear_transient_caches(),
        0,
        "second clear_transient_caches must report 0 freed bytes"
    );
}

#[test]
fn batch_geometry_matches_individual_queries_and_paint_only_styles_preserve_layout_version() {
    let mut doc = UiDocument::new(
        "<style>body{margin:0}#box{box-sizing:content-box;width:100px;height:40px;padding:6px 8px;border:2px solid #fff;border-radius:10px}#hid{display:none}</style><div id='box'></div><div id='hid'></div>",
        320,
        200,
        2.0,
        vec![],
    )
    .unwrap();
    let box_id = doc.query(doc.root(), "#box").unwrap()[0];
    let hid_id = doc.query(doc.root(), "#hid").unwrap()[0];

    let single_resize = doc.resize_box_metrics(box_id).unwrap();
    let single_layer = doc.element_layer_rect(box_id).unwrap();
    let batch = doc.batch_geometry(&[box_id, hid_id]);
    assert_eq!(batch.len(), 28);
    assert_eq!(&batch[0..7], single_resize.as_slice());
    assert_eq!(&batch[7..14], single_layer.as_slice());
    // Hidden element has zero box metrics and zero layer width/height.
    assert_eq!(batch[14 + 2], 0.0);
    assert_eq!(batch[14 + 9], 0.0);

    // Pure paint and steady-state transform updates mark dirty for repaint without bumping
    // layout_version (once an element already has a transform containing block, updating its
    // transform matrix only triggers overflow/transform updates, not Taffy relayout).
    doc.set_style(box_id, "transform", "translate(12px, 4px)", "").unwrap();
    let _ = doc.paint().unwrap();
    let v0 = doc.layout_version();
    doc.set_style(box_id, "opacity", "0.5", "").unwrap();
    doc.set_style(box_id, "transform", "translate(24px, 8px)", "").unwrap();
    doc.set_style(box_id, "color", "#ff0000", "").unwrap();
    assert!(doc.is_dirty(), "visual/transform style must still mark dirty");
    assert_eq!(
        doc.layout_version(),
        v0,
        "non-layout CSS properties must not bump layout_version"
    );

    // Box-sizing / width change MUST bump layout_version.
    doc.set_style(box_id, "width", "150px", "").unwrap();
    assert!(
        doc.layout_version() > v0,
        "layout-affecting width mutation must bump layout_version"
    );
    assert_eq!(doc.rect(box_id).unwrap()[2], 170.0);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn display_list_recorder_matches_direct_gpu_painter_and_replays_into_vello_scene() {
    let html = "<style>body{margin:0}#card{position:absolute;left:12px;top:14px;width:96px;height:48px;border-radius:10px;background:rgba(10,20,30,0.6);backdrop-filter:blur(8px);box-shadow:0 4px 12px rgba(0,0,0,0.4);color:#fff}</style><div id='card'>HUD</div>";
    let mut doc = UiDocument::new(html, 200, 120, 1.0, vec![]).unwrap();

    let mut scene_direct = vello_gpu::Scene::new(200, 120);
    let mut res_direct = vello_gpu::Resources::default();
    let direct_imgs = doc
        .paint_vello_gpu(&mut scene_direct, &mut res_direct, true)
        .unwrap()
        .expect("initial direct paint must emit images");

    // Reset dirty & fingerprint on the same document so FontData blob IDs match.
    doc.reset_gpu_image_cache();
    doc.mark_dirty();
    let recorded = doc
        .record_vello_display_list(true)
        .unwrap()
        .expect("initial recorded display list must emit");
    assert_eq!(
        recorded.images.fingerprint, direct_imgs.fingerprint,
        "display list fingerprint must match DirectGpuPainter identically"
    );
    assert_eq!(
        recorded.images.backdrop_blur_rects,
        direct_imgs.backdrop_blur_rects
    );

    let mut scene_replayed = vello_gpu::Scene::new(200, 120);
    let mut res_replayed = vello_gpu::Resources::default();
    recorded.replay_into(&mut scene_replayed, &mut res_replayed);

    // Transform inline style updates geometry and emits a new display list without relayout.
    let card_id = doc.query(doc.root(), "#card").unwrap()[0];
    doc.set_style(card_id, "transform", "translate(10px, 6px)", "")
        .unwrap();
    let r = doc.rect(card_id).unwrap();
    assert!((r[0] - 22.0).abs() < 0.5 && (r[1] - 20.0).abs() < 0.5);
    let moved = doc
        .record_vello_display_list(true)
        .unwrap()
        .expect("transform update must emit a new display list");
    assert_ne!(moved.images.fingerprint, recorded.images.fingerprint);
    moved.replay_into(&mut scene_replayed, &mut res_replayed);
}

#[cfg(feature = "gpu-wgpu")]
#[test]
fn subtree_display_cache_replays_static_siblings_when_dynamic_node_updates() {
    let html = "<style>body{margin:0}#static-panel{position:absolute;left:8px;top:8px;width:90px;height:40px;border-radius:8px;background:#223344;color:#fff}#dyn{position:absolute;left:120px;top:8px;width:40px;height:40px;border-radius:20px;background:#ff3344}</style><div id='static-panel'><span>Static HUD</span></div><div id='dyn'></div>";
    let mut doc = UiDocument::new(html, 200, 100, 1.0, vec![]).unwrap();
    let dyn_id = doc.query(doc.root(), "#dyn").unwrap()[0];

    // First frame populates subtree cache.
    let dl1 = doc.record_vello_display_list(true).unwrap().unwrap();
    let hits_after_first = doc.subtree_cache.hits;

    // Moving only `#dyn` via inline transform must replay `#static-panel` from cache.
    doc.set_style(dyn_id, "transform", "translate(14px, 6px)", "")
        .unwrap();
    let dl2 = doc.record_vello_display_list(true).unwrap().unwrap();
    assert!(
        doc.subtree_cache.hits > hits_after_first,
        "static sibling subtree must hit SubtreeDisplayCache on unrelated transform update"
    );
    assert_ne!(dl1.images.fingerprint, dl2.images.fingerprint);
    assert_eq!(dl1.ops.len(), dl2.ops.len());
}

#[test]
fn has_selector_invalidation_tolerates_newly_inserted_unstyled_element() {
    let html = "<style>#host:has(.child) { color: #ff0000; } #host { color: #0000ff; }</style><div id='host'><div id='a'></div></div>";
    let mut doc = UiDocument::new(html, 200, 100, 1.0, vec![]).unwrap();
    let host = doc.query(doc.root(), "#host").unwrap()[0];
    assert_eq!(doc.computed_style(host, "color").unwrap(), "rgb(0, 0, 255)");

    // Create a detached element, mutate inline styles before insertion, then insert into
    // a connected parent with `:has()` dependencies. Must not panic on unstyled ElementData.
    let child = doc.create_element("div").unwrap();
    doc.set_attribute(child, "class", Some("child".into())).unwrap();
    doc.set_style(child, "--custom-token", "16px", "").unwrap();
    doc.insert(host, child, 0).unwrap();

    assert_eq!(doc.computed_style(host, "color").unwrap(), "rgb(255, 0, 0)");
}

#[test]
fn speculative_subtree_relayout_handles_fixed_hit_and_growth_fallback() {
    let html = r#"
        <style>
            body { margin: 0; }
            #wrap { display: flex; flex-direction: column; width: 300px; }
            #fixed { width: 200px; height: 40px; }
            #bar { display: block; width: 20%; height: 10px; }
            #auto { width: 200px; }
            #grow { display: block; width: 100px; height: 20px; }
            #after { height: 30px; }
        </style>
        <div id="wrap">
            <div id="fixed"><i id="bar"></i></div>
            <div id="auto"><div id="grow"></div></div>
            <div id="after"></div>
        </div>
    "#;
    let mut doc = UiDocument::new(html, 400, 300, 1.0, vec![]).unwrap();
    let bar = doc.query(doc.root(), "#bar").unwrap()[0];
    let grow = doc.query(doc.root(), "#grow").unwrap()[0];
    let after = doc.query(doc.root(), "#after").unwrap()[0];

    let bar_r0 = doc.rect(bar).unwrap();
    let after_r0 = doc.rect(after).unwrap();
    assert!((bar_r0[2] - 40.0).abs() < 0.5);
    assert!((after_r0[1] - 60.0).abs() < 0.5);

    // 1. Inside fixed-size container: speculative subtree relayout updates `#bar` without moving `#after`.
    doc.set_style(bar, "width", "75%", "").unwrap();
    let bar_r1 = doc.rect(bar).unwrap();
    let after_r1 = doc.rect(after).unwrap();
    assert!((bar_r1[2] - 150.0).abs() < 0.5);
    assert!((after_r1[1] - 60.0).abs() < 0.5);

    // 2. Inside auto-height container: growth changes outer size and must fall back cleanly, shifting `#after`.
    doc.set_style(grow, "height", "80px", "").unwrap();
    let after_r2 = doc.rect(after).unwrap();
    assert!((after_r2[1] - 120.0).abs() < 0.5);
}

#[test]
fn persistent_selector_caches_invalidate_on_has_class_toggle() {
    let html = r#"
        <style>
            #root:has(.alert) #target { color: rgb(255, 0, 0); }
            #target { color: rgb(0, 0, 255); }
        </style>
        <div id="root">
            <div id="flag" class="idle"></div>
            <div id="target">status</div>
        </div>
    "#;
    let mut doc = UiDocument::new(html, 300, 200, 1.0, vec![]).unwrap();
    let flag = doc.query(doc.root(), "#flag").unwrap()[0];
    let target = doc.query(doc.root(), "#target").unwrap()[0];

    assert_eq!(doc.computed_style(target, "color").unwrap(), "rgb(0, 0, 255)");

    // Unrelated class toggle keeps persistent `:has()` cache warm and preserves styles.
    doc.set_attribute(flag, "class", Some("idle other".into())).unwrap();
    assert_eq!(doc.computed_style(target, "color").unwrap(), "rgb(0, 0, 255)");

    // Adding `:has()`-referenced class must invalidate cached `:has()` results immediately.
    doc.set_attribute(flag, "class", Some("idle alert".into())).unwrap();
    assert_eq!(doc.computed_style(target, "color").unwrap(), "rgb(255, 0, 0)");

    // Removing `:has()`-referenced class must restore the non-matching style.
    doc.set_attribute(flag, "class", Some("idle".into())).unwrap();
    assert_eq!(doc.computed_style(target, "color").unwrap(), "rgb(0, 0, 255)");

    // Adding a brand-new attribute referenced by a selector must invalidate even when
    // the attribute did not exist on the element prior to mutation.
    let mut doc2 = UiDocument::new(
        r#"<style>#el[data-state="hot"] { color: rgb(255, 0, 0); } #el { color: rgb(0, 128, 0); }</style><div id="el" class="base">x</div>"#,
        200,
        100,
        1.0,
        vec![],
    )
    .unwrap();
    let el = doc2.query(doc2.root(), "#el").unwrap()[0];
    assert_eq!(doc2.computed_style(el, "color").unwrap(), "rgb(0, 128, 0)");
    doc2.set_attribute(el, "data-state", Some("hot".into())).unwrap();
    assert_eq!(doc2.computed_style(el, "color").unwrap(), "rgb(255, 0, 0)");
    doc2.set_attribute(el, "data-state", None).unwrap();
    assert_eq!(doc2.computed_style(el, "color").unwrap(), "rgb(0, 128, 0)");

    // Positive `:has()` live-token fast-reject must track dynamic element insertion/removal
    // and never falsely reject `:not(:has(...))`.
    let mut doc3 = UiDocument::new(
        r#"<style>
            #wrap:not(:has(.missing)) #out { background-color: rgb(10, 20, 30); }
            #wrap:has(.alpha, .beta) #out { color: rgb(200, 10, 10); }
            #out { color: rgb(10, 10, 200); }
        </style><div id="wrap"><div id="out">hi</div></div>"#,
        200,
        100,
        1.0,
        vec![],
    )
    .unwrap();
    let wrap = doc3.query(doc3.root(), "#wrap").unwrap()[0];
    let out = doc3.query(doc3.root(), "#out").unwrap()[0];
    assert_eq!(doc3.computed_style(out, "background-color").unwrap(), "rgb(10, 20, 30)");
    assert_eq!(doc3.computed_style(out, "color").unwrap(), "rgb(10, 10, 200)");
    let child = doc3.create_element("div").unwrap();
    doc3.set_attribute(child, "class", Some("beta".into())).unwrap();
    doc3.insert(wrap, child, 0).unwrap();
    assert_eq!(doc3.computed_style(out, "color").unwrap(), "rgb(200, 10, 10)");
    doc3.remove(child).unwrap();
    assert_eq!(doc3.computed_style(out, "color").unwrap(), "rgb(10, 10, 200)");

    // Positive `:has()` live-token fast-reject for tag names, attributes, and `:not(:empty)`.
    let mut doc4 = UiDocument::new(
        r#"<style>
            #w:has(x-tag) #t { color: rgb(255, 0, 0); }
            #w:has([data-flag]) #t { background-color: rgb(0, 255, 0); }
            #w:has(.slot:not(:empty)) #t { border-top-color: rgb(0, 0, 255); }
            #t { color: rgb(1, 2, 3); background-color: rgb(4, 5, 6); border-top: 1px solid rgb(7, 8, 9); }
        </style><div id="w"><div class="slot" id="slot"></div><div id="t">ok</div></div>"#,
        200,
        100,
        1.0,
        vec![],
    )
    .unwrap();
    let w = doc4.query(doc4.root(), "#w").unwrap()[0];
    let slot = doc4.query(doc4.root(), "#slot").unwrap()[0];
    let t = doc4.query(doc4.root(), "#t").unwrap()[0];
    assert_eq!(doc4.computed_style(t, "color").unwrap(), "rgb(1, 2, 3)");
    assert_eq!(doc4.computed_style(t, "background-color").unwrap(), "rgb(4, 5, 6)");
    assert_eq!(doc4.computed_style(t, "border-top-color").unwrap(), "rgb(7, 8, 9)");

    let xtag = doc4.create_element("x-tag").unwrap();
    doc4.insert(w, xtag, 0).unwrap();
    assert_eq!(doc4.computed_style(t, "color").unwrap(), "rgb(255, 0, 0)");
    doc4.set_attribute(xtag, "data-flag", Some("1".into())).unwrap();
    assert_eq!(doc4.computed_style(t, "background-color").unwrap(), "rgb(0, 255, 0)");
    let item = doc4.create_element("span").unwrap();
    doc4.insert(slot, item, 0).unwrap();
    assert_eq!(doc4.computed_style(t, "border-top-color").unwrap(), "rgb(0, 0, 255)");
    doc4.remove(item).unwrap();
    assert_eq!(doc4.computed_style(t, "border-top-color").unwrap(), "rgb(7, 8, 9)");
    doc4.set_attribute(xtag, "data-flag", None).unwrap();
    assert_eq!(doc4.computed_style(t, "background-color").unwrap(), "rgb(4, 5, 6)");
    doc4.remove(xtag).unwrap();
    assert_eq!(doc4.computed_style(t, "color").unwrap(), "rgb(1, 2, 3)");
}

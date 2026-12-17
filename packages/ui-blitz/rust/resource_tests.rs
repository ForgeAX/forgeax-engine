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

#[test]
fn css_at_scope_applies_inside_root_and_excludes_outside() {
    let mut doc = UiDocument::new(
        r#"<style>
            @scope ([data-economy-canvas]) {
                .pill { color: rgb(220, 40, 60); font-size: 18px; }
            }
            .pill { color: rgb(10, 20, 30); }
        </style>
        <div data-economy-canvas><span id="in" class="pill">125,400</span></div>
        <div><span id="out" class="pill">outside</span></div>"#,
        300,
        120,
        1.0,
        vec![],
    )
    .unwrap();
    let inside = doc.query(doc.root(), "#in").unwrap()[0];
    let outside = doc.query(doc.root(), "#out").unwrap()[0];
    assert_eq!(doc.computed_style(inside, "color").unwrap(), "rgb(220, 40, 60)");
    assert_eq!(doc.computed_style(inside, "font-size").unwrap(), "18px");
    assert_eq!(doc.computed_style(outside, "color").unwrap(), "rgb(10, 20, 30)");
}

#[test]
fn button_ua_stylesheet_preserves_author_text_align_and_flex_justify() {
    let mut doc = UiDocument::new(
        r#"<style>
            #b1 { width: 200px; text-align: start; }
            #b2 { display: flex; width: 200px; }
        </style>
        <button id="b1">Talk</button>
        <button id="b2"><span id="ic">X</span><span>Chat</span></button>"#,
        300,
        120,
        1.0,
        vec![],
    )
    .unwrap();
    let b1 = doc.query(doc.root(), "#b1").unwrap()[0];
    let b2 = doc.query(doc.root(), "#b2").unwrap()[0];
    let ic = doc.query(doc.root(), "#ic").unwrap()[0];
    assert_eq!(doc.computed_style(b1, "display").unwrap(), "inline-block");
    assert_eq!(doc.computed_style(b2, "justify-content").unwrap(), "normal");
    let b2_rect = doc.rect(b2).unwrap();
    let ic_rect = doc.rect(ic).unwrap();
    // Flex child inside <button style="display:flex"> must start at the left edge, not centered.
    assert!(
        ic_rect[0] - b2_rect[0] < 20.0,
        "flex child in button should be left-aligned, got dx={}",
        ic_rect[0] - b2_rect[0]
    );
}

#[test]
fn canvas_promotion_demotes_on_opaque_ancestor_or_opacity_and_hides_on_visibility_hidden() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            canvas { display: block; width: 60px; height: 40px; }
            #hud { opacity: 1; }
            #panel { background: #080808; }
            #hidden-wrap { visibility: hidden; }
        </style>
        <div id="hud"><canvas id="c-hud"></canvas></div>
        <div id="panel"><canvas id="c-panel"></canvas></div>
        <div id="hidden-wrap"><canvas id="c-hidden"></canvas></div>"#,
        300,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let hud = doc.query(doc.root(), "#hud").unwrap()[0];
    let c_hud = doc.query(doc.root(), "#c-hud").unwrap()[0];
    let c_panel = doc.query(doc.root(), "#c-panel").unwrap()[0];
    let c_hidden = doc.query(doc.root(), "#c-hidden").unwrap()[0];

    let r_hud = doc.element_layer_rect(c_hud).unwrap();
    assert!(r_hud[2] > 50.0 && r_hud[3] > 30.0, "transparent HUD canvas should promote");

    let r_panel = doc.element_layer_rect(c_panel).unwrap();
    assert_eq!(r_panel[2], 0.0);
    assert_eq!(r_panel[4], -1.0, "canvas inside opaque panel must demote to inline (-1 sentinel)");

    let r_hidden = doc.element_layer_rect(c_hidden).unwrap();
    assert_eq!(r_hidden[2], 0.0);
    assert_eq!(r_hidden[4], 0.0, "visibility:hidden canvas must report hidden (0 sentinel)");

    // Dimming #hud via opacity: 0.45 must immediately demote #c-hud even without explicit resolve().
    doc.set_style(hud, "opacity", "0.45", "").unwrap();
    let r_dim = doc.element_layer_rect(c_hud).unwrap();
    assert_eq!(r_dim[2], 0.0);
    assert_eq!(r_dim[4], -1.0, "dimmed HUD canvas must demote to inline");
}

#[test]
fn canvas_promotion_allows_zero_inset_rounded_clip_path_and_demotes_non_trivial_clip_paths() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            canvas { display: block; width: 150px; height: 150px; }
            #minimap { border-radius: 50%; clip-path: inset(0 round 3px); }
            #tight-inset { border-radius: 4px; clip-path: inset(0 round 18px); }
            #cropped-inset { border-radius: 50%; clip-path: inset(8px round 4px); }
            #asym-inset { border-radius: 4px; clip-path: inset(0 round 24px 0 0 0); }
            #poly { border-radius: 0; clip-path: polygon(0 0, 100% 0, 100% 100%); }
        </style>
        <canvas id="minimap"></canvas>
        <canvas id="tight-inset"></canvas>
        <canvas id="cropped-inset"></canvas>
        <canvas id="asym-inset"></canvas>
        <canvas id="poly"></canvas>"#,
        400,
        900,
        2.0,
        vec![],
    )
    .unwrap();
    let minimap = doc.query(doc.root(), "#minimap").unwrap()[0];
    let tight = doc.query(doc.root(), "#tight-inset").unwrap()[0];
    let cropped = doc.query(doc.root(), "#cropped-inset").unwrap()[0];
    let asym = doc.query(doc.root(), "#asym-inset").unwrap()[0];
    let poly = doc.query(doc.root(), "#poly").unwrap()[0];

    let r_mini = doc.element_layer_rect(minimap).unwrap();
    assert!((r_mini[2] - 300.0).abs() < 0.5 && (r_mini[3] - 300.0).abs() < 0.5);
    assert!(
        (r_mini[4] - 150.0).abs() < 0.5,
        "circular minimap with subsumed inset(0 round 3px) must stay promoted with 50% radius, got {r_mini:?}"
    );

    let r_tight = doc.element_layer_rect(tight).unwrap();
    assert!((r_tight[2] - 300.0).abs() < 0.5);
    assert!(
        (r_tight[4] - 36.0).abs() < 0.5,
        "zero-inset uniform clip-path tighter than border-radius must promote with clip radius, got {r_tight:?}"
    );

    for (name, id) in [
        ("cropped-inset", cropped),
        ("asym-inset", asym),
        ("poly", poly),
    ] {
        let r = doc.element_layer_rect(id).unwrap();
        assert_eq!(r[2], 0.0, "{name} must demote to inline");
        assert_eq!(r[4], -1.0, "{name} must emit inline sentinel (-1.0)");
    }

    // Verify batch_geometry matches element_layer_rect for both promoted and inline entries.
    let batch = doc.batch_geometry(&[minimap, tight, cropped]);
    assert_eq!(batch.len(), 3 * 14);
    assert!((batch[7 + 2] - 300.0).abs() < 0.5 && (batch[7 + 4] - 150.0).abs() < 0.5);
    assert!((batch[14 + 7 + 2] - 300.0).abs() < 0.5 && (batch[14 + 7 + 4] - 36.0).abs() < 0.5);
    assert_eq!(batch[28 + 7 + 2], 0.0);
    assert_eq!(batch[28 + 7 + 4], -1.0);
}

#[test]
fn css_content_url_replaces_img_pixels() {
    // 1x1 red PNG vs 1x1 blue PNG via data: URLs
    const RED_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const BLUE_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
    let html = format!(
        r#"<style>body{{margin:0}} img{{display:block;width:20px;height:20px;content:url("{BLUE_PNG}")}}</style><img src="{RED_PNG}">"#
    );
    let mut doc = resource_document(&html);
    let rgba = doc.paint().unwrap();
    let px = &rgba[(10 * 180 + 10) * 4..(10 * 180 + 10) * 4 + 4];
    assert!(
        px[2] > 200 && px[0] < 30,
        "expected CSS content:url() blue pixel, got rgba={px:?}"
    );
}

#[test]
fn input_renders_placeholder_and_respects_text_align_center() {
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; background: #000; }
            input { display: block; width: 200px; height: 32px; background: #000; color: #fff; border: 0; padding: 0; font-family: "DejaVu Sans"; font-size: 16px; }
            #centered { text-align: center; }
        </style>
        <input id="ph" placeholder="Type clan name">
        <input id="centered" value="1000">"#,
        220,
        80,
        1.0,
        font,
    )
    .unwrap();
    let rgba = doc.paint().unwrap();
    // 1. Placeholder row (y in 0..32) must contain lit pixels (not all black).
    let ph_lit = (0..32)
        .flat_map(|y| (0..200).map(move |x| (x, y)))
        .filter(|&(x, y)| rgba[(y * 220 + x) * 4] > 20)
        .count();
    assert!(ph_lit > 15, "expected visible placeholder glyphs, got ph_lit={ph_lit}");

    // 2. Centered input row (y in 32..64): average x of lit pixels must be near center (~100px), not left edge (<40px).
    let (sum_x, count): (usize, usize) = (32..64)
        .flat_map(|y| (0..200).map(move |x| (x, y)))
        .filter(|&(x, y)| rgba[(y * 220 + x) * 4] > 100)
        .fold((0, 0), |(sx, c), (x, _)| (sx + x, c + 1));
    assert!(count > 10, "expected centered input text glyphs, got count={count}");
    let mean_x = sum_x as f64 / count as f64;
    assert!(
        mean_x > 70.0 && mean_x < 130.0,
        "expected centered text around x=100, got mean_x={mean_x:.1}"
    );
}

#[test]
fn font_face_metric_overrides_control_normal_line_height() {
    let font_bytes = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let html = r#"<style>
            @font-face {
                font-family: "OverrideTall";
                src: url("fonts/tall.ttf") format("truetype");
                ascent-override: 140%;
                descent-override: 40%;
                line-gap-override: 0%;
            }
            @font-face {
                font-family: "OverrideCompact";
                src: url("fonts/compact.ttf") format("truetype");
                ascent-override: 70%;
                descent-override: 20%;
                line-gap-override: 0%;
            }
            body { margin: 0; }
            #tall { font: 400 20px/normal "OverrideTall"; }
            #compact { font: 400 20px/normal "OverrideCompact"; }
        </style>
        <div id="tall">Hello</div>
        <div id="compact">Hello</div>"#;
    let mut doc = resource_document(html);
    for req in doc.resource_requests() {
        doc.resource_response(req, font_bytes.clone()).unwrap();
    }
    let tall = doc.query(doc.root(), "#tall").unwrap()[0];
    let compact = doc.query(doc.root(), "#compact").unwrap()[0];
    let h_tall = doc.rect(tall).unwrap()[3];
    let h_compact = doc.rect(compact).unwrap()[3];
    assert!(
        (h_tall - 36.0).abs() < 2.5,
        "expected OverrideTall line box ~36px (1.8 * 20px), got {h_tall}"
    );
    assert!(
        (h_compact - 18.0).abs() < 2.5,
        "expected OverrideCompact line box ~18px (0.9 * 20px), got {h_compact}"
    );
}

#[test]
fn button_grid_preserves_track_stretch_and_block_button_shrinks_to_fit() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            #gear {
                display: grid;
                place-items: center;
                width: 44px;
                height: 44px;
                padding: 0;
                border: 1px solid #fff;
            }
            #gear svg {
                width: 54%;
                height: 54%;
                display: block;
            }
            #sec {
                display: block;
                width: 400px;
            }
            #load {
                display: flex;
                margin-left: auto;
                min-width: 120px;
            }
        </style>
        <button id="gear"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg></button>
        <div id="sec"><button id="load">Load desk</button></div>"#,
        500,
        200,
        1.0,
        vec![],
    )
    .unwrap();
    let svg = doc.query(doc.root(), "#gear svg").unwrap()[0];
    let svg_rect = doc.rect(svg).unwrap();
    assert!(
        svg_rect[3] > 20.0 && svg_rect[3] < 25.0,
        "expected SVG height ~22.68px (54% of 42px stretched grid row), got {svg_rect:?}"
    );
    assert!(
        svg_rect[2] > 10.0,
        "expected SVG width > 10px, got {svg_rect:?}"
    );

    let load = doc.query(doc.root(), "#load").unwrap()[0];
    let load_rect = doc.rect(load).unwrap();
    assert!(
        load_rect[2] >= 120.0 && load_rect[2] < 260.0,
        "expected block-level <button style='display:flex'> to shrink to fit-content, got {load_rect:?}"
    );
    assert!(
        (load_rect[0] + load_rect[2] - 400.0).abs() < 1.5,
        "expected margin-left:auto to right-align button to x=400, got {load_rect:?}"
    );
}

#[test]
fn inline_svg_external_image_href_fetches_and_paints() {
    // 1x1 solid red PNG
    let red_bytes: Vec<u8> = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99,
        0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    let html = r#"<style>body{margin:0} svg{display:block;width:32px;height:32px}</style>
        <svg viewBox="0 0 16 16"><image href="https://assets.test/red.png" width="16" height="16"/></svg>"#;
    let mut doc = resource_document(html);
    let _ = doc.paint().unwrap();
    let pending = doc.resource_requests();
    assert!(
        pending
            .iter()
            .any(|&id| doc.resource_url(id).as_deref() == Ok("https://assets.test/red.png")),
        "expected inline <svg><image href> to enqueue fetch, got {pending:?}"
    );
    for id in pending {
        if doc.resource_url(id).as_deref() == Ok("https://assets.test/red.png") {
            doc.resource_response(id, red_bytes.clone()).unwrap();
        }
    }
    let rgba = doc.paint().unwrap();
    let px = &rgba[(16 * 180 + 16) * 4..(16 * 180 + 16) * 4 + 4];
    assert!(
        px[0] > 200 && px[1] < 30 && px[2] < 30,
        "expected inline <svg><image href> red pixel, got rgba={px:?}"
    );
}

#[test]
fn css_mix_blend_mode_luminosity_preserves_backdrop_hue() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; background: #1d383a; }
            #bg { position: relative; width: 40px; height: 40px; background: #1d383a; }
            #fg { position: absolute; inset: 0; background: #808080; mix-blend-mode: luminosity; }
        </style>
        <div id="bg"><div id="fg"></div></div>"#,
        40,
        40,
        1.0,
        vec![],
    )
    .unwrap();
    let rgba = doc.paint().unwrap();
    let px = &rgba[(20 * 40 + 20) * 4..(20 * 40 + 20) * 4 + 4];
    assert!(
        px[1] > px[0] + 10 && px[2] > px[0] + 10,
        "expected mix-blend-mode: luminosity over teal #1d383a to preserve teal hue (G,B > R), got rgba={px:?}"
    );
}

#[test]
fn css_zoom_unzooms_cssom_client_and_scroll_metrics() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            #scroller {
                zoom: 0.5;
                width: 400px;
                height: 200px;
                padding: 10px;
                box-sizing: border-box;
                overflow: auto;
            }
            #inner { width: 1000px; height: 500px; }
        </style>
        <div id="scroller"><div id="inner"></div></div>"#,
        400,
        300,
        1.0,
        vec![],
    )
    .unwrap();
    let scroller = doc.query(doc.root(), "#scroller").unwrap()[0];
    let rect = doc.rect(scroller).unwrap();
    // getBoundingClientRect() returns zoomed visual viewport CSS pixels (400 * 0.5 = 200).
    assert!(
        (rect[2] - 200.0).abs() < 1.0 && (rect[3] - 100.0).abs() < 1.0,
        "expected zoomed visual rect 200x100, got {rect:?}"
    );
    // CSSOM View client*/scroll* metrics return unzoomed element CSS pixels (400x200 / 1000x500).
    let m0 = doc.scroll_metrics(scroller).unwrap();
    assert!(
        (m0[4] - 400.0).abs() < 2.0 && (m0[5] - 200.0).abs() < 2.0,
        "expected unzoomed clientWidth/Height ~400x200, got {m0:?}"
    );
    assert!(
        m0[2] >= 1000.0 && m0[3] >= 500.0,
        "expected unzoomed scrollWidth/Height >= 1000x500, got {m0:?}"
    );
    // Programmatic scrollTo operates in the same unzoomed CSS pixel space.
    doc.scroll_to(scroller, 250.0, 120.0).unwrap();
    let m1 = doc.scroll_metrics(scroller).unwrap();
    assert!(
        (m1[0] - 250.0).abs() < 1.5 && (m1[1] - 120.0).abs() < 1.5,
        "expected unzoomed scrollLeft/Top ~250,120, got {m1:?}"
    );
    // ResizeObserver box metrics are also consistently unzoomed.
    let rb = doc.resize_box_metrics(scroller).unwrap();
    assert!(
        (rb[0] - 10.0).abs() < 1.0 && (rb[2] - 380.0).abs() < 2.0 && (rb[4] - 400.0).abs() < 2.0,
        "expected unzoomed resize_box_metrics [pad=10, content=380, border=400], got {rb:?}"
    );
}

#[test]
fn appearance_none_radio_and_checkbox_suppress_native_chrome_and_render_pseudos() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; background: #101218; display: flex; gap: 16px; padding: 12px; }
            #rad {
                appearance: none;
                display: inline-grid;
                place-content: center;
                width: 24px;
                height: 24px;
                margin: 0;
                border-radius: 50%;
                background: transparent;
                border: 2px solid #888;
            }
            #rad:checked::after {
                content: '';
                width: 12px;
                height: 12px;
                border-radius: 50%;
                background: #cf0032;
            }
            #chk {
                appearance: none;
                width: 24px;
                height: 24px;
                margin: 0;
                background: transparent;
                border: 2px solid #888;
            }
        </style>
        <input id="rad" type="radio" checked>
        <input id="chk" type="checkbox">"#,
        120,
        60,
        1.0,
        vec![],
    )
    .unwrap();
    let rgba = doc.paint().unwrap();
    // Radio center is at (12 + 12, 12 + 12) = (24, 24) -> must show crimson ::after dot (#cf0032).
    let rad_px = &rgba[(24 * 120 + 24) * 4..(24 * 120 + 24) * 4 + 4];
    assert!(
        rad_px[0] > 180 && rad_px[1] < 30 && rad_px[2] < 70,
        "expected appearance:none checked radio ::after dot (#cf0032), got rgba={rad_px:?}"
    );
    // Unchecked checkbox center is at (12 + 24 + 16 + 12, 24) = (64, 24) -> must show dark body #101218, NOT opaque grey native face.
    let chk_px = &rgba[(24 * 120 + 64) * 4..(24 * 120 + 64) * 4 + 4];
    assert!(
        chk_px[0] < 40 && chk_px[1] < 40 && chk_px[2] < 45,
        "expected appearance:none unchecked checkbox center to remain transparent (#101218), got rgba={chk_px:?}"
    );
}

#[test]
fn placeholder_shown_matches_on_first_frame_before_editor_construction() {
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            #inp { width: 120px; height: 40px; border: 0; background: #111; }
            #inp:placeholder-shown { background: #dc2828; }
        </style>
        <input id="inp" type="text" placeholder="Search">"#,
        160,
        60,
        1.0,
        vec![],
    )
    .unwrap();
    let rgba = doc.paint().unwrap();
    // Sample near bottom-right inside input where placeholder text doesn't cover the background.
    let px = &rgba[(34 * 160 + 110) * 4..(34 * 160 + 110) * 4 + 4];
    assert!(
        px[0] > 190 && px[1] < 60 && px[2] < 60,
        "expected :placeholder-shown background #dc2828 on Frame 1, got rgba={px:?}"
    );
}

#[test]
fn css_calc_typed_arithmetic_length_mul_length_div_length() {
    // W3C CSS Values 4 typed arithmetic: `calc(<length> * <length> / 1px)`.
    let mut doc = UiDocument::new(
        r#"<style>
            :root { --unit: 0.5px; --btn-h: 84px; }
            #btn {
                height: calc(var(--btn-h) * var(--unit) / 1px);
                width: calc(200px * var(--unit) / 1px);
            }
        </style>
        <div id="btn"></div>"#,
        200,
        100,
        1.0,
        vec![],
    )
    .unwrap();
    let btn = doc.query(doc.root(), "#btn").unwrap()[0];
    let rect = doc.rect(btn).unwrap();
    assert!(
        (rect[2] - 100.0).abs() < 0.5 && (rect[3] - 42.0).abs() < 0.5,
        "expected calc(200px*0.5px/1px)=100 and calc(84px*0.5px/1px)=42, got {rect:?}"
    );
}

#[test]
fn repeating_linear_gradient_monotonic_color_stop_fixup() {
    // W3C CSS Images 3 §3.4.3: out-of-order `transparent 0 20px` after `#000 0 10px`
    // must clamp the second `0` up to `10px`, producing alternating 10px opaque / 10px transparent bands.
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; background: #000; }
            #bar {
                width: 100px;
                height: 20px;
                background: #ff0000;
                mask-image: repeating-linear-gradient(to right, #000 0 10px, transparent 0 20px);
            }
        </style>
        <div id="bar"></div>"#,
        100,
        20,
        1.0,
        vec![],
    )
    .unwrap();
    let rgba = doc.paint().unwrap();
    // x=5 (inside first opaque band [0..10]) must be red; x=15 (inside first gap [10..20]) must be black.
    let band1 = &rgba[(10 * 100 + 5) * 4..(10 * 100 + 5) * 4 + 4];
    let gap1 = &rgba[(10 * 100 + 15) * 4..(10 * 100 + 15) * 4 + 4];
    let band2 = &rgba[(10 * 100 + 25) * 4..(10 * 100 + 25) * 4 + 4];
    assert!(
        band1[0] > 200 && gap1[0] < 30 && band2[0] > 200,
        "expected alternating masked bands (red/black/red), got band1={band1:?} gap1={gap1:?} band2={band2:?}"
    );
}

#[test]
fn transformed_child_scroll_overflow_uses_transformed_box_only() {
    // W3C CSS Overflow 3 §2.2: a marker translated left by -50% must not retain its
    // untransformed ghost box in the scroll container's `scrollWidth`.
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            #scroller { position: relative; width: 100px; height: 60px; overflow: auto; }
            #plane { position: relative; width: 200px; height: 60px; }
            #pin { position: absolute; left: 196px; top: 10px; width: 60px; height: 20px; transform: translateX(-50%); }
        </style>
        <div id="scroller"><div id="plane"><div id="pin"></div></div></div>"#,
        120,
        80,
        1.0,
        vec![],
    )
    .unwrap();
    let scroller = doc.query(doc.root(), "#scroller").unwrap()[0];
    // Pin untransformed right = 196 + 60 = 256; transformed right = 196 - 30 + 60 = 226.
    let scroll_w = doc.scroll_metrics(scroller).unwrap()[2];
    assert!(
        (scroll_w - 226.0).abs() <= 1.5,
        "expected transformed scrollWidth ~226 (not untransformed 256), got {scroll_w}"
    );
}

#[test]
fn lh_unit_resolves_nonzero_for_normal_line_height() {
    // W3C CSS Values 4 §6.1.1: `1lh` with `line-height: normal` must use the font's
    // natural line-height metrics (or 1.2em fallback), never 0px.
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            #box { font-size: 32px; line-height: normal; margin-top: calc(1lh + 16px); height: 10px; }
        </style>
        <div id="box"></div>"#,
        120,
        120,
        1.0,
        font,
    )
    .unwrap();
    let box_id = doc.query(doc.root(), "#box").unwrap()[0];
    let rect = doc.rect(box_id).unwrap();
    // DejaVu Sans at 32px has natural line-height ~37.25px -> 1lh + 16px ~= 53.25px.
    assert!(
        rect[1] > 48.0 && rect[1] < 60.0,
        "expected calc(1lh + 16px) at 32px font-size to place box near y=53px, got y={}",
        rect[1]
    );
}

#[test]
fn font_face_src_local_aliases_available_face_with_overrides() {
    // W3C CSS Fonts 4 §4.3: `@font-face { src: local(...) }` must resolve against
    // available faces in the font collection and apply `@font-face` overrides.
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::new(
        r#"<style>
            @font-face {
                font-family: "Aliased Local Title";
                src: local("NonExistent Font XYZ"), local("DejaVu Sans");
                ascent-override: 150%;
                descent-override: 50%;
                line-gap-override: 0%;
            }
            body { margin: 0; }
            #a { font: 20px/normal "DejaVu Sans"; }
            #b { font: 20px/normal "Aliased Local Title"; }
        </style>
        <div id="a">Title</div>
        <div id="b">Title</div>"#,
        200,
        120,
        1.0,
        font,
    )
    .unwrap();
    let a = doc.query(doc.root(), "#a").unwrap()[0];
    let b = doc.query(doc.root(), "#b").unwrap()[0];
    let ha = doc.rect(a).unwrap()[3];
    let hb = doc.rect(b).unwrap()[3];
    // Natural DejaVu Sans line-height at 20px is ~23.3px; with 150% + 50% overrides it is 40px.
    assert!(
        hb > ha + 10.0 && (hb - 40.0).abs() < 2.0,
        "expected @font-face src:local(\"DejaVu Sans\") with metric overrides to yield ~40px line-height (base={ha}), got {hb}"
    );
}

#[test]
fn range_default_appearance_is_auto_and_number_appearance_none_hides_stepper() {
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::new(
        r#"<style>
            #r { width: 100px; }
            #n { appearance: none; width: 100px; height: 30px; }
        </style>
        <input id="r" type="range" value="50">
        <input id="n" type="number" value="1000">"#,
        160,
        100,
        1.0,
        font,
    )
    .unwrap();
    let r = doc.query(doc.root(), "#r").unwrap()[0];
    let n = doc.query(doc.root(), "#n").unwrap()[0];
    assert_eq!(doc.computed_style(r, "appearance").unwrap(), "auto");
    assert_eq!(doc.computed_style(n, "appearance").unwrap(), "none");
    assert!(
        doc.document
            .get_node(blitz_dom::NodeId::from_u64(n))
            .unwrap()
            .number_stepper_rect()
            .is_none(),
        "appearance: none on <input type=number> must suppress native stepper rect"
    );
}

#[test]
fn block_after_pseudo_establishes_block_formatting_with_text_sibling() {
    // CSS2 §9.2.1.1 / CSS Pseudo-Elements 4: a `display: block` `::after` pseudo-element
    // next to inline text must trigger anonymous-block wrapping for the text and lay out
    // the pseudo-element as a block sibling below the text, not as an inline box on the line.
    let font = include_bytes!(
        "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    )
    .to_vec();
    let mut doc = UiDocument::new(
        r#"<style>
            body { margin: 0; }
            .stage { display: grid; grid-template-columns: minmax(0, 0.88fr) minmax(0, 1.12fr); width: 780px; align-items: center; }
            h2 { position: relative; margin: 8px 0 0; font: 900 38px/1.04 "DejaVu Sans", sans-serif; letter-spacing: 0.03em; }
            h2::after { content: ""; display: block; width: 68px; height: 3px; margin-top: 10px; background: gold; }
        </style>
        <div class="stage"><header><h2 id="t">OK</h2></header><div>Right</div></div>"#,
        844,
        390,
        1.0,
        font,
    )
    .unwrap();
    let h2 = doc.query(doc.root(), "#t").unwrap()[0];
    let r = doc.rect(h2).unwrap();
    // 1 line (38 * 1.04 = 39.52px) + ::after margin-top (10px) + ::after height (3px) = 52.52px.
    assert!(
        (r[3] - 52.52).abs() < 1.5,
        "expected block ::after below inline text to total ~52.52px (not inline 39.52px), got {r:?}"
    );
}

#[test]
fn column_flex_auto_width_resolves_percentage_inline_sizes_and_row_flex_keeps_auto_height() {
    // W3C CSS Sizing 3 §5.2.1 / CSS Flexbox 1 §9.8:
    // Once an auto-width `flex-direction: column` container's used inner inline size is determined,
    // percentage inline-axis sizes (`width: 100%`, `50%`, `max-width: 80%`, nested `%`, auto margins,
    // border-box / content-box, min/max container clamps) on its flex items resolve against that
    // inner width. Conversely, an auto-height `flex-direction: row` container keeps an indefinite
    // block size per CSS 2.1 §10.5 (`height: 100%` stays auto).
    let mut doc = UiDocument::new(
        r#"<style>
            html, body { margin: 0; width: 844px; height: 900px; }
            .b { display: grid; place-items: center; width: 844px; height: 90px; }
            .col { display: flex; flex-direction: column; }
            .row { display: flex; flex-direction: row; }
        </style>
        <div class="b">
            <div class="col" id="c1">
                <div id="c1a" style="display:flex;width:100%;height:20px;box-sizing:border-box;padding:0 10px;border:5px solid red">
                    <div id="c1in" style="width:50%;height:10px"></div>
                </div>
                <div style="width:230px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="col" id="c2">
                <div id="c2a" style="width:50%;margin:0 auto;height:20px"><div style="width:40px;height:10px"></div></div>
                <div style="width:200px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="col" id="c3" style="padding:0 10px">
                <div id="c3a" style="width:100%;max-width:80%;align-self:flex-start;height:20px"><div style="width:40px;height:10px"></div></div>
                <div style="width:200px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="col" id="c4" style="min-width:300px;align-content:flex-start">
                <div id="c4a" style="width:100%;height:20px"><div style="width:40px;height:10px"></div></div>
                <div style="width:100px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="col" id="c5" style="max-width:150px">
                <div id="c5a" style="width:100%;height:20px"><div style="width:40px;height:10px"></div></div>
                <div style="width:230px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="col" id="c6">
                <div id="c6a" style="width:100%;box-sizing:content-box;padding:0 10px;height:20px"><div style="width:40px;height:10px"></div></div>
                <div style="width:230px;height:20px"></div>
            </div>
        </div>
        <div class="b">
            <div class="row" id="r1">
                <div id="r1a" style="height:100%;width:40px"><div style="height:20px"></div></div>
                <div style="width:40px;height:60px"></div>
            </div>
        </div>"#,
        844,
        900,
        1.0,
        vec![],
    )
    .unwrap();

    let mut rect_of = |sel: &str| {
        let id = doc.query(doc.root(), sel).unwrap()[0];
        doc.rect(id).unwrap()
    };
    let approx = |actual: f64, expected: f64, label: &str| {
        assert!(
            (actual - expected).abs() < 0.5,
            "{label}: expected {expected}, got {actual}"
        );
    };

    // c1: border-box width:100% -> 230; inner 200 -> nested 50% -> 100
    approx(rect_of("#c1")[2], 230.0, "c1.w");
    approx(rect_of("#c1a")[2], 230.0, "c1a.w");
    approx(rect_of("#c1in")[2], 100.0, "c1in.w");

    // c2: 50% of 200 -> 100, centered with margin: 0 auto
    let r_c2 = rect_of("#c2");
    let r_c2a = rect_of("#c2a");
    approx(r_c2[2], 200.0, "c2.w");
    approx(r_c2a[2], 100.0, "c2a.w");
    approx(r_c2a[0] - r_c2[0], 50.0, "c2a.center_offset");

    // c3: container padding 10px each side (outer 220, inner 200), max-width: 80% -> 160
    approx(rect_of("#c3")[2], 220.0, "c3.w");
    approx(rect_of("#c3a")[2], 160.0, "c3a.w");

    // c4: min-width: 300px with align-content: flex-start -> child width: 100% resolves to 300
    approx(rect_of("#c4")[2], 300.0, "c4.w");
    approx(rect_of("#c4a")[2], 300.0, "c4a.w");

    // c5: max-width: 150px -> child width: 100% resolves to 150
    approx(rect_of("#c5")[2], 150.0, "c5.w");
    approx(rect_of("#c5a")[2], 150.0, "c5a.w");

    // c6: content-box width:100% + padding 0 10px -> 230 + 20 = 250
    approx(rect_of("#c6")[2], 230.0, "c6.w");
    approx(rect_of("#c6a")[2], 250.0, "c6a.w");

    // r1: auto-height row flex -> height:100% stays auto (20px), not 60px
    approx(rect_of("#r1")[3], 60.0, "r1.h");
    approx(rect_of("#r1a")[3], 20.0, "r1a.h");
}

#[test]
fn inline_svg_radial_wheel_sectors_hit_test_get_rect_and_repaint_on_hover() {
    // A radial SVG control keeps vector hit targets under a pointer-transparent overlay.
    let n = 8usize;
    let r_in: f64 = 58.0;
    let r_out: f64 = 198.4;
    let gap: f64 = 0.013;
    let step = std::f64::consts::TAU / n as f64;
    let mut paths_html = String::new();
    let mut sector_mids = Vec::new();
    for i in 0..n {
        let mid = -std::f64::consts::FRAC_PI_2 + i as f64 * step;
        let a0 = mid - step / 2.0 + gap;
        let a1 = mid + step / 2.0 - gap;
        let p = |r: f64, a: f64| (r * a.cos(), r * a.sin());
        let (x0, y0) = p(r_out, a0);
        let (x1, y1) = p(r_out, a1);
        let (x2, y2) = p(r_in, a1);
        let (x3, y3) = p(r_in, a0);
        let d = format!(
            "M {x0:.2} {y0:.2} A {r_out:.2} {r_out:.2} 0 0 1 {x1:.2} {y1:.2} \
             L {x2:.2} {y2:.2} A {r_in:.2} {r_in:.2} 0 0 0 {x3:.2} {y3:.2} Z"
        );
        paths_html.push_str(&format!(
            r#"<path class="wheel-sector" data-index="{i}" d="{d}"></path>"#
        ));
        let r_mid = (r_in + r_out) * 0.5;
        sector_mids.push((r_mid * mid.cos(), r_mid * mid.sin()));
    }

    let html = format!(
        r#"<style>
            html, body {{ margin: 0; width: 400px; height: 400px; background: #101012; }}
            .wheel {{ position: relative; width: 400px; height: 400px; }}
            .wheel-svg {{ position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }}
            .wheel-sector {{ fill: #1a1c20; stroke: #444; stroke-width: 1.5; cursor: pointer; pointer-events: fill; }}
            .wheel-sector:hover, .wheel-sector.hov {{ fill: #cf0032; }}
            .wheel-labels {{ position: absolute; inset: 0; pointer-events: none; }}
            .wheel-centre {{ position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 100px; height: 100px; border-radius: 50%; }}
        </style>
        <div class="wheel">
            <svg class="wheel-svg" viewBox="-200 -200 400 400">{paths_html}</svg>
            <div class="wheel-labels"><span>Label</span></div>
            <button class="wheel-centre" type="button">Cancel</button>
        </div>"#
    );

    let mut doc = UiDocument::new(&html, 400, 400, 1.0, vec![]).unwrap();
    let svg_id = doc.query(doc.root(), ".wheel-svg").unwrap()[0];
    let centre_id = doc.query(doc.root(), ".wheel-centre").unwrap()[0];
    let sectors = doc.query(doc.root(), ".wheel-sector").unwrap();
    assert_eq!(sectors.len(), n);

    // 1. Every single wedge midpoint hits its exact `<path>` DOM node and has a valid client rect.
    for (i, &(vx, vy)) in sector_mids.iter().enumerate() {
        let sx = (vx + 200.0) as f32;
        let sy = (vy + 200.0) as f32;
        assert_eq!(
            doc.hit(sx, sy).unwrap(),
            sectors[i],
            "sector {i} midpoint ({sx}, {sy}) must hit <path data-index={i}>"
        );
        let r = doc.rect(sectors[i]).unwrap();
        assert!(
            r[2] > 40.0 && r[3] > 40.0 && sx as f64 >= r[0] && sx as f64 <= r[0] + r[2] && sy as f64 >= r[1] && sy as f64 <= r[1] + r[3],
            "sector {i} rect {r:?} must cover midpoint ({sx}, {sy})"
        );
    }

    // 2. Center button hits HTML button; outer corner outside circle hits `<svg>` container.
    assert_eq!(doc.hit(200.0, 200.0).unwrap(), centre_id);
    assert_eq!(doc.hit(4.0, 4.0).unwrap(), svg_id);

    // 3. Stylo parses and returns W3C SVG 2 `pointer-events: fill`.
    assert_eq!(
        doc.computed_style(sectors[0], "pointer-events").unwrap(),
        "fill"
    );

    // 4. Toggling `.hov` on sector 0 reparses `<svg>` (via `CONSTRUCT_DESCENDENT` propagation)
    //    and visibly repaints sector 0 from dark slate (#1a1c20) to crimson (#cf0032).
    let (s0x, s0y) = ((sector_mids[0].0 + 200.0) as usize, (sector_mids[0].1 + 200.0) as usize);
    let before = doc.paint().unwrap();
    let idx = (s0y * 400 + s0x) * 4;
    assert!(
        before[idx] < 60 && before[idx + 1] < 60,
        "expected unhovered sector 0 dark slate pixel, got {:?}",
        &before[idx..idx + 4]
    );

    doc.set_attribute(sectors[0], "class", Some("wheel-sector hov".into()))
        .unwrap();
    let after = doc.paint().unwrap();
    assert!(
        after[idx] > 180 && after[idx + 1] < 30 && after[idx + 2] < 80,
        "expected hovered sector 0 crimson (#cf0032) after repaint, got {:?}",
        &after[idx..idx + 4]
    );
}

#[test]
fn inline_svg_hit_testing_honors_pointer_events_use_clip_transform_and_letterbox() {
    let html = r##"<style>
        html, body { margin: 0; width: 400px; height: 400px; }
        #svg-main { display: block; width: 400px; height: 200px; }
        #svg-pe { display: block; width: 400px; height: 200px; }
        #p-none { pointer-events: none; }
        #p-fill-unfilled { fill: none; stroke: none; pointer-events: fill; }
        #p-stroke-only { fill: #222; stroke: #fff; stroke-width: 10; pointer-events: stroke; }
        #p-hidden-vp { visibility: hidden; fill: #0f0; pointer-events: visiblePainted; }
        #p-hidden-all { visibility: hidden; fill: none; pointer-events: all; }
        #p-bbox { fill: #00f; pointer-events: bounding-box; }
    </style>
    <svg id="svg-main" viewBox="0 0 100 100">
        <defs>
            <rect id="proto" x="0" y="0" width="20" height="20" fill="#ff0" />
            <clipPath id="half-clip"><rect x="0" y="0" width="20" height="20" /></clipPath>
        </defs>
        <!-- Transformed group: local (0..10, 0..10) -> tree (10..30, 10..30) -->
        <g transform="translate(10, 10) scale(2)">
            <rect id="transformed-rect" x="0" y="0" width="10" height="10" fill="#f00" />
        </g>
        <!-- <use> instance at (40..60, 10..30): events must retarget to <use>, not #proto -->
        <use id="use-host" href="#proto" x="40" y="10" />
        <!-- Clipped group: rect spans (0..40, 50..90), clip only permits x in 0..20 (shifted via group) -->
        <g transform="translate(0, 50)" clip-path="url(#half-clip)">
            <rect id="clipped-rect" x="0" y="0" width="40" height="20" fill="#0ff" />
        </g>
    </svg>
    <svg id="svg-pe" viewBox="0 0 400 200">
        <rect id="under-rect" x="10" y="10" width="50" height="50" fill="#333" />
        <rect id="p-none" x="10" y="10" width="50" height="50" fill="#999" />
        <rect id="p-fill-unfilled" x="70" y="10" width="40" height="40" />
        <circle id="p-stroke-only" cx="150" cy="40" r="25" />
        <rect id="p-hidden-vp" x="200" y="10" width="40" height="40" />
        <rect id="p-hidden-all" x="250" y="10" width="40" height="40" />
        <circle id="p-bbox" cx="330" cy="40" r="20" />
    </svg>"##;

    let mut doc = UiDocument::new(html, 400, 400, 1.0, vec![]).unwrap();
    let q = |doc: &mut UiDocument, sel: &str| doc.query(doc.root(), sel).unwrap()[0];
    let svg_main = q(&mut doc, "#svg-main");
    let svg_pe = q(&mut doc, "#svg-pe");
    let transformed_rect = q(&mut doc, "#transformed-rect");
    let use_host = q(&mut doc, "#use-host");
    let clipped_rect = q(&mut doc, "#clipped-rect");
    let under_rect = q(&mut doc, "#under-rect");
    let p_fill_unfilled = q(&mut doc, "#p-fill-unfilled");
    let p_stroke_only = q(&mut doc, "#p-stroke-only");
    let p_hidden_all = q(&mut doc, "#p-hidden-all");
    let p_bbox = q(&mut doc, "#p-bbox");

    // #svg-main is 400x200 with viewBox 0..100 x 0..100 -> object-fit:contain letterboxes
    // to x=[100..300], y=[0..200] (scale=2.0).
    // Letterbox margin (x=50) hits svg-main, not any child.
    assert_eq!(doc.hit(50.0, 40.0).unwrap(), svg_main);
    // Transformed rect covers tree (10..30, 10..30) -> viewport (120..160, 20..60).
    assert_eq!(doc.hit(140.0, 40.0).unwrap(), transformed_rect);
    // <use> covers tree (40..60, 10..30) -> viewport (180..220, 20..60) and retargets to <use>.
    assert_eq!(doc.hit(200.0, 40.0).unwrap(), use_host);
    // Clipped rect covers tree (0..40, 50..70), clip allows only (0..20, 50..70) -> viewport x=[100..140], y=[100..140].
    assert_eq!(doc.hit(120.0, 120.0).unwrap(), clipped_rect);
    assert_eq!(doc.hit(160.0, 120.0).unwrap(), svg_main);

    // #svg-pe is at y=[200..400], 1:1 with viewBox 0..400 x 0..200.
    // pointer-events: none passes through #p-none to #under-rect.
    assert_eq!(doc.hit(35.0, 235.0).unwrap(), under_rect);
    // pointer-events: fill hits even with fill:none.
    assert_eq!(doc.hit(90.0, 230.0).unwrap(), p_fill_unfilled);
    // pointer-events: stroke hits the ring (r=25, width=10 -> dist 20..30), misses hollow center (150, 240).
    assert_eq!(doc.hit(150.0, 240.0).unwrap(), svg_pe);
    assert_eq!(doc.hit(175.0, 240.0).unwrap(), p_stroke_only);
    // pointer-events: visiblePainted skips visibility:hidden; pointer-events: all still hits it.
    assert_eq!(doc.hit(220.0, 230.0).unwrap(), svg_pe);
    assert_eq!(doc.hit(270.0, 230.0).unwrap(), p_hidden_all);
    // pointer-events: bounding-box hits the corner (312, 222) of circle (cx=330, cy=40, r=20)
    // which is outside the circle (dist=25.4 > 20) but inside its [310..350, 20..60] AABB.
    assert_eq!(doc.hit(312.0, 222.0).unwrap(), p_bbox);
}

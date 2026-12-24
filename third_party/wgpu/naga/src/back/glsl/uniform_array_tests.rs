use super::*;

fn array_shader(space: &str) -> String {
    alloc::format!(
        "struct Row {{ values: array<vec4u,8> }}
        @group(0) @binding(0) var<{space}> data: Row;
        @fragment fn main(@builtin(position) pixel: vec4f) -> @location(0) vec4u {{
            let snapshot = data.values;
            let index = u32(pixel.x) % 8u;
            return snapshot[index] + snapshot[1];
        }}"
    )
}

fn translate(src: &str, direct: bool) -> String {
    let module = crate::front::wgsl::parse_str(src).unwrap();
    let info = valid::Validator::new(valid::ValidationFlags::all(), valid::Capabilities::all())
        .validate(&module)
        .unwrap();
    let process = if direct {
        back::pipeline_constants::process_gles_overrides
    } else {
        back::pipeline_constants::process_overrides
    };
    let (module, info) = process(
        &module,
        &info,
        Some((ShaderStage::Fragment, "main")),
        &Default::default(),
    )
    .unwrap();
    let mut options = Options {
        version: Version::Embedded {
            version: 320,
            is_webgl: false,
        },
        ..Options::default()
    };
    options
        .writer_flags
        .set(WriterFlags::DIRECT_UNIFORM_ARRAY_LOADS, direct);
    let pipeline = PipelineOptions {
        shader_stage: ShaderStage::Fragment,
        entry_point: "main".into(),
        multiview: None,
    };
    let mut output = String::new();
    Writer::new(
        &mut output,
        &module,
        &info,
        &options,
        &pipeline,
        proc::BoundsCheckPolicies::default(),
    )
    .unwrap()
    .write()
    .unwrap();
    output
}

#[test]
fn uniform_array_values_stay_in_the_block_when_requested() {
    let ordinary = translate(&array_shader("uniform"), false);
    assert!(ordinary.contains("snapshot[8] ="), "{ordinary}");
    let optimized = translate(&array_shader("uniform"), true);
    assert!(!optimized.contains("snapshot[8] ="), "{optimized}");
    assert_eq!(optimized.matches(".values[").count(), 2, "{optimized}");
}

#[test]
fn storage_array_values_keep_their_snapshot() {
    let storage = translate(&array_shader("storage, read_write"), true);
    assert!(storage.contains("snapshot[8] ="), "{storage}");
}

#[test]
fn nested_calls_read_the_same_block_without_materializing_view_or_array() {
    let src = "
        struct ViewData { origin: vec4f, rows: array<vec4f, 8> }
        @group(0) @binding(0) var<uniform> view: ViewData;
        fn project(v: ViewData, index: u32) -> vec4f {
            let snapshot = v.rows;
            return v.origin + snapshot[index] + snapshot[3];
        }
        fn relay(p: vec4f, v: ViewData) -> vec4f {
            return project(v, u32(p.x) % 8u);
        }
        @fragment fn main(@builtin(position) p: vec4f) -> @location(0) vec4f {
            return relay(p, view);
        }";
    let baseline = translate(src, false);
    assert!(baseline.contains("ViewData v"), "{baseline}");
    let output = translate(src, true);
    assert!(!output.contains("ViewData v"), "{output}");
    assert!(!output.contains("snapshot[8] ="), "{output}");
    assert_eq!(output.matches(".rows[").count(), 2, "{output}");
    assert_eq!(output.matches(".origin").count(), 1, "{output}");
}

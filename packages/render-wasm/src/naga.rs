// packages/render-wasm/src/naga.rs — three-phase wasm-bindgen exports.
//
// Byte-for-byte equivalent of the lib.rs in the legacy naga wasm-pack shim
// crate (feat-20260508-shader-pipeline-mvp + plan-strategy §S-1 + research
// Finding 6; that crate was deleted in feat-20260511-naga-rhi-wgpu-merge M5)
// — moved here so the merged @forgeax/engine-render-wasm crate produces a single wasm
// artefact sharing the naga 30 instance with the wgpu rhi surface (research
// F-2 Cargo dedup).
//
// Shape invariants (unchanged from the legacy archived crate):
// - Single concern per export: parse / validate / emit_reflection each map to one naga
//   library phase (wgsl::parse_str / Validator::validate / in-house reflection derivation).
// - Error pass-through: Rust-side Result<T, JsValue> → JS-side catch reads .lineNum /
//   .linePos / .message directly (the JS-side ShaderError factory consumes these fields,
//   see plan-strategy §S-7).
// - Opaque handles: ParsedModule / ValidatedModule are wasm-bindgen exported structs,
//   so JS can only hold a handle — it cannot inspect naga IR fields directly
//   (charter proposition 4 + opaque handle invariant).
// - Reflection is fully explicit: emit_reflection emits a JSON with every field present
//   (hasDynamicOffset / minBindingSize defaults written out), and the visibility field
//   is an integer bitmask (plan-strategy §S-9 / D-R9).

use std::cell::RefCell;
use std::collections::BTreeSet;

use naga::proc::Layouter;
use naga::valid::{Capabilities, GlobalUse, ModuleInfo, ValidationFlags, Validator};
use naga::{
    AddressSpace, ArraySize, Binding, Expression, Handle, ImageClass, ImageDimension, Module,
    SampleLevel, Scalar, ScalarKind, ShaderStage, StorageAccess, StorageFormat, TypeInner,
    VectorSize,
};
use serde::{Deserialize, Serialize};
use serde_json;
use wasm_bindgen::prelude::*;
#[path = "naga_entry_canonical.rs"]
mod entry_canonical;
#[path = "naga_entry_reads.rs"]
mod entry_reads;

// === Three-phase export handles ====================================================

/// Handle for the `parse` output. JS holds an opaque struct it cannot inspect; the
/// only legal next move is to feed it into `validate` (plan-strategy §S-1 opaque handle).
#[wasm_bindgen]
pub struct ParsedModule {
    module: Module,
    validated_info: Option<ModuleInfo>,
}

struct CheckedProgram {
    source: String,
    module: Module,
    info: ModuleInfo,
}

thread_local! {
    // One-shot ownership transfer from the checked writer to parse/validate.
    // Only the exact consumer text can consume this already validated IR.
    static CHECKED_PROGRAM: RefCell<Option<CheckedProgram>> = RefCell::default();
}

/// Handle for the `validate` output. Carries both Module and ModuleInfo; passed into
/// `emit_reflection`.
#[wasm_bindgen]
pub struct ValidatedModule {
    module: Module,
    info: ModuleInfo,
}

#[derive(Serialize)]
struct ComputeEntrySource {
    #[serde(rename = "entryPoint")]
    entry_point: String,
    source: String,
}

// This is a build-time projection. Naga retains the selected entry's workgroup
// size, overrides and reachable globals/functions, and remaps every IR handle.
// The closure is then canonicalised so identical closures cut from different
// programs write identical text (see naga_entry_canonical.rs).
fn compute_entry_sources(
    source: &str,
    entries: &[String],
) -> Result<Vec<ComputeEntrySource>, String> {
    let parsed = naga::front::wgsl::parse_str(source).map_err(|e| e.emit_to_string(source))?;
    Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&parsed)
        .map_err(|e| e.to_string())?;
    let mut output = Vec::with_capacity(entries.len());
    for entry in entries {
        let mut module = parsed.clone();
        module
            .entry_points
            .retain(|ep| ep.stage == ShaderStage::Compute && ep.name == *entry);
        if module.entry_points.len() != 1 {
            return Err(format!("expected one compute entry named {entry}"));
        }
        // Pipeline constants can name any original override, even one unused
        // by this entry. Compaction can remove that declaration, and the WGSL
        // writer cannot round-trip override-sized workgroups. Keep the exact
        // source for these modules rather than changing their public contract.
        if !parsed.overrides.is_empty() {
            output.push(ComputeEntrySource {
                entry_point: entry.clone(),
                source: source.into(),
            });
            continue;
        }
        naga::compact::compact(&mut module, naga::compact::KeepUnused::No);
        let closure = written_interface(&module)?;
        entry_canonical::canonicalize_closure(&mut module);
        let info = validate_module(&module)?;
        let source = write_checked_wgsl(&module, &info)
            .map_err(|error| format!("shader-compile-failed: {error}"))?;
        // Canonical text must expose exactly the interface of the closure's
        // uncanonicalised text: bindings, layouts, entry reads, workgroup size.
        let written = naga::front::wgsl::parse_str(&source).map_err(|e| e.to_string())?;
        let canonical = compute_interface(&written, &validate_module(&written)?)?;
        if canonical != closure {
            return Err(format!(
                "shader-compile-failed: canonical closure of {entry} changed its interface: {}",
                first_difference(&closure.to_string(), &canonical.to_string())
            ));
        }
        output.push(ComputeEntrySource {
            entry_point: entry.clone(),
            source,
        });
    }
    Ok(output)
}

/// Interface of `module` as a consumer of its written WGSL observes it.
fn written_interface(module: &Module) -> Result<serde_json::Value, String> {
    let info = validate_module(module)?;
    let source =
        naga::back::wgsl::write_string(module, &info, naga::back::wgsl::WriterFlags::empty())
            .map_err(|error| format!("WGSL writeback failed: {error}"))?;
    let reparsed = naga::front::wgsl::parse_str(&source).map_err(|e| e.to_string())?;
    compute_interface(&reparsed, &validate_module(&reparsed)?)
}

fn first_difference(before: &str, after: &str) -> String {
    let at = before
        .bytes()
        .zip(after.bytes())
        .position(|(a, b)| a != b)
        .unwrap_or(before.len().min(after.len()));
    let start = before.floor_char_boundary(at.saturating_sub(60));
    let excerpt = |text: &str| {
        let end = text.floor_char_boundary((at + 60).min(text.len()));
        text[start.min(end)..end].to_string()
    };
    format!("before …{}… after …{}…", excerpt(before), excerpt(after))
}

fn validate_module(module: &Module) -> Result<ModuleInfo, String> {
    Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(module)
        .map_err(|e| e.to_string())
}

/// Produce portable WGSL for each selected compute entry; never driver binaries.
#[wasm_bindgen]
pub fn specialize_compute_entries(source: &str, entries_json: &str) -> Result<String, JsError> {
    let entries: Vec<String> =
        serde_json::from_str(entries_json).map_err(|e| JsError::new(&e.to_string()))?;
    let output = compute_entry_sources(source, &entries).map_err(|e| JsError::new(&e))?;
    serde_json::to_string(&output).map_err(|e| JsError::new(&e.to_string()))
}

// === Phase 1: parse ================================================================

/// WGSL source -> `naga::Module`. On failure throws a `JsError` whose payload carries
/// `message` / `line_num` / `line_pos`.
#[wasm_bindgen]
pub fn parse(source: &str) -> Result<ParsedModule, JsError> {
    let checked = CHECKED_PROGRAM.with(|slot| slot.borrow_mut().take());
    if let Some(checked) = checked.filter(|checked| checked.source == source) {
        return Ok(ParsedModule {
            module: checked.module,
            validated_info: Some(checked.info),
        });
    }
    match naga::front::wgsl::parse_str(source) {
        Ok(module) => Ok(ParsedModule {
            module,
            validated_info: None,
        }),
        Err(err) => {
            let loc = err.location(source);
            let summary = err.emit_to_string(source);
            let payload = ParseErrorPayload {
                message: err.message().to_string(),
                summary,
                line_num: loc.as_ref().map(|l| l.line_number),
                line_pos: loc.as_ref().map(|l| l.line_position),
            };
            Err(JsError::new(
                &serde_json::to_string(&payload).unwrap_or_else(|_| "parse failed".into()),
            ))
        }
    }
}

#[derive(Serialize, Deserialize)]
struct ParseErrorPayload {
    message: String,
    summary: String,
    line_num: Option<u32>,
    line_pos: Option<u32>,
}

// === GLSL stage translation ========================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GlslStageOptions {
    /// `vertex` or `fragment`.
    stage: String,
    /// Preprocessor definitions, as `#define key value`.
    #[serde(default)]
    defines: std::collections::BTreeMap<String, String>,
    /// Parse the WebGL dialect (GLSL ES 1.00 / 3.00) instead of Vulkan GLSL.
    webgl: Option<WebGlDialect>,
    /// Name of the emitted entry point; `main` when omitted.
    entry_point: Option<String>,
}

/// Mirrors `naga::front::glsl::WebGlOptions`; see it for each field's contract.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebGlDialect {
    group: u32,
    uniform_binding: u32,
    next_binding: u32,
    #[serde(default)]
    sampler_bindings: std::collections::BTreeMap<String, u32>,
    #[serde(default)]
    input_locations: std::collections::BTreeMap<String, u32>,
    #[serde(default)]
    flipped_samplers: Vec<String>,
    #[serde(default)]
    reversed_depth_samplers: Vec<String>,
    #[serde(default)]
    host_uniforms: Vec<String>,
    render_height_uniform: Option<String>,
    #[serde(default)]
    sampler_first: bool,
    vertex_function: Option<String>,
    fragment_function: Option<String>,
    uniform_rows: Option<UniformRowsOption>,
}

/// Mirrors `naga::front::glsl::UniformRows`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UniformRowsOption {
    variable: String,
    #[serde(rename = "type")]
    ty: String,
    prefix: String,
    #[serde(default)]
    trailing: Vec<String>,
}

impl From<WebGlDialect> for naga::front::glsl::WebGlOptions {
    fn from(webgl: WebGlDialect) -> Self {
        Self {
            group: webgl.group,
            uniform_binding: webgl.uniform_binding,
            next_binding: webgl.next_binding,
            sampler_bindings: webgl.sampler_bindings.into_iter().collect(),
            input_locations: webgl.input_locations.into_iter().collect(),
            flipped_samplers: webgl.flipped_samplers.into_iter().collect(),
            reversed_depth_samplers: webgl.reversed_depth_samplers.into_iter().collect(),
            host_uniforms: webgl.host_uniforms.into_iter().collect(),
            render_height_uniform: webgl.render_height_uniform,
            sampler_first: webgl.sampler_first,
            vertex_function: webgl.vertex_function,
            fragment_function: webgl.fragment_function,
            uniform_rows: webgl
                .uniform_rows
                .map(|rows| naga::front::glsl::UniformRows {
                    variable: rows.variable,
                    ty: rows.ty,
                    prefix: rows.prefix,
                    trailing: rows.trailing,
                }),
        }
    }
}

#[derive(Serialize)]
struct GlslInterfaceVariable {
    name: String,
    /// The variable's WGSL type, such as `vec2<f32>`.
    #[serde(rename = "type")]
    ty: String,
    location: u32,
    input: bool,
}

#[derive(Serialize)]
struct GlslStageOutput {
    /// Validated WGSL with one entry point.
    wgsl: String,
    /// Located stage inputs and outputs by their GLSL names.
    interface: Vec<GlslInterfaceVariable>,
    /// The module's bindings and uniform layout, as `emit_reflection` reports them.
    reflection: ReflectionOutput,
}

/// One GLSL stage -> validated WGSL and its interface, as JSON.
///
/// Vulkan GLSL must declare explicit locations and bindings. With `webgl` the
/// frontend resolves a WebGL program's loose interface itself: bare uniforms,
/// combined samplers, unlocated varyings and `gl_FragColor`. A parse failure
/// throws the `parse` payload shape for the first diagnostic with every
/// diagnostic in `summary`; a validation failure throws the validator's prose.
#[wasm_bindgen]
pub fn translate_glsl_stage(source: &str, options_json: &str) -> Result<String, JsError> {
    use naga::front::glsl;

    let options: GlslStageOptions =
        serde_json::from_str(options_json).map_err(|e| JsError::new(&e.to_string()))?;
    let stage = match options.stage.as_str() {
        "vertex" => naga::ShaderStage::Vertex,
        "fragment" => naga::ShaderStage::Fragment,
        other => return Err(JsError::new(&format!("unsupported GLSL stage: {other}"))),
    };
    let mut frontend_options = glsl::Options::from(stage);
    frontend_options.defines = options.defines.into_iter().collect();
    let webgl = options.webgl.map(glsl::WebGlOptions::from);
    let mut frontend = glsl::Frontend::default();
    let parsed = match webgl.as_ref() {
        Some(webgl) => frontend.parse_webgl(&frontend_options, webgl, source),
        None => frontend.parse(&frontend_options, source),
    };
    let mut module = parsed.map_err(|errors| {
        let first = errors.errors.first();
        let loc = first.map(|error| error.meta.location(source));
        let payload = ParseErrorPayload {
            message: first
                .map(|error| error.kind.to_string())
                .unwrap_or_default(),
            summary: errors.emit_to_string(source),
            line_num: loc.as_ref().map(|l| l.line_number),
            line_pos: loc.as_ref().map(|l| l.line_position),
        };
        JsError::new(&serde_json::to_string(&payload).unwrap_or_else(|_| "parse failed".into()))
    })?;
    // Compaction renumbers types, so the interface is described before it.
    let interface = frontend
        .interface(&module)
        .map(|(name, ty, location, input)| GlslInterfaceVariable {
            name: name.to_owned(),
            ty: reflection_type_name(&module, ty),
            location,
            input,
        })
        .collect::<Vec<_>>();
    if let (Some(name), Some(entry)) = (options.entry_point, module.entry_points.first_mut()) {
        entry.name = name;
    }
    // The dialect's uniform block supersedes its struct type as it grows.
    naga::compact::compact(&mut module, naga::compact::KeepUnused::No);
    let info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .map_err(|err| JsError::new(&format!("validate failed: {err}")))?;
    let output = GlslStageOutput {
        wgsl: naga::back::wgsl::write_string(
            &module,
            &info,
            naga::back::wgsl::WriterFlags::empty(),
        )
        .map_err(|err| JsError::new(&err.to_string()))?,
        interface,
        reflection: reflection_output(&module, &info, &ReflectionOptions::default())
            .map_err(|err| JsError::new(&err))?,
    };
    serde_json::to_string(&output).map_err(|e| JsError::new(&e.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GlslProgramOptions {
    /// Preprocessor definitions shared by both stages.
    #[serde(default)]
    defines: std::collections::BTreeMap<String, String>,
    webgl: WebGlDialect,
    /// Name of the emitted fragment entry point; `main` when omitted.
    fragment_entry: Option<String>,
    /// Struct types and global variables the host declares itself: the
    /// output uses them and declares none of them.
    #[serde(default)]
    external: Vec<String>,
}

/// One input of a hosted stage function, in argument order.
#[derive(Serialize)]
struct GlslStageArgument {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    /// Absent for a built-in, which `name` identifies.
    location: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GlslProgramOutput {
    /// Validated WGSL holding both stages.
    wgsl: String,
    /// The vertex stage's located inputs and outputs by their GLSL names. With
    /// `vertexFunction`, its inputs are that function's arguments in order.
    vertex_interface: Vec<GlslInterfaceVariable>,
    fragment_interface: Vec<GlslInterfaceVariable>,
    /// Every input of each stage in the order its hosted function takes them.
    vertex_arguments: Vec<GlslStageArgument>,
    fragment_arguments: Vec<GlslStageArgument>,
    /// The GLSL uniforms as the std140 block lays them out, whether the block
    /// is bound as itself or as rows.
    uniforms: Vec<ReflectionMember>,
    reflection: ReflectionOutput,
}

/// A WebGL program's two stages -> one validated WGSL module, as JSON.
///
/// The stages are linked as a WebGL program links them: uniforms are shared by
/// name in one block, and the fragment stage reads the vertex stage's outputs
/// by name. Failures throw as `translate_glsl_stage` does; a parse position
/// refers to the stage that failed.
#[wasm_bindgen]
pub fn translate_glsl_program(
    vertex: &str,
    fragment: &str,
    options_json: &str,
) -> Result<String, JsError> {
    use naga::front::glsl;

    let options: GlslProgramOptions =
        serde_json::from_str(options_json).map_err(|e| JsError::new(&e.to_string()))?;
    let hosted = [
        options.webgl.vertex_function.clone(),
        options.webgl.fragment_function.clone(),
    ];
    let webgl = glsl::WebGlOptions::from(options.webgl);
    let defines = options.defines.into_iter().collect();
    let mut frontend = glsl::Frontend::default();
    let mut module = frontend
        .parse_webgl_program(&defines, &webgl, vertex, fragment)
        .map_err(|errors| {
            let first = errors.errors.first();
            let payload = ParseErrorPayload {
                message: first
                    .map(|error| error.kind.to_string())
                    .unwrap_or_default(),
                summary: errors
                    .errors
                    .iter()
                    .map(|error| error.kind.to_string())
                    .collect::<Vec<_>>()
                    .join("\n"),
                line_num: None,
                line_pos: None,
            };
            JsError::new(&serde_json::to_string(&payload).unwrap_or_else(|_| "parse failed".into()))
        })?;
    // Compaction renumbers types, so the interfaces are described before it.
    let describe = |module: &naga::Module, name: &str, ty, location, input| GlslInterfaceVariable {
        name: name.to_owned(),
        ty: reflection_type_name(module, ty),
        location,
        input,
    };
    let vertex_interface = frontend
        .vertex_interface()
        .iter()
        .map(|&(ref name, ty, location, input)| describe(&module, name, ty, location, input))
        .collect::<Vec<_>>();
    let fragment_interface = frontend
        .interface(&module)
        .map(|(name, ty, location, input)| describe(&module, name, ty, location, input))
        .collect::<Vec<_>>();
    let argument = |module: &naga::Module, name: &str, ty, location| GlslStageArgument {
        name: name.to_owned(),
        ty: reflection_type_name(module, ty),
        location,
    };
    let vertex_arguments = frontend
        .vertex_arguments()
        .iter()
        .map(|&(ref name, ty, location)| argument(&module, name, ty, location))
        .collect::<Vec<_>>();
    let fragment_arguments = frontend
        .arguments(&module)
        .map(|(name, ty, location)| argument(&module, name, ty, location))
        .collect::<Vec<_>>();
    // Bound as rows, the block is no longer a variable any function reads.
    let uniforms = {
        let mut layouter = Layouter::default();
        layouter
            .update(module.to_ctx())
            .map_err(|err| JsError::new(&err.to_string()))?;
        match module
            .global_variables
            .iter()
            .find(|(_, global)| global.name.as_deref() == Some("webgl_uniforms"))
        {
            Some((_, global)) => {
                reflected_struct_members(&module, &layouter, global.ty)
                    .map_err(|err| JsError::new(&err))?
                    .0
            }
            None => Vec::new(),
        }
    };
    if let (Some(name), Some(entry)) = (options.fragment_entry, module.entry_points.last_mut()) {
        entry.name = name;
    }
    let entries = module.entry_points.len();
    // The dialect's uniform block supersedes its struct type as it grows, so
    // unused types are dropped. A hosted vertex function has no caller yet;
    // a temporary entry point keeps it through compaction.
    for name in hosted.iter().flatten() {
        let function = module
            .functions
            .iter()
            .find(|(_, function)| function.name.as_deref() == Some(name.as_str()))
            .map(|(handle, _)| handle);
        let Some(function) = function else { continue };
        let mut body = naga::Block::new();
        body.push(
            naga::Statement::Call {
                function,
                arguments: Vec::new(),
                result: None,
            },
            naga::Span::default(),
        );
        module.entry_points.push(naga::EntryPoint {
            name: String::new(),
            stage: naga::ShaderStage::Vertex,
            early_depth_test: None,
            workgroup_size: [0; 3],
            workgroup_size_overrides: None,
            function: naga::Function {
                body,
                ..Default::default()
            },
            mesh_info: None,
            task_payload: None,
            incoming_ray_payload: None,
        });
    }
    naga::compact::compact(&mut module, naga::compact::KeepUnused::No);
    module.entry_points.truncate(entries);
    let info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .map_err(|err| JsError::new(&format!("validate failed: {err}")))?;
    let output = GlslProgramOutput {
        wgsl: naga::back::wgsl::write_string_with_external(
            &module,
            &info,
            naga::back::wgsl::WriterFlags::empty(),
            &options
                .external
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
        )
        .map_err(|err| JsError::new(&err.to_string()))?,
        vertex_interface,
        fragment_interface,
        vertex_arguments,
        fragment_arguments,
        uniforms,
        reflection: reflection_output(&module, &info, &ReflectionOptions::default())
            .map_err(|err| JsError::new(&err))?,
    };
    serde_json::to_string(&output).map_err(|e| JsError::new(&e.to_string()))
}

// === Phase 2: validate =============================================================

/// `naga::Module` -> `ModuleInfo`. On failure throws a `JsError` whose message is the
/// validator's prose diagnostic (no source position is attached).
#[wasm_bindgen]
pub fn validate(parsed: ParsedModule) -> Result<ValidatedModule, JsError> {
    let info = match parsed.validated_info {
        Some(info) => info,
        None => Validator::new(ValidationFlags::all(), Capabilities::all())
            .validate(&parsed.module)
            .map_err(|err| JsError::new(&format!("validate failed: {err}")))?,
    };
    Ok(ValidatedModule {
        module: parsed.module,
        info,
    })
}

// === Phase 3: emit_reflection ======================================================

/// Validate the selected graphics stages, rather than merely the whole module.
#[wasm_bindgen]
pub fn validate_render_entries(
    validated: &ValidatedModule,
    vertex: &str,
    fragment: Option<String>,
    color_formats: Option<String>,
) -> Result<(), JsError> {
    let module = &validated.module;
    let vertex_entry = module
        .entry_points
        .iter()
        .find(|entry| entry.name == vertex && entry.stage == ShaderStage::Vertex)
        .ok_or_else(|| JsError::new(&format!("vertex entry '{vertex}' does not exist")))?;
    let Some(fragment) = fragment else {
        return Ok(());
    };
    let fragment_entry = module
        .entry_points
        .iter()
        .find(|entry| entry.name == fragment && entry.stage == ShaderStage::Fragment)
        .ok_or_else(|| JsError::new(&format!("fragment entry '{fragment}' does not exist")))?;
    if let Some(formats_json) = color_formats {
        let formats: Vec<String> = serde_json::from_str(&formats_json)
            .map_err(|e| JsError::new(&format!("invalid color formats: {e}")))?;
        let mut colors = Vec::new();
        if let Some(result) = &fragment_entry.function.result {
            collect_stage_locations(module, result.ty, result.binding.as_ref(), &mut colors);
        }
        if colors.len() != formats.len() {
            return Err(JsError::new(
                "material output count differs from selected fragment outputs",
            ));
        }
        for (index, format) in formats.iter().enumerate() {
            let (_, ty, _) = colors
                .iter()
                .find(|(location, _, _)| *location == index as u32)
                .ok_or_else(|| {
                    JsError::new(&format!("missing fragment output @location({index})"))
                })?;
            let scalar = match module.types[*ty].inner {
                TypeInner::Scalar(scalar) | TypeInner::Vector { scalar, .. } => scalar,
                _ => return Err(JsError::new("fragment output must be scalar or vector")),
            };
            let expected = if format.ends_with("uint") {
                naga::ScalarKind::Uint
            } else if format.ends_with("sint") {
                naga::ScalarKind::Sint
            } else {
                naga::ScalarKind::Float
            };
            if scalar.kind != expected {
                return Err(JsError::new(&format!(
                    "fragment output @location({index}) is incompatible with {format}"
                )));
            }
        }
    }
    let mut outputs = Vec::new();
    if let Some(result) = &vertex_entry.function.result {
        collect_stage_locations(module, result.ty, result.binding.as_ref(), &mut outputs);
    }
    let mut inputs = Vec::new();
    for argument in &fragment_entry.function.arguments {
        collect_stage_locations(module, argument.ty, argument.binding.as_ref(), &mut inputs);
    }
    for (location, ty, binding) in inputs {
        let compatible = outputs
            .iter()
            .any(|(output_location, output_ty, output_binding)| {
                *output_location == location
                    && module.types[*output_ty].inner == module.types[ty].inner
                    && *output_binding == binding
            });
        if !compatible {
            return Err(JsError::new(&format!(
                "fragment entry '{fragment}' input @location({location}) has no compatible output from vertex entry '{vertex}'"
            )));
        }
    }
    Ok(())
}

fn collect_stage_locations<'a>(
    module: &'a Module,
    ty: Handle<naga::Type>,
    binding: Option<&'a Binding>,
    locations: &mut Vec<(u32, Handle<naga::Type>, &'a Binding)>,
) {
    if let Some(binding @ Binding::Location { location, .. }) = binding {
        locations.push((*location, ty, binding));
    } else if let TypeInner::Struct { members, .. } = &module.types[ty].inner {
        for member in members {
            collect_stage_locations(module, member.ty, member.binding.as_ref(), locations);
        }
    }
}

/// `ValidatedModule` + options JSON -> `BindGroupLayoutDescriptor[]` JSON string.
///
/// `options_json` shape: `{ "dynamicOffsets": [{ "group": u32, "binding": u32 }, ...] }`.
/// The naga IR does not express the dynamic-offset dimension (see research Finding 2
/// footnote), so it is injected via JS-side options.
#[wasm_bindgen]
pub fn emit_reflection(validated: &ValidatedModule, options_json: &str) -> Result<String, JsError> {
    let options: ReflectionOptions =
        serde_json::from_str(options_json).unwrap_or(ReflectionOptions {
            dynamic_offsets: Vec::new(),
            value_member_reads: None,
        });
    if options
        .value_member_reads
        .as_deref()
        .is_some_and(|value| value != "shader-value-member-reads/1")
    {
        return Err(JsError::new("unsupported value member reads capability"));
    }
    let output = reflection_output(&validated.module, &validated.info, &options)
        .map_err(|error| JsError::new(&error))?;
    serde_json::to_string(&output)
        .map_err(|e| JsError::new(&format!("reflection serialize failed: {e}")))
}

fn reflection_output(
    module: &Module,
    info: &ModuleInfo,
    options: &ReflectionOptions,
) -> Result<ReflectionOutput, String> {
    let mut layouter = Layouter::default();
    layouter
        .update(module.to_ctx())
        .map_err(|error| format!("reflection layout failed: {error}"))?;
    Ok(ReflectionOutput {
        schema_version: "shader-reflection/3",
        bound_globals: derive_bound_globals(module, info, &layouter)?,
        uv_set_count: derive_uv_set_count(module),
        entry_points: entry_reads::derive(
            module,
            info,
            &layouter,
            options.value_member_reads.is_some(),
        )?,
        bindings: derive_bgls(module, info, options),
    })
}

/// The interface a pipeline sees: every reflected binding, struct layout and
/// entry read, plus the entry's stage and workgroup size.
fn compute_interface(module: &Module, info: &ModuleInfo) -> Result<serde_json::Value, String> {
    let reflection = reflection_output(module, info, &ReflectionOptions::default())?;
    let entries: Vec<_> = module
        .entry_points
        .iter()
        .map(|entry| (entry.name.as_str(), entry.workgroup_size))
        .collect();
    serde_json::to_value((reflection, entries))
        .map_err(|error| format!("reflection serialize failed: {error}"))
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReflectionOptions {
    #[serde(default)]
    dynamic_offsets: Vec<DynamicOffsetSpec>,
    value_member_reads: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct DynamicOffsetSpec {
    group: u32,
    binding: u32,
}

// === BGL JSON shape (matches @forgeax/engine-types BindGroupLayoutDescriptor) ===============

#[derive(Serialize)]
struct Bgl {
    label: String,
    entries: Vec<BglEntry>,
}

#[derive(Serialize)]
struct BglEntry {
    binding: u32,
    visibility: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    buffer: Option<BufferBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sampler: Option<SamplerBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    texture: Option<TextureBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "storageTexture")]
    storage_texture: Option<StorageTextureBinding>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BufferBinding {
    #[serde(rename = "type")]
    ty: &'static str,
    has_dynamic_offset: bool,
    min_binding_size: u32,
}

#[derive(Serialize)]
struct SamplerBinding {
    #[serde(rename = "type")]
    ty: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TextureBinding {
    sample_type: &'static str,
    view_dimension: &'static str,
    multisampled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageTextureBinding {
    access: &'static str,
    format: &'static str,
    view_dimension: &'static str,
}

// === Generic shader-reflection/3 output ===========================================

#[derive(Serialize)]
struct BoundGlobal {
    group: u32,
    binding: u32,
    #[serde(rename = "addressSpace")]
    address_space: &'static str,
    #[serde(rename = "resourceKind")]
    resource_kind: &'static str,
    #[serde(rename = "resourceAccess", skip_serializing_if = "Option::is_none")]
    resource_access: Option<&'static str>,
    #[serde(rename = "textureClass", skip_serializing_if = "Option::is_none")]
    texture_class: Option<&'static str>,
    #[serde(rename = "sampleType", skip_serializing_if = "Option::is_none")]
    sample_type: Option<&'static str>,
    #[serde(rename = "viewDimension", skip_serializing_if = "Option::is_none")]
    view_dimension: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    multisampled: Option<bool>,
    #[serde(rename = "storageFormat", skip_serializing_if = "Option::is_none")]
    storage_format: Option<&'static str>,
    #[serde(rename = "samplerType", skip_serializing_if = "Option::is_none")]
    sampler_type: Option<&'static str>,
    visibility: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    members: Option<Vec<ReflectionMember>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    span: Option<u32>,
    /// Byte step used when indexing a runtime-sized storage array.
    #[serde(rename = "elementStride", skip_serializing_if = "Option::is_none")]
    element_stride: Option<u32>,
    /// WGSL element/base type for an array or direct struct buffer binding.
    #[serde(rename = "elementType", skip_serializing_if = "Option::is_none")]
    element_type: Option<String>,
    /// Number of elements when the bound resource is a fixed-size array.
    #[serde(rename = "arrayLength", skip_serializing_if = "Option::is_none")]
    array_length: Option<u32>,
    #[serde(rename = "typeDescriptor", skip_serializing_if = "Option::is_none")]
    type_descriptor: Option<ReflectionTypeDescriptor>,
}

#[derive(Serialize)]
struct ReflectionMember {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    offset: u32,
    size: u32,
    alignment: u32,
    #[serde(rename = "typeDescriptor")]
    type_descriptor: ReflectionTypeDescriptor,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ReflectionArraySize {
    Constant {
        count: u32,
    },
    Pending {
        #[serde(rename = "overrideId")]
        override_id: usize,
    },
    Dynamic,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ReflectionTypeDescriptor {
    Scalar {
        #[serde(rename = "scalarKind")]
        scalar_kind: &'static str,
        width: u8,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
    },
    Atomic {
        #[serde(rename = "scalarKind")]
        scalar_kind: &'static str,
        width: u8,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
    },
    Vector {
        #[serde(rename = "scalarKind")]
        scalar_kind: &'static str,
        width: u8,
        components: u8,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
    },
    Matrix {
        #[serde(rename = "scalarKind")]
        scalar_kind: &'static str,
        width: u8,
        columns: u8,
        rows: u8,
        #[serde(rename = "columnStride")]
        column_stride: u32,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
    },
    Array {
        size: ReflectionArraySize,
        stride: u32,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
        element: Box<ReflectionTypeDescriptor>,
    },
    Struct {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        span: u32,
        #[serde(rename = "byteSize")]
        byte_size: u32,
        alignment: u32,
        members: Vec<ReflectionMember>,
    },
}

#[derive(Serialize)]
struct ReflectionOutput {
    #[serde(rename = "schemaVersion")]
    schema_version: &'static str,
    #[serde(rename = "boundGlobals")]
    bound_globals: Vec<BoundGlobal>,
    #[serde(rename = "uvSetCount")]
    uv_set_count: u32,
    #[serde(rename = "entryPoints")]
    entry_points: Vec<entry_reads::EntryReads>,
    // Keep the generic BGL projection in this wire during the one-cut reader
    // migration. It has no Material classification and is removed once all
    // consumers read boundGlobals directly.
    bindings: Vec<Bgl>,
}

fn derive_bound_globals(
    module: &Module,
    info: &ModuleInfo,
    layouter: &Layouter,
) -> Result<Vec<BoundGlobal>, String> {
    let mut globals = Vec::new();
    for (handle, variable) in module.global_variables.iter() {
        let Some(binding) = variable.binding else {
            continue;
        };
        let visibility = compute_visibility(module, info, handle);
        let element_type = match &module.types[variable.ty].inner {
            TypeInner::Array { base, .. } => Some(reflection_type_name(module, *base)),
            TypeInner::Struct { .. } => Some("struct".to_string()),
            _ => None,
        };
        let resource_facts = reflection_resource_facts(module, handle, variable);
        let (members, span, element_stride, array_length) = match &variable.space {
            AddressSpace::Uniform => {
                let ty = &module.types[variable.ty];
                match &ty.inner {
                    TypeInner::Struct { members, .. } => (
                        Some(reflection_members(module, layouter, members)?),
                        Some(layouter[variable.ty].size),
                        None,
                        None,
                    ),
                    TypeInner::Array { base, stride, size } => {
                        let (members, span) = reflected_struct_members(module, layouter, *base)?;
                        (
                            Some(members),
                            Some(span),
                            Some(*stride),
                            match size {
                                ArraySize::Constant(length) => Some(length.get()),
                                ArraySize::Pending(_) | ArraySize::Dynamic => None,
                            },
                        )
                    }
                    _ => (Some(Vec::new()), Some(0), None, None),
                }
            }
            AddressSpace::Storage { .. } => {
                let ty = &module.types[variable.ty];
                match &ty.inner {
                    TypeInner::Array { base, stride, size } => {
                        let (members, span) = reflected_struct_members(module, layouter, *base)?;
                        (
                            Some(members),
                            Some(span),
                            Some(*stride),
                            match size {
                                ArraySize::Constant(length) => Some(length.get()),
                                ArraySize::Pending(_) | ArraySize::Dynamic => None,
                            },
                        )
                    }
                    TypeInner::Struct { members, .. } => (
                        Some(reflection_members(module, layouter, members)?),
                        Some(layouter[variable.ty].size),
                        Some(layouter[variable.ty].size),
                        None,
                    ),
                    _ => (
                        Some(Vec::new()),
                        Some(0),
                        Some(layouter[variable.ty].size),
                        None,
                    ),
                }
            }
            _ => (None, None, None, None),
        };
        let type_descriptor = match variable.space {
            AddressSpace::Uniform | AddressSpace::Storage { .. } => {
                Some(reflection_type_descriptor(module, layouter, variable.ty)?)
            }
            _ => None,
        };
        globals.push(BoundGlobal {
            group: binding.group,
            binding: binding.binding,
            address_space: reflection_address_space(&variable.space),
            resource_kind: reflection_resource_kind(module, variable),
            resource_access: resource_facts.access,
            texture_class: resource_facts.texture_class,
            sample_type: resource_facts.sample_type,
            view_dimension: resource_facts.view_dimension,
            multisampled: resource_facts.multisampled,
            storage_format: resource_facts.storage_format,
            sampler_type: resource_facts.sampler_type,
            visibility,
            name: variable.name.clone(),
            members,
            span,
            element_stride,
            element_type,
            array_length,
            type_descriptor,
        });
    }
    globals.sort_by_key(|global| (global.group, global.binding));
    Ok(globals)
}

fn reflected_struct_members(
    module: &Module,
    layouter: &Layouter,
    handle: Handle<naga::Type>,
) -> Result<(Vec<ReflectionMember>, u32), String> {
    match &module.types[handle].inner {
        TypeInner::Struct { members, .. } => Ok((
            reflection_members(module, layouter, members)?,
            layouter[handle].size,
        )),
        _ => Ok((Vec::new(), 0)),
    }
}

fn reflection_members(
    module: &Module,
    layouter: &Layouter,
    members: &[naga::StructMember],
) -> Result<Vec<ReflectionMember>, String> {
    members
        .iter()
        .enumerate()
        .map(|(index, member)| {
            Ok(ReflectionMember {
                name: member
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("member_{index}")),
                ty: reflection_type_name(module, member.ty),
                offset: member.offset,
                size: layouter[member.ty].size,
                alignment: layouter[member.ty].alignment.round_up(1),
                type_descriptor: reflection_type_descriptor(module, layouter, member.ty)?,
            })
        })
        .collect()
}

fn reflection_address_space(space: &AddressSpace) -> &'static str {
    match space {
        AddressSpace::Uniform => "uniform",
        AddressSpace::Storage { .. } => "storage",
        AddressSpace::Handle => "handle",
        _ => "other",
    }
}

fn reflection_resource_kind(module: &Module, variable: &naga::GlobalVariable) -> &'static str {
    match (&variable.space, &module.types[variable.ty].inner) {
        (AddressSpace::Uniform, _) => "buffer",
        (AddressSpace::Storage { .. }, _) => "storage-buffer",
        (AddressSpace::Handle, TypeInner::Sampler { .. }) => "sampler",
        (AddressSpace::Handle, TypeInner::Image { .. }) => "texture",
        _ => "unknown",
    }
}

struct ReflectedResourceFacts {
    access: Option<&'static str>,
    texture_class: Option<&'static str>,
    sample_type: Option<&'static str>,
    view_dimension: Option<&'static str>,
    multisampled: Option<bool>,
    storage_format: Option<&'static str>,
    sampler_type: Option<&'static str>,
}

fn reflection_storage_access(access: StorageAccess) -> &'static str {
    match (
        access.contains(StorageAccess::LOAD),
        access.contains(StorageAccess::STORE),
    ) {
        (true, true) => "read-write",
        (true, false) => "read-only",
        (false, true) => "write-only",
        (false, false) => "read-only",
    }
}

fn reflection_sampler_type(
    module: &Module,
    handle: Handle<naga::GlobalVariable>,
    comparison: bool,
) -> &'static str {
    if comparison {
        "comparison"
    } else if module_uses_filtered_sample_with_global(module, handle) {
        "filtering"
    } else {
        "non-filtering"
    }
}

fn reflection_sample_type(
    module: &Module,
    handle: Handle<naga::GlobalVariable>,
    kind: ScalarKind,
) -> &'static str {
    match kind {
        ScalarKind::Sint => "sint",
        ScalarKind::Uint => "uint",
        ScalarKind::Float if module_uses_filtered_sample_with_image(module, handle) => "float",
        ScalarKind::Float => "unfilterable-float",
        _ => "unfilterable-float",
    }
}

fn reflection_resource_facts(
    module: &Module,
    handle: Handle<naga::GlobalVariable>,
    variable: &naga::GlobalVariable,
) -> ReflectedResourceFacts {
    match (&variable.space, &module.types[variable.ty].inner) {
        (AddressSpace::Uniform, _) => ReflectedResourceFacts {
            access: Some("read-only"),
            texture_class: None,
            sample_type: None,
            view_dimension: None,
            multisampled: None,
            storage_format: None,
            sampler_type: None,
        },
        (AddressSpace::Storage { access }, _) => ReflectedResourceFacts {
            access: Some(reflection_storage_access(*access)),
            texture_class: None,
            sample_type: None,
            view_dimension: None,
            multisampled: None,
            storage_format: None,
            sampler_type: None,
        },
        (AddressSpace::Handle, TypeInner::Sampler { comparison }) => ReflectedResourceFacts {
            access: Some("read-only"),
            texture_class: None,
            sample_type: None,
            view_dimension: None,
            multisampled: None,
            storage_format: None,
            sampler_type: Some(reflection_sampler_type(module, handle, *comparison)),
        },
        (
            AddressSpace::Handle,
            TypeInner::Image {
                dim,
                arrayed,
                class,
            },
        ) => {
            let view_dimension = Some(image_dim_str(*dim, *arrayed));
            match class {
                ImageClass::Storage { format, access } => ReflectedResourceFacts {
                    access: Some(reflection_storage_access(*access)),
                    texture_class: Some("storage"),
                    sample_type: None,
                    view_dimension,
                    multisampled: None,
                    storage_format: Some(storage_format_str(*format)),
                    sampler_type: None,
                },
                ImageClass::Sampled { kind, multi } => ReflectedResourceFacts {
                    access: Some("read-only"),
                    texture_class: Some("sampled"),
                    sample_type: Some(reflection_sample_type(module, handle, *kind)),
                    view_dimension,
                    multisampled: Some(*multi),
                    storage_format: None,
                    sampler_type: None,
                },
                ImageClass::Depth { multi } => ReflectedResourceFacts {
                    access: Some("read-only"),
                    texture_class: Some("sampled"),
                    sample_type: Some("depth"),
                    view_dimension,
                    multisampled: Some(*multi),
                    storage_format: None,
                    sampler_type: None,
                },
                ImageClass::External => ReflectedResourceFacts {
                    access: Some("read-only"),
                    texture_class: Some("external"),
                    sample_type: None,
                    view_dimension,
                    multisampled: None,
                    storage_format: None,
                    sampler_type: None,
                },
            }
        }
        _ => ReflectedResourceFacts {
            access: None,
            texture_class: None,
            sample_type: None,
            view_dimension: None,
            multisampled: None,
            storage_format: None,
            sampler_type: None,
        },
    }
}

fn reflection_type_name(module: &Module, handle: Handle<naga::Type>) -> String {
    match &module.types[handle].inner {
        TypeInner::Scalar(scalar) => scalar_name(*scalar),
        TypeInner::Vector { size, scalar } => {
            format!("vec{}<{}>", u8::from(*size), scalar_name(*scalar))
        }
        TypeInner::Matrix {
            columns,
            rows,
            scalar,
        } => format!(
            "mat{}x{}<{}>",
            u8::from(*columns),
            u8::from(*rows),
            scalar_name(*scalar)
        ),
        TypeInner::Array { .. } => "array".to_string(),
        TypeInner::Atomic(scalar) => format!("atomic<{}>", scalar_name(*scalar)),
        TypeInner::Struct { .. } => module.types[handle]
            .name
            .clone()
            .unwrap_or_else(|| "struct".to_string()),
        _ => "opaque".to_string(),
    }
}

fn scalar_name(scalar: Scalar) -> String {
    match scalar.kind {
        ScalarKind::Float => format!("f{}", scalar.width * 8),
        ScalarKind::Sint => format!("i{}", scalar.width * 8),
        ScalarKind::Uint => format!("u{}", scalar.width * 8),
        ScalarKind::Bool => "bool".to_string(),
        ScalarKind::AbstractInt => "abstract-int".to_string(),
        ScalarKind::AbstractFloat => "abstract-float".to_string(),
    }
}

fn scalar_kind_name(scalar: Scalar) -> &'static str {
    match scalar.kind {
        ScalarKind::Float => "float",
        ScalarKind::Sint => "sint",
        ScalarKind::Uint => "uint",
        ScalarKind::Bool => "bool",
        ScalarKind::AbstractInt => "abstract-int",
        ScalarKind::AbstractFloat => "abstract-float",
    }
}

fn reflection_type_descriptor(
    module: &Module,
    layouter: &Layouter,
    handle: Handle<naga::Type>,
) -> Result<ReflectionTypeDescriptor, String> {
    let ty = &module.types[handle];
    let layout = layouter[handle];
    let alignment = layout.alignment.round_up(1);
    let byte_size = layout.size;
    Ok(match &ty.inner {
        TypeInner::Scalar(scalar) => ReflectionTypeDescriptor::Scalar {
            scalar_kind: scalar_kind_name(*scalar),
            width: scalar.width,
            byte_size,
            alignment,
        },
        TypeInner::Atomic(scalar) => ReflectionTypeDescriptor::Atomic {
            scalar_kind: scalar_kind_name(*scalar),
            width: scalar.width,
            byte_size,
            alignment,
        },
        TypeInner::Vector { size, scalar } => ReflectionTypeDescriptor::Vector {
            scalar_kind: scalar_kind_name(*scalar),
            width: scalar.width,
            components: u8::from(*size),
            byte_size,
            alignment,
        },
        TypeInner::Matrix {
            columns,
            rows,
            scalar,
        } => {
            let column_count = u8::from(*columns) as u32;
            if column_count == 0 || byte_size % column_count != 0 {
                return Err(format!(
                    "Naga matrix layout has invalid column size for type {}",
                    reflection_type_name(module, handle)
                ));
            }
            ReflectionTypeDescriptor::Matrix {
                scalar_kind: scalar_kind_name(*scalar),
                width: scalar.width,
                columns: u8::from(*columns),
                rows: u8::from(*rows),
                column_stride: byte_size / column_count,
                byte_size,
                alignment,
            }
        }
        TypeInner::Array { base, size, stride } => {
            let size = match size {
                ArraySize::Constant(count) => ReflectionArraySize::Constant { count: count.get() },
                ArraySize::Pending(override_handle) => ReflectionArraySize::Pending {
                    override_id: override_handle.index(),
                },
                ArraySize::Dynamic => ReflectionArraySize::Dynamic,
            };
            ReflectionTypeDescriptor::Array {
                size,
                stride: *stride,
                byte_size,
                alignment,
                element: Box::new(reflection_type_descriptor(module, layouter, *base)?),
            }
        }
        TypeInner::Struct { members, span } => ReflectionTypeDescriptor::Struct {
            name: ty.name.clone(),
            span: *span,
            byte_size,
            alignment,
            members: reflection_members(module, layouter, members)?,
        },
        other => {
            return Err(format!(
                "Naga reflection cannot describe bound data type {other:?}"
            ));
        }
    })
}

/// Serialize WGSL only when Naga's writer preserves every bound buffer ABI.
///
/// The recursive reflection descriptor is the layout authority. This boundary
/// compares its normalized projections before and after a parse/validate
/// round-trip, ignoring compiler-generated names and Naga handle identities.
pub(crate) fn write_checked_wgsl(module: &Module, info: &ModuleInfo) -> Result<String, String> {
    write_checked_wgsl_with_transform(module, info, None)
}

pub(crate) fn write_checked_wgsl_with_transform(
    module: &Module,
    info: &ModuleInfo,
    transform: Option<&js_sys::Function>,
) -> Result<String, String> {
    CHECKED_PROGRAM.with(|slot| *slot.borrow_mut() = None);
    let before = buffer_layout_projection(module)?;
    let source =
        naga::back::wgsl::write_string(module, info, naga::back::wgsl::WriterFlags::empty())
            .map_err(|error| format!("WGSL writeback failed: {error}"))?;
    // Normalize the actual consumer text before its independent parse,
    // validation and ABI comparison. Arbitrary callbacks cannot bypass them.
    let source = match transform {
        Some(transform) => transform
            .call1(&JsValue::UNDEFINED, &JsValue::from_str(&source))
            .map_err(|error| format!("WGSL output transform failed: {error:?}"))?
            .as_string()
            .ok_or("WGSL output transform must return a source string")?,
        None => source,
    };
    let reparsed = naga::front::wgsl::parse_str(&source)
        .map_err(|error| format!("WGSL writer output failed to parse: {error}"))?;
    let reparsed_info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&reparsed)
        .map_err(|error| format!("WGSL writer output failed validation: {error}"))?;
    let after = buffer_layout_projection(&reparsed)?;
    let identities: BTreeSet<_> = before.keys().chain(after.keys()).copied().collect();
    for (group, binding) in identities {
        let original = before.get(&(group, binding));
        let written = after.get(&(group, binding));
        if original != written {
            let before_json = original
                .map(|value| serde_json::to_string(value).unwrap_or_default())
                .unwrap_or_else(|| "<missing>".to_string());
            let after_json = written
                .map(|value| serde_json::to_string(value).unwrap_or_default())
                .unwrap_or_else(|| "<missing>".to_string());
            return Err(format!(
                "WGSL writer changed buffer ABI at group={group} binding={binding}: before={before_json}; after={after_json}"
            ));
        }
    }
    if source.len() <= 2 * 1024 * 1024 {
        CHECKED_PROGRAM.with(|slot| {
            *slot.borrow_mut() = Some(CheckedProgram {
                source: source.clone(),
                module: reparsed,
                info: reparsed_info,
            });
        });
    }
    Ok(source)
}

#[derive(Debug, PartialEq, Serialize)]
struct BufferLayoutProjection {
    address_space: &'static str,
    resource_kind: &'static str,
    resource_access: Option<&'static str>,
    type_descriptor: serde_json::Value,
}

fn buffer_layout_projection(
    module: &Module,
) -> Result<std::collections::BTreeMap<(u32, u32), BufferLayoutProjection>, String> {
    let mut layouter = Layouter::default();
    layouter
        .update(module.to_ctx())
        .map_err(|error| format!("buffer ABI layout projection failed: {error}"))?;
    let mut buffers = std::collections::BTreeMap::new();
    for (handle, variable) in module.global_variables.iter() {
        let Some(binding) = variable.binding else {
            continue;
        };
        if !matches!(
            variable.space,
            AddressSpace::Uniform | AddressSpace::Storage { .. }
        ) {
            continue;
        }
        let descriptor = reflection_type_descriptor(module, &layouter, variable.ty)?;
        let mut descriptor = serde_json::to_value(descriptor)
            .map_err(|error| format!("buffer ABI descriptor serialization failed: {error}"))?;
        erase_generated_layout_names(&mut descriptor);
        let facts = reflection_resource_facts(module, handle, variable);
        let projection = BufferLayoutProjection {
            address_space: reflection_address_space(&variable.space),
            resource_kind: reflection_resource_kind(module, variable),
            resource_access: facts.access,
            type_descriptor: descriptor,
        };
        if buffers
            .insert((binding.group, binding.binding), projection)
            .is_some()
        {
            return Err(format!(
                "multiple buffer resources share group={} binding={}",
                binding.group, binding.binding
            ));
        }
    }
    Ok(buffers)
}

fn erase_generated_layout_names(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Array(values) => {
            for value in values {
                erase_generated_layout_names(value);
            }
        }
        serde_json::Value::Object(fields) => {
            fields.remove("name");
            fields.remove("type");
            fields.remove("overrideId");
            for value in fields.values_mut() {
                erase_generated_layout_names(value);
            }
        }
        _ => {}
    }
}

// === uvSetCount derivation from vertex @location (D-4 convention) ==================

/// Derive uvSetCount from vertex entry-point @location declarations.
///
/// D-4 convention (plan-strategy):
/// - location 2 is uv0 (always present if any UV)
/// - locations >= 6 are extra UV sets (uv1..uv7 map to location 6..12)
/// - Only vec2<f32> args at locations >= 6 are counted as extra UV
/// - Skip robustness: uvSetCount = 1 + max(location>=6) - 5;
///   jump from 6→8 implies presence of uv1(loc6), uv2(loc7), uv3(loc8) = 4 sets
/// - If no vertex entry-point or no @location(2): uvSetCount = 0
fn derive_uv_set_count(module: &Module) -> u32 {
    let mut max_uv_location: i32 = -1;

    for ep in &module.entry_points {
        if ep.stage != ShaderStage::Vertex {
            continue;
        }
        for arg in &ep.function.arguments {
            // arg.binding is None when a struct type wraps vertex inputs
            // (WGSL `fn vs(in: VsIn)`). In that case naga keeps @location
            // on the struct members. We must recurse into the struct.
            if let Some(Binding::Location { location, .. }) = &arg.binding {
                visit_location(*location, &module.types[arg.ty], &mut max_uv_location);
                continue;
            }
            // No binding on the arg itself — check if `arg.ty` is a struct
            // whose members carry @location (the WGSL `struct VsIn { ... }`
            // pattern).
            let ty = &module.types[arg.ty];
            if let TypeInner::Struct { ref members, .. } = ty.inner {
                for member in members {
                    if let Some(Binding::Location { location, .. }) = &member.binding {
                        let member_ty = &module.types[member.ty];
                        visit_location(*location, member_ty, &mut max_uv_location);
                    }
                }
            }
        }
    }

    if max_uv_location < 0 {
        return 0; // no vertex entry-point → no UV at all
    }

    if max_uv_location <= 2 {
        return 1; // only location 2 (uv0) present → 1 set
    }

    // D-4 skip robustness: max(location >= 6) - 5 extra sets
    // e.g. max=6 → 6-5=1 extra → 2 total; max=8 → 8-5=3 extra → 4 total
    1 + (max_uv_location as u32 - 5)
}

/// Visit a single @location with its type. Only vec2<f32> at locations
/// >= 6 count as extra UV. location 2 (uv0) is always counted.
fn visit_location(location: u32, ty: &naga::Type, max_uv_location: &mut i32) {
    if location == 2 {
        if *max_uv_location < 2 {
            *max_uv_location = 2;
        }
        return;
    }

    // locations >= 6: only vec2<f32> count as UV (filter pos/normal/tangent/skin)
    if location >= 6 {
        if matches!(
            ty.inner,
            TypeInner::Vector {
                size: VectorSize::Bi,
                scalar: Scalar {
                    kind: ScalarKind::Float,
                    width: 4,
                    ..
                }
            }
        ) {
            if (location as i32) > *max_uv_location {
                *max_uv_location = location as i32;
            }
        }
    }
}

// === Reflection derivation main flow ===============================================

fn derive_bgls(module: &Module, info: &ModuleInfo, options: &ReflectionOptions) -> Vec<Bgl> {
    use std::collections::BTreeMap;

    let mut groups: BTreeMap<u32, BTreeMap<u32, BglEntry>> = BTreeMap::new();

    for (handle, var) in module.global_variables.iter() {
        let Some(rb) = &var.binding else { continue };
        let visibility = compute_visibility(module, info, handle);
        let entry = derive_entry(module, info, handle, var, rb.binding, visibility, options);
        groups
            .entry(rb.group)
            .or_default()
            .insert(rb.binding, entry);
    }

    groups
        .into_iter()
        .map(|(group_idx, entries)| Bgl {
            label: format!("@group({group_idx})"),
            entries: entries.into_values().collect(),
        })
        .collect()
}

fn compute_visibility(
    module: &Module,
    info: &ModuleInfo,
    handle: Handle<naga::GlobalVariable>,
) -> u32 {
    let mut bits: u32 = 0;
    for (idx, ep) in module.entry_points.iter().enumerate() {
        let fn_info = &info.get_entry_point(idx);
        let usage = fn_info[handle];
        if usage.is_empty() {
            continue;
        }
        bits |= match ep.stage {
            ShaderStage::Vertex => 0x1,
            ShaderStage::Fragment => 0x2,
            ShaderStage::Compute => 0x4,
            _ => 0,
        };
        let _ = usage.contains(GlobalUse::READ)
            || usage.contains(GlobalUse::WRITE)
            || usage.contains(GlobalUse::QUERY);
    }
    bits
}

fn derive_entry(
    module: &Module,
    _info: &ModuleInfo,
    handle: Handle<naga::GlobalVariable>,
    var: &naga::GlobalVariable,
    binding: u32,
    visibility: u32,
    options: &ReflectionOptions,
) -> BglEntry {
    let ty = &module.types[var.ty];
    let mut entry = BglEntry {
        binding,
        visibility,
        buffer: None,
        sampler: None,
        texture: None,
        storage_texture: None,
    };

    match (&var.space, &ty.inner) {
        (AddressSpace::Uniform, _) => {
            let has_dynamic_offset = is_dynamic_offset(&var.binding, options);
            entry.buffer = Some(BufferBinding {
                ty: "uniform",
                has_dynamic_offset,
                min_binding_size: 0,
            });
        }
        (AddressSpace::Storage { access }, _) => {
            let ty_str: &'static str = if reflection_storage_access(*access) != "read-only" {
                "storage"
            } else {
                "read-only-storage"
            };
            let has_dynamic_offset = is_dynamic_offset(&var.binding, options);
            entry.buffer = Some(BufferBinding {
                ty: ty_str,
                has_dynamic_offset,
                min_binding_size: 0,
            });
        }
        (AddressSpace::Handle, TypeInner::Sampler { comparison }) => {
            let ty_str = reflection_sampler_type(module, handle, *comparison);
            entry.sampler = Some(SamplerBinding { ty: ty_str });
        }
        (
            AddressSpace::Handle,
            TypeInner::Image {
                dim,
                arrayed,
                class,
            },
        ) => match class {
            ImageClass::Storage { format, access } => {
                entry.storage_texture = Some(StorageTextureBinding {
                    access: reflection_storage_access(*access),
                    format: storage_format_str(*format),
                    view_dimension: image_dim_str(*dim, *arrayed),
                });
            }
            ImageClass::Sampled { kind, multi } => {
                entry.texture = Some(TextureBinding {
                    sample_type: reflection_sample_type(module, handle, *kind),
                    view_dimension: image_dim_str(*dim, *arrayed),
                    multisampled: *multi,
                });
            }
            ImageClass::Depth { multi } => {
                entry.texture = Some(TextureBinding {
                    sample_type: "depth",
                    view_dimension: image_dim_str(*dim, *arrayed),
                    multisampled: *multi,
                });
            }
            ImageClass::External => {}
        },
        _ => {}
    }
    entry
}

fn is_dynamic_offset(rb: &Option<naga::ResourceBinding>, options: &ReflectionOptions) -> bool {
    let Some(rb) = rb else { return false };
    options
        .dynamic_offsets
        .iter()
        .any(|d| d.group == rb.group && d.binding == rb.binding)
}

/// WebGPU view dimension of a reflected image; `arrayed` selects the array
/// forms, so `texture_2d_array` / `texture_cube_array` round-trip into a BGL.
fn image_dim_str(dim: ImageDimension, arrayed: bool) -> &'static str {
    match (dim, arrayed) {
        (ImageDimension::D1, _) => "1d",
        (ImageDimension::D2, false) => "2d",
        (ImageDimension::D2, true) => "2d-array",
        (ImageDimension::D3, _) => "3d",
        (ImageDimension::Cube, false) => "cube",
        (ImageDimension::Cube, true) => "cube-array",
    }
}

fn module_uses_filtered_sample_with_global(
    module: &Module,
    sampler_handle: Handle<naga::GlobalVariable>,
) -> bool {
    for (_, func) in module.functions.iter() {
        if function_filtered_sample_with(func, module, sampler_handle, true) {
            return true;
        }
    }
    for ep in module.entry_points.iter() {
        if function_filtered_sample_with(&ep.function, module, sampler_handle, true) {
            return true;
        }
    }
    false
}

fn module_uses_filtered_sample_with_image(
    module: &Module,
    image_handle: Handle<naga::GlobalVariable>,
) -> bool {
    for (_, func) in module.functions.iter() {
        if function_filtered_sample_with(func, module, image_handle, false) {
            return true;
        }
    }
    for ep in module.entry_points.iter() {
        if function_filtered_sample_with(&ep.function, module, image_handle, false) {
            return true;
        }
    }
    false
}

fn function_filtered_sample_with(
    func: &naga::Function,
    module: &Module,
    target: Handle<naga::GlobalVariable>,
    is_sampler: bool,
) -> bool {
    for (_, expr) in func.expressions.iter() {
        if let Expression::ImageSample {
            image,
            sampler,
            level,
            ..
        } = expr
        {
            if !matches!(level, SampleLevel::Auto) {
                continue;
            }
            let probe = if is_sampler { *sampler } else { *image };
            if expression_resolves_to_global(func, module, probe, target) {
                return true;
            }
        }
    }
    false
}

fn expression_resolves_to_global(
    func: &naga::Function,
    _module: &Module,
    expr: Handle<Expression>,
    target: Handle<naga::GlobalVariable>,
) -> bool {
    match func.expressions[expr] {
        Expression::GlobalVariable(handle) => handle == target,
        Expression::Load { pointer } => {
            expression_resolves_to_global(func, _module, pointer, target)
        }
        _ => false,
    }
}

fn storage_format_str(fmt: StorageFormat) -> &'static str {
    match fmt {
        StorageFormat::R8Unorm => "r8unorm",
        StorageFormat::R8Snorm => "r8snorm",
        StorageFormat::R8Uint => "r8uint",
        StorageFormat::R8Sint => "r8sint",
        StorageFormat::R16Uint => "r16uint",
        StorageFormat::R16Sint => "r16sint",
        StorageFormat::R16Float => "r16float",
        StorageFormat::Rg8Unorm => "rg8unorm",
        StorageFormat::Rg8Snorm => "rg8snorm",
        StorageFormat::Rg8Uint => "rg8uint",
        StorageFormat::Rg8Sint => "rg8sint",
        StorageFormat::R32Uint => "r32uint",
        StorageFormat::R32Sint => "r32sint",
        StorageFormat::R32Float => "r32float",
        StorageFormat::Rg16Uint => "rg16uint",
        StorageFormat::Rg16Sint => "rg16sint",
        StorageFormat::Rg16Float => "rg16float",
        StorageFormat::Rgba8Unorm => "rgba8unorm",
        StorageFormat::Rgba8Snorm => "rgba8snorm",
        StorageFormat::Rgba8Uint => "rgba8uint",
        StorageFormat::Rgba8Sint => "rgba8sint",
        StorageFormat::Bgra8Unorm => "bgra8unorm",
        StorageFormat::Rgb10a2Uint => "rgb10a2uint",
        StorageFormat::Rgb10a2Unorm => "rgb10a2unorm",
        StorageFormat::Rg11b10Ufloat => "rg11b10ufloat",
        StorageFormat::Rg32Uint => "rg32uint",
        StorageFormat::Rg32Sint => "rg32sint",
        StorageFormat::Rg32Float => "rg32float",
        StorageFormat::Rgba16Uint => "rgba16uint",
        StorageFormat::Rgba16Sint => "rgba16sint",
        StorageFormat::Rgba16Float => "rgba16float",
        StorageFormat::Rgba32Uint => "rgba32uint",
        StorageFormat::Rgba32Sint => "rgba32sint",
        StorageFormat::Rgba32Float => "rgba32float",
        StorageFormat::R64Uint => "r64uint",
        StorageFormat::R16Unorm => "r16unorm",
        StorageFormat::R16Snorm => "r16snorm",
        StorageFormat::Rg16Unorm => "rg16unorm",
        StorageFormat::Rg16Snorm => "rg16snorm",
        StorageFormat::Rgba16Unorm => "rgba16unorm",
        StorageFormat::Rgba16Snorm => "rgba16snorm",
    }
}

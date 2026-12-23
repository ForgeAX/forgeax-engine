//! `.rhitape` binary container decoder, blob pool inflator, and structural tape index.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::ops::Deref;

use flate2::read::GzDecoder;
use forgeax_rhi_tape_recorder::codec::{TAPE_MAGIC, TAPE_PREAMBLE_BYTES};
use forgeax_rhi_tape_recorder::sha256::sha256_prefixed;
use serde_json::{json, Value};

pub const ERROR_PREFIX: &str = "RHI_REPLAY_ERR:";

#[derive(Debug, Clone)]
pub struct ReplayErrorInner {
    pub code: &'static str,
    pub stage: &'static str,
    pub cause: String,
    pub event_index: Option<i64>,
    pub kind: Option<String>,
    pub requested: Option<usize>,
    pub available: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ReplayError(Box<ReplayErrorInner>);

impl Deref for ReplayError {
    type Target = ReplayErrorInner;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl ReplayError {
    pub fn tape_invalid(cause: impl Into<String>) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "tape-invalid",
            stage: "decode",
            cause: cause.into(),
            event_index: None,
            kind: None,
            requested: None,
            available: None,
        }))
    }

    pub fn capability_mismatch(cause: impl Into<String>) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "replay-capability-mismatch",
            stage: "replay",
            cause: cause.into(),
            event_index: None,
            kind: None,
            requested: None,
            available: None,
        }))
    }

    pub fn position_invalid(requested: usize, available: usize) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "replay-position-invalid",
            stage: "replay",
            cause: format!("workIndex {requested} is outside 0..{available}"),
            event_index: None,
            kind: None,
            requested: Some(requested),
            available: Some(available),
        }))
    }

    pub fn event_failed(
        event_index: i64,
        kind: impl Into<String>,
        stage: &'static str,
        cause: impl Into<String>,
    ) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "replay-event-failed",
            stage,
            cause: cause.into(),
            event_index: Some(event_index),
            kind: Some(kind.into()),
            requested: None,
            available: None,
        }))
    }

    pub fn readback_failed(cause: impl Into<String>) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "readback-failed",
            stage: "readback",
            cause: cause.into(),
            event_index: None,
            kind: None,
            requested: None,
            available: None,
        }))
    }

    pub fn readback_unsupported(cause: impl Into<String>) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "readback-unsupported",
            stage: "readback",
            cause: cause.into(),
            event_index: None,
            kind: None,
            requested: None,
            available: None,
        }))
    }

    pub fn to_wire_string(&self) -> String {
        let payload = json!({
            "code": self.code,
            "stage": self.stage,
            "cause": self.cause,
            "eventIndex": self.event_index,
            "kind": self.kind,
            "requested": self.requested,
            "available": self.available,
        });
        format!("{ERROR_PREFIX}{payload}")
    }
}

#[derive(Debug, Clone)]
pub struct InitialDataSlice {
    pub hash: String,
    pub byte_offset: usize,
    pub byte_length: usize,
}

#[derive(Debug, Clone)]
pub struct BootstrapEntry {
    pub handle_id: String,
    pub kind: String,
    pub create: Value,
    pub initial_data: Vec<InitialDataSlice>,
    pub seed: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PassKind {
    Render,
    Compute,
}

impl PassKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Render => "render",
            Self::Compute => "compute",
        }
    }
}

#[derive(Debug, Clone)]
pub struct TapeWorkEntry {
    pub work_index: usize,
    pub event_index: usize,
    pub pass_index: usize,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct TapePassEntry {
    pub pass_index: usize,
    pub kind: PassKind,
    pub label: Option<String>,
    pub cmd_handle_id: String,
    pub pass_handle_id: String,
    pub begin_event_index: usize,
    pub end_event_index: Option<usize>,
    pub work_indices: Vec<usize>,
}

#[derive(Debug, Clone)]
pub struct DecodedTape {
    pub rhi_caps: Value,
    pub bootstrap: Vec<BootstrapEntry>,
    pub events: Vec<Value>,
    pub blobs: HashMap<String, Vec<u8>>,
    pub works: Vec<TapeWorkEntry>,
    pub passes: Vec<TapePassEntry>,
    pub uses_acceleration_structures: bool,
    pub retained_handles: HashSet<String>,
    pub steady_retained_handles: HashSet<String>,
    pub mutated_bootstrap_handles: HashSet<String>,
    pub clear_first_textures: HashSet<String>,
    pub steady_blocker: Option<String>,
}

impl DecodedTape {
    pub fn blob_bytes(
        &self,
        hash: &str,
        event_index: i64,
        kind: &str,
    ) -> Result<&[u8], ReplayError> {
        self.blobs.get(hash).map(Vec::as_slice).ok_or_else(|| {
            ReplayError::event_failed(
                event_index,
                kind,
                "lookup",
                format!("blob {hash} is missing"),
            )
        })
    }

    pub fn slice_bytes(
        &self,
        slice: &InitialDataSlice,
        event_index: i64,
        kind: &str,
    ) -> Result<&[u8], ReplayError> {
        let raw = self.blob_bytes(&slice.hash, event_index, kind)?;
        let end = slice
            .byte_offset
            .checked_add(slice.byte_length)
            .ok_or_else(|| {
                ReplayError::event_failed(event_index, kind, "lookup", "initialData slice overflow")
            })?;
        if end > raw.len() {
            return Err(ReplayError::event_failed(
                event_index,
                kind,
                "lookup",
                format!(
                    "blob {} ({} bytes) does not contain slice [{}..{})",
                    slice.hash,
                    raw.len(),
                    slice.byte_offset,
                    end
                ),
            ));
        }
        Ok(&raw[slice.byte_offset..end])
    }

    pub fn closed_passes(&self) -> Vec<&TapePassEntry> {
        self.passes
            .iter()
            .filter(|p| p.end_event_index.is_some())
            .collect()
    }
}

fn is_work_kind(kind: &str) -> bool {
    matches!(
        kind,
        "draw"
            | "drawIndexed"
            | "drawIndirect"
            | "drawIndexedIndirect"
            | "dispatchWorkgroups"
            | "dispatchWorkgroupsIndirect"
    )
}

fn is_immutable_create_kind(kind: &str) -> bool {
    matches!(
        kind,
        "createShaderModule"
            | "createRenderPipeline"
            | "createComputePipeline"
            | "createBindGroupLayout"
            | "createPipelineLayout"
            | "getBindGroupLayout"
            | "createSampler"
    )
}

pub fn is_command_closure_kind(kind: &str) -> bool {
    matches!(
        kind,
        "resolveQuerySet"
            | "copyBufferToBuffer"
            | "copyBufferToTexture"
            | "copyTextureToBuffer"
            | "copyTextureToTexture"
            | "clearBuffer"
    )
}

fn event_uses_as(ev: &Value) -> bool {
    let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
    if matches!(
        kind,
        "createBlas" | "createTlas" | "buildAccelerationStructures"
    ) {
        return true;
    }
    if kind == "createShaderModule" {
        if let Some(code) = ev.get("wgslCode").and_then(Value::as_str) {
            if code.contains("wgpu_ray_query") {
                return true;
            }
        }
    }
    if kind == "createBindGroupLayout" {
        if let Some(entries) = ev
            .get("desc")
            .and_then(|d| d.get("entries"))
            .and_then(Value::as_array)
        {
            if entries
                .iter()
                .any(|e| e.get("accelerationStructure").is_some())
            {
                return true;
            }
        }
    }
    false
}

const PARALLEL_DECODE_THRESHOLD_BYTES: usize = 256 * 1024;

struct RawBlobTask<'a> {
    hash: &'a str,
    compression: &'a str,
    expected_digest: Option<&'a str>,
    stored: &'a [u8],
}

fn decode_single_blob(task: &RawBlobTask<'_>) -> Result<(String, Vec<u8>), ReplayError> {
    if let Some(expected_digest) = task.expected_digest {
        let actual_digest = sha256_prefixed(task.stored);
        if actual_digest != expected_digest {
            return Err(ReplayError::tape_invalid(format!(
                "blob {} stored digest mismatch: expected {expected_digest}, got {actual_digest}",
                task.hash
            )));
        }
    }
    let raw = match task.compression {
        "none" => task.stored.to_vec(),
        "gzip" => {
            let mut decoder = GzDecoder::new(task.stored);
            let mut inflated = Vec::new();
            decoder.read_to_end(&mut inflated).map_err(|e| {
                ReplayError::tape_invalid(format!("gzip decode failed for {}: {e}", task.hash))
            })?;
            inflated
        }
        other => {
            return Err(ReplayError::tape_invalid(format!(
                "unsupported blob compression '{other}'"
            )));
        }
    };
    let raw_hash = sha256_prefixed(&raw);
    if raw_hash != task.hash {
        return Err(ReplayError::tape_invalid(format!(
            "blob content hash mismatch: expected {}, got {raw_hash}",
            task.hash
        )));
    }
    Ok((task.hash.to_owned(), raw))
}

fn strip_wgsl_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0usize;
    let mut block_depth = 0usize;
    while i < bytes.len() {
        if block_depth > 0 {
            if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                block_depth += 1;
                i += 2;
            } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                block_depth -= 1;
                i += 2;
            } else {
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            block_depth = 1;
            i += 2;
            continue;
        }
        let ch = src[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_attr_u32(s: &str, name: &str) -> Option<(u32, usize)> {
    let rest = s.strip_prefix(name)?;
    let trimmed = rest.trim_start();
    let after_open = trimmed.strip_prefix('(')?.trim_start();
    let digit_end = after_open
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(after_open.len());
    if digit_end == 0 {
        return None;
    }
    let val: u32 = after_open[..digit_end].parse().ok()?;
    let after_digits = after_open[digit_end..].trim_start();
    let close_pos = after_digits.find(')')?;
    let consumed = (after_digits.as_ptr() as usize - s.as_ptr() as usize) + close_pos + 1;
    Some((val, consumed))
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn wgsl_decl_is_writable(addr_space: &str, ty: &str) -> bool {
    if addr_space.contains("storage") {
        let tokens: Vec<&str> = addr_space
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .filter(|t| !t.is_empty())
            .collect();
        return tokens.contains(&"read_write") || tokens.contains(&"write");
    }
    if let Some(pos) = ty.find("texture_storage_") {
        let after = &ty[pos..];
        if let Some(open) = after.find('<') {
            if let Some(close) = after[open + 1..].find('>') {
                let inner = &after[open + 1..open + 1 + close];
                if let Some(comma) = inner.find(',') {
                    let access = inner[comma + 1..].trim();
                    return access != "read";
                }
            }
        }
        // Conservative fallback if storage texture access couldn't be parsed.
        return true;
    }
    false
}

/// Parses `@group(G) @binding(B) var ...` declarations in `wgsl_code` and returns
/// all `(group, binding)` slots that grant write or read_write access.
pub(crate) fn wgsl_writable_bindings(wgsl_code: &str) -> HashSet<(u32, u32)> {
    let cleaned = strip_wgsl_comments(wgsl_code);
    let bytes = cleaned.as_bytes();
    let mut writable = HashSet::new();
    let mut i = 0usize;
    let mut cur_group: Option<u32> = None;
    let mut cur_binding: Option<u32> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'@' {
            if let Some((g, adv)) = parse_attr_u32(&cleaned[i..], "@group") {
                cur_group = Some(g);
                i += adv;
                continue;
            }
            if let Some((bind, adv)) = parse_attr_u32(&cleaned[i..], "@binding") {
                cur_binding = Some(bind);
                i += adv;
                continue;
            }
            i += 1;
            continue;
        }
        if cur_group.is_some()
            && cur_binding.is_some()
            && cleaned[i..].starts_with("var")
            && (i == 0 || !is_ident_char(bytes[i - 1]))
            && (i + 3 >= bytes.len() || !is_ident_char(bytes[i + 3]))
        {
            let group = cur_group.take().unwrap();
            let binding = cur_binding.take().unwrap();
            let mut j = i + 3;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let addr_space = if j < bytes.len() && bytes[j] == b'<' {
                let start = j + 1;
                if let Some(rel_end) = cleaned[start..].find('>') {
                    j = start + rel_end + 1;
                    &cleaned[start..start + rel_end]
                } else {
                    ""
                }
            } else {
                ""
            };
            // Find `:` then scan to `;` or `=`.
            if let Some(colon_rel) = cleaned[j..].find(':') {
                let ty_start = j + colon_rel + 1;
                let ty_end = cleaned[ty_start..]
                    .find([';', '='])
                    .map(|p| ty_start + p)
                    .unwrap_or(cleaned.len());
                let ty = &cleaned[ty_start..ty_end];
                if wgsl_decl_is_writable(addr_space, ty) {
                    writable.insert((group, binding));
                }
                i = ty_end;
                continue;
            }
        }
        if b == b';' || b == b'{' || b == b'}' {
            cur_group = None;
            cur_binding = None;
        }
        i += 1;
    }
    writable
}

struct MutationAnalysis {
    retained_handles: HashSet<String>,
    steady_retained_handles: HashSet<String>,
    mutated_bootstrap_handles: HashSet<String>,
    clear_first_textures: HashSet<String>,
    steady_blocker: Option<String>,
}

struct StructureRegistry {
    view_to_texture: HashMap<String, String>,
    /// ShaderModule handle -> writable `(group, binding)` pairs parsed from WGSL.
    shader_writable: HashMap<String, HashSet<(u32, u32)>>,
    /// PipelineLayout handle -> ordered `bindGroupLayoutHandleIds`.
    pipeline_layout_bgls: HashMap<String, Vec<String>>,
    /// Pipeline handle -> either explicit PipelineLayout handle or WGSL writable `(group, binding)` pairs.
    pipeline_explicit_layout: HashMap<String, String>,
    pipeline_wgsl_writable: HashMap<String, HashSet<(u32, u32)>>,
    /// Explicit or WGSL-resolved BGL -> exact writable binding indices.
    bgl_writable: HashMap<String, HashSet<u32>>,
    /// Unresolved auto BGLs: conservatively mark STORAGE buffers / STORAGE_BINDING textures.
    unresolved_auto_bgls: HashSet<String>,
    /// BindGroup -> all referenced resource handles (resolved through views) and writable subset.
    bg_all_resources: HashMap<String, Vec<String>>,
    bg_writable_resources: HashMap<String, Vec<String>>,
}

impl StructureRegistry {
    fn new() -> Self {
        Self {
            view_to_texture: HashMap::new(),
            shader_writable: HashMap::new(),
            pipeline_layout_bgls: HashMap::new(),
            pipeline_explicit_layout: HashMap::new(),
            pipeline_wgsl_writable: HashMap::new(),
            bgl_writable: HashMap::new(),
            unresolved_auto_bgls: HashSet::new(),
            bg_all_resources: HashMap::new(),
            bg_writable_resources: HashMap::new(),
        }
    }

    fn record_event(&mut self, kind: &str, ev: &Value, boot_usage: &HashMap<&str, u64>) {
        match kind {
            "createTextureView" => {
                if let (Some(hid), Some(src)) = (
                    ev.get("resultHandleId")
                        .or_else(|| ev.get("handleId"))
                        .and_then(Value::as_str),
                    ev.get("sourceHandleId").and_then(Value::as_str),
                ) {
                    self.view_to_texture.insert(hid.to_owned(), src.to_owned());
                }
            }
            "createShaderModule" => {
                if let (Some(hid), Some(code)) = (
                    ev.get("handleId").and_then(Value::as_str),
                    ev.get("wgslCode").and_then(Value::as_str),
                ) {
                    self.shader_writable
                        .insert(hid.to_owned(), wgsl_writable_bindings(code));
                }
            }
            "createBindGroupLayout" => {
                if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                    let mut writable = HashSet::new();
                    if let Some(entries) = ev
                        .get("desc")
                        .and_then(|d| d.get("entries"))
                        .and_then(Value::as_array)
                    {
                        for item in entries {
                            let binding =
                                item.get("binding").and_then(Value::as_u64).unwrap_or(0) as u32;
                            let is_rw_buf = item
                                .get("buffer")
                                .and_then(|b| b.get("type"))
                                .and_then(Value::as_str)
                                == Some("storage");
                            let is_rw_tex = item
                                .get("storageTexture")
                                .and_then(Value::as_object)
                                .is_some_and(|st| {
                                    st.get("access").and_then(Value::as_str) != Some("read-only")
                                });
                            if is_rw_buf || is_rw_tex {
                                writable.insert(binding);
                            }
                        }
                    }
                    self.bgl_writable.insert(hid.to_owned(), writable);
                }
            }
            "createPipelineLayout" => {
                if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                    let bgls = ev
                        .get("bindGroupLayoutHandleIds")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .map(|v| v.as_str().unwrap_or("").to_owned())
                                .collect()
                        })
                        .unwrap_or_default();
                    self.pipeline_layout_bgls.insert(hid.to_owned(), bgls);
                }
            }
            "createComputePipeline" => {
                let Some(hid) = ev.get("handleId").and_then(Value::as_str) else {
                    return;
                };
                let layout_id = ev
                    .get("layoutHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("layout:auto");
                if layout_id != "layout:auto" {
                    self.pipeline_explicit_layout
                        .insert(hid.to_owned(), layout_id.to_owned());
                }
                if let Some(sm_id) = ev
                    .get("computeShaderModuleHandleId")
                    .and_then(Value::as_str)
                {
                    if let Some(w) = self.shader_writable.get(sm_id) {
                        self.pipeline_wgsl_writable
                            .insert(hid.to_owned(), w.clone());
                    }
                }
            }
            "createRenderPipeline" => {
                let Some(hid) = ev.get("handleId").and_then(Value::as_str) else {
                    return;
                };
                let layout_id = ev
                    .get("layoutHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("layout:auto");
                if layout_id != "layout:auto" {
                    self.pipeline_explicit_layout
                        .insert(hid.to_owned(), layout_id.to_owned());
                }
                let mut combined = HashSet::new();
                let mut resolved = false;
                if let Some(vs_id) = ev.get("vertexShaderModuleHandleId").and_then(Value::as_str) {
                    if let Some(w) = self.shader_writable.get(vs_id) {
                        combined.extend(w.iter().copied());
                        resolved = true;
                    }
                }
                if let Some(fs_id) = ev
                    .get("fragmentShaderModuleHandleId")
                    .and_then(Value::as_str)
                {
                    if let Some(w) = self.shader_writable.get(fs_id) {
                        combined.extend(w.iter().copied());
                        resolved = true;
                    }
                }
                if resolved {
                    self.pipeline_wgsl_writable.insert(hid.to_owned(), combined);
                }
            }
            "getBindGroupLayout" => {
                let Some(hid) = ev.get("handleId").and_then(Value::as_str) else {
                    return;
                };
                let pipe_id = ev
                    .get("pipelineHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let group_index = ev.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;

                // 1. If pipeline has an explicit PipelineLayout, inherit exact BGL writability.
                if let Some(pl_id) = self.pipeline_explicit_layout.get(pipe_id) {
                    if let Some(bgl_id) = self
                        .pipeline_layout_bgls
                        .get(pl_id)
                        .and_then(|arr| arr.get(group_index as usize))
                    {
                        if let Some(w) = self.bgl_writable.get(bgl_id).cloned() {
                            self.bgl_writable.insert(hid.to_owned(), w);
                            return;
                        }
                    }
                }
                // 2. Otherwise use WGSL reflection from the pipeline's shader modules.
                if let Some(pairs) = self.pipeline_wgsl_writable.get(pipe_id) {
                    let writable: HashSet<u32> = pairs
                        .iter()
                        .filter(|&&(g, _)| g == group_index)
                        .map(|&(_, b)| b)
                        .collect();
                    self.bgl_writable.insert(hid.to_owned(), writable);
                    return;
                }
                // 3. Conservative fallback only when pipeline/shader could not be resolved.
                self.unresolved_auto_bgls.insert(hid.to_owned());
            }
            "createBindGroup" => {
                let Some(hid) = ev.get("handleId").and_then(Value::as_str) else {
                    return;
                };
                let layout_id = ev
                    .get("layoutHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let is_unresolved = self.unresolved_auto_bgls.contains(layout_id)
                    || !self.bgl_writable.contains_key(layout_id);
                let explicit_writable = self.bgl_writable.get(layout_id);
                let entries = ev.get("entries").and_then(Value::as_array);
                let handle_arr = ev.get("resourceHandleIds").and_then(Value::as_array);
                let mut all_res = Vec::new();
                let mut rw_res = Vec::new();
                if let Some(entries_arr) = entries {
                    for (idx, item) in entries_arr.iter().enumerate() {
                        let binding =
                            item.get("binding").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let rkind = item
                            .get("resourceKind")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let binding_writable =
                            explicit_writable.is_some_and(|s| s.contains(&binding));
                        if rkind == "textureViewArray" {
                            if let Some(vids) = item.get("viewHandleIds").and_then(Value::as_array)
                            {
                                for vid_val in vids {
                                    if let Some(vid) = vid_val.as_str() {
                                        if let Some(tid) = self.view_to_texture.get(vid) {
                                            all_res.push(tid.clone());
                                            let auto_rw = is_unresolved
                                                && (boot_usage
                                                    .get(tid.as_str())
                                                    .copied()
                                                    .unwrap_or(0)
                                                    & 0x08)
                                                    != 0;
                                            if binding_writable || auto_rw {
                                                rw_res.push(tid.clone());
                                            }
                                        }
                                    }
                                }
                            }
                            continue;
                        }
                        let Some(rid) = handle_arr
                            .and_then(|arr| arr.get(idx))
                            .and_then(Value::as_str)
                        else {
                            continue;
                        };
                        match rkind {
                            "buffer" => {
                                all_res.push(rid.to_owned());
                                let auto_rw = is_unresolved
                                    && (boot_usage.get(rid).copied().unwrap_or(0) & 0x80) != 0;
                                if binding_writable || auto_rw {
                                    rw_res.push(rid.to_owned());
                                }
                            }
                            "textureView" => {
                                if let Some(tid) = self.view_to_texture.get(rid) {
                                    all_res.push(tid.clone());
                                    let auto_rw = is_unresolved
                                        && (boot_usage.get(tid.as_str()).copied().unwrap_or(0)
                                            & 0x08)
                                            != 0;
                                    if binding_writable || auto_rw {
                                        rw_res.push(tid.clone());
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                self.bg_all_resources.insert(hid.to_owned(), all_res);
                if !rw_res.is_empty() {
                    self.bg_writable_resources.insert(hid.to_owned(), rw_res);
                }
            }
            _ => {}
        }
    }
}

fn analyze_mutations(bootstrap: &[BootstrapEntry], events: &[Value]) -> MutationAnalysis {
    let mut boot_kinds: HashMap<&str, &str> = HashMap::with_capacity(bootstrap.len());
    let mut boot_usage: HashMap<&str, u64> = HashMap::with_capacity(bootstrap.len());
    let mut boot_single_subresource_tex: HashSet<&str> = HashSet::new();
    let mut boot_tex_has_stencil: HashSet<&str> = HashSet::new();
    let mut reg = StructureRegistry::new();

    for b in bootstrap {
        boot_kinds.insert(b.handle_id.as_str(), b.kind.as_str());
        let create_kind = b.create.get("kind").and_then(Value::as_str).unwrap_or("");
        let desc = b.create.get("desc");
        if let Some(u) = desc.and_then(|d| d.get("usage")).and_then(Value::as_u64) {
            boot_usage.insert(b.handle_id.as_str(), u);
        }
        if b.kind == "texture" {
            let mips = desc
                .and_then(|d| d.get("mipLevelCount"))
                .and_then(Value::as_u64)
                .unwrap_or(1);
            let layers = desc
                .and_then(|d| d.get("size"))
                .and_then(|s| {
                    s.get("depthOrArrayLayers")
                        .and_then(Value::as_u64)
                        .or_else(|| s.as_array().and_then(|a| a.get(2)).and_then(Value::as_u64))
                })
                .unwrap_or(1);
            if mips <= 1 && layers <= 1 {
                boot_single_subresource_tex.insert(b.handle_id.as_str());
            }
            let fmt = desc
                .and_then(|d| d.get("format"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if fmt.contains("stencil") {
                boot_tex_has_stencil.insert(b.handle_id.as_str());
            }
        }
        reg.record_event(create_kind, &b.create, &boot_usage);
    }

    let mut mutated_bootstrap: HashSet<String> = HashSet::new();
    let mut seen_bootstrap_tex: HashSet<String> = HashSet::new();
    let mut clear_first_textures: HashSet<String> = HashSet::new();
    let mut steady_blocker: Option<String> = None;

    // Check for mappable-write bootstrap buffers (rare in native wgpu, mirror JS rule).
    for b in bootstrap {
        if b.kind == "buffer" {
            let u = boot_usage.get(b.handle_id.as_str()).copied().unwrap_or(0);
            if (u & 0x02) != 0 {
                steady_blocker = Some(format!(
                    "bootstrap buffer {} is mappable for writing",
                    b.handle_id
                ));
                break;
            }
        }
    }

    let mark_mutated = |hid: &str,
                        boot_kinds: &HashMap<&str, &str>,
                        mutated: &mut HashSet<String>,
                        seen_tex: &mut HashSet<String>| {
        if let Some(&kind) = boot_kinds.get(hid) {
            mutated.insert(hid.to_owned());
            if kind == "texture" {
                seen_tex.insert(hid.to_owned());
            }
        }
    };

    for ev in events {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        reg.record_event(kind, ev, &boot_usage);

        match kind {
            "destroyBuffer" | "destroyTexture" | "destroyQuerySet" | "destroyBlas"
            | "destroyTlas" => {
                if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                    if boot_kinds.contains_key(hid) {
                        mark_mutated(
                            hid,
                            &boot_kinds,
                            &mut mutated_bootstrap,
                            &mut seen_bootstrap_tex,
                        );
                        if steady_blocker.is_none() {
                            steady_blocker =
                                Some(format!("event {kind} destroys bootstrap resource {hid}"));
                        }
                    }
                }
            }
            "writeBuffer" | "initialData" | "clearBuffer" => {
                if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                    mark_mutated(
                        hid,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "writeTexture" | "copyExternalImageToTexture" => {
                if let Some(tid) = ev
                    .get("destination")
                    .and_then(|d| d.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    mark_mutated(
                        tid,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "copyBufferToBuffer" | "resolveQuerySet" => {
                if let Some(did) = ev.get("destinationHandleId").and_then(Value::as_str) {
                    mark_mutated(
                        did,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "copyBufferToTexture" => {
                if let Some(tid) = ev
                    .get("destination")
                    .and_then(|d| d.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    mark_mutated(
                        tid,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "copyTextureToBuffer" => {
                if let Some(sid) = ev
                    .get("source")
                    .and_then(|s| s.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    if boot_kinds.get(sid) == Some(&"texture") {
                        seen_bootstrap_tex.insert(sid.to_owned());
                    }
                }
                if let Some(bid) = ev
                    .get("destination")
                    .and_then(|d| d.get("bufferHandleId"))
                    .and_then(Value::as_str)
                {
                    mark_mutated(
                        bid,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "copyTextureToTexture" => {
                if let Some(sid) = ev
                    .get("source")
                    .and_then(|s| s.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    if boot_kinds.get(sid) == Some(&"texture") {
                        seen_bootstrap_tex.insert(sid.to_owned());
                    }
                }
                if let Some(tid) = ev
                    .get("destination")
                    .and_then(|d| d.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    mark_mutated(
                        tid,
                        &boot_kinds,
                        &mut mutated_bootstrap,
                        &mut seen_bootstrap_tex,
                    );
                }
            }
            "buildAccelerationStructures" => {
                if let Some(arr) = ev.get("blas").and_then(Value::as_array) {
                    for b in arr {
                        if let Some(bid) = b.get("blasHandleId").and_then(Value::as_str) {
                            mark_mutated(
                                bid,
                                &boot_kinds,
                                &mut mutated_bootstrap,
                                &mut seen_bootstrap_tex,
                            );
                        }
                    }
                }
                if let Some(arr) = ev.get("tlas").and_then(Value::as_array) {
                    for t in arr {
                        if let Some(tid) = t.get("tlasHandleId").and_then(Value::as_str) {
                            mark_mutated(
                                tid,
                                &boot_kinds,
                                &mut mutated_bootstrap,
                                &mut seen_bootstrap_tex,
                            );
                        }
                    }
                }
            }
            "beginRenderPass" => {
                let desc = ev.get("desc");
                let color_descs = desc
                    .and_then(|d| d.get("colorAttachments"))
                    .and_then(Value::as_array);
                if let Some(vids) = ev
                    .get("colorAttachmentViewHandleIds")
                    .and_then(Value::as_array)
                {
                    for (i, vid_val) in vids.iter().enumerate() {
                        if let Some(vid) = vid_val.as_str() {
                            if let Some(tid) = reg.view_to_texture.get(vid).cloned() {
                                if boot_kinds.get(tid.as_str()) == Some(&"texture") {
                                    let load_op = color_descs
                                        .and_then(|arr| arr.get(i))
                                        .and_then(|ca| ca.get("loadOp"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("load");
                                    if load_op == "clear"
                                        && !seen_bootstrap_tex.contains(&tid)
                                        && boot_single_subresource_tex.contains(tid.as_str())
                                    {
                                        clear_first_textures.insert(tid.clone());
                                    }
                                    mutated_bootstrap.insert(tid.clone());
                                    seen_bootstrap_tex.insert(tid);
                                }
                            }
                        }
                    }
                }
                if let Some(rids) = ev
                    .get("colorAttachmentResolveTargetHandleIds")
                    .and_then(Value::as_array)
                {
                    for rid_val in rids {
                        if let Some(rid) = rid_val.as_str() {
                            if let Some(tid) = reg.view_to_texture.get(rid).cloned() {
                                mark_mutated(
                                    &tid,
                                    &boot_kinds,
                                    &mut mutated_bootstrap,
                                    &mut seen_bootstrap_tex,
                                );
                            }
                        }
                    }
                }
                if let Some(dsa) = desc
                    .and_then(|d| d.get("depthStencilAttachment"))
                    .filter(|v| !v.is_null())
                {
                    if let Some(dvid) = ev.get("depthStencilViewHandleId").and_then(Value::as_str) {
                        if let Some(tid) = reg.view_to_texture.get(dvid).cloned() {
                            if boot_kinds.get(tid.as_str()) == Some(&"texture") {
                                let depth_ro = dsa
                                    .get("depthReadOnly")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                let has_depth_ops = dsa.get("depthLoadOp").is_some()
                                    || dsa.get("depthStoreOp").is_some();
                                let stencil_ro = dsa
                                    .get("stencilReadOnly")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                let has_stencil_ops = dsa.get("stencilLoadOp").is_some()
                                    || dsa.get("stencilStoreOp").is_some();
                                let writes_depth = has_depth_ops && !depth_ro;
                                let writes_stencil = has_stencil_ops && !stencil_ro;
                                if writes_depth || writes_stencil {
                                    let depth_clear = dsa
                                        .get("depthLoadOp")
                                        .and_then(Value::as_str)
                                        .unwrap_or("load")
                                        == "clear";
                                    let stencil_ok = !boot_tex_has_stencil.contains(tid.as_str())
                                        || dsa
                                            .get("stencilLoadOp")
                                            .and_then(Value::as_str)
                                            .unwrap_or("load")
                                            == "clear";
                                    if depth_clear
                                        && stencil_ok
                                        && !seen_bootstrap_tex.contains(&tid)
                                        && boot_single_subresource_tex.contains(tid.as_str())
                                    {
                                        clear_first_textures.insert(tid.clone());
                                    }
                                    mutated_bootstrap.insert(tid.clone());
                                }
                                seen_bootstrap_tex.insert(tid);
                            }
                        }
                    }
                }
            }
            "setBindGroup" => {
                if let Some(bg_id) = ev.get("bindGroupHandleId").and_then(Value::as_str) {
                    if let Some(all_res) = reg.bg_all_resources.get(bg_id) {
                        for rid in all_res {
                            if boot_kinds.get(rid.as_str()) == Some(&"texture") {
                                seen_bootstrap_tex.insert(rid.clone());
                            }
                        }
                    }
                    if let Some(writable) = reg.bg_writable_resources.get(bg_id) {
                        for rid in writable {
                            mark_mutated(
                                rid,
                                &boot_kinds,
                                &mut mutated_bootstrap,
                                &mut seen_bootstrap_tex,
                            );
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Build `retained_handles` for reload mode (all provably immutable bootstrap
    // handles + immutable event-created pipelines/shaders/layouts/samplers).
    let mut retained_handles: HashSet<String> = HashSet::new();
    for b in bootstrap {
        if mutated_bootstrap.contains(&b.handle_id) {
            continue;
        }
        let create_kind = b.create.get("kind").and_then(Value::as_str).unwrap_or("");
        if b.kind == "buffer" {
            let u = boot_usage.get(b.handle_id.as_str()).copied().unwrap_or(0);
            if (u & 0x03) == 0 {
                retained_handles.insert(b.handle_id.clone());
            }
        } else if b.kind == "texture"
            || create_kind == "createBlas"
            || is_immutable_create_kind(create_kind)
        {
            retained_handles.insert(b.handle_id.clone());
        }
    }
    // Retain immutable TLASes whose referenced BLASes are all retained.
    for b in bootstrap {
        if mutated_bootstrap.contains(&b.handle_id) {
            continue;
        }
        let create_kind = b.create.get("kind").and_then(Value::as_str).unwrap_or("");
        if create_kind == "createTlas" {
            let all_blas_retained = b
                .create
                .get("build")
                .and_then(|v| v.get("instances"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter().all(|inst| {
                        inst.get("blasHandleId")
                            .and_then(Value::as_str)
                            .is_some_and(|bid| retained_handles.contains(bid))
                    })
                })
                .unwrap_or(true);
            if all_blas_retained {
                retained_handles.insert(b.handle_id.clone());
            }
        }
    }
    // Retain bootstrap texture views whose source texture is retained.
    for b in bootstrap {
        if b.kind == "texture-view" && !mutated_bootstrap.contains(&b.handle_id) {
            if let Some(src) = b.create.get("sourceHandleId").and_then(Value::as_str) {
                if retained_handles.contains(src) {
                    retained_handles.insert(b.handle_id.clone());
                }
            }
        }
    }
    // Retain bootstrap bind groups whose layout and all referenced resources are retained.
    for b in bootstrap {
        let create_kind = b.create.get("kind").and_then(Value::as_str).unwrap_or("");
        if create_kind == "createBindGroup" && !mutated_bootstrap.contains(&b.handle_id) {
            let layout_ok = b
                .create
                .get("layoutHandleId")
                .and_then(Value::as_str)
                .is_some_and(|lid| retained_handles.contains(lid));
            if !layout_ok {
                continue;
            }
            let mut deps_ok = true;
            if let Some(rids) = b.create.get("resourceHandleIds").and_then(Value::as_array) {
                for rid in rids {
                    if let Some(s) = rid.as_str() {
                        if !s.is_empty() && !retained_handles.contains(s) {
                            deps_ok = false;
                            break;
                        }
                    }
                }
            }
            if deps_ok {
                if let Some(entries) = b.create.get("entries").and_then(Value::as_array) {
                    'entries: for item in entries {
                        if let Some(vids) = item.get("viewHandleIds").and_then(Value::as_array) {
                            for vid in vids {
                                if let Some(s) = vid.as_str() {
                                    if !retained_handles.contains(s) {
                                        deps_ok = false;
                                        break 'entries;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if deps_ok {
                retained_handles.insert(b.handle_id.clone());
            }
        }
    }

    // Event-created immutable shaders/pipelines/layouts/samplers.
    let mut destroyed_event_handles = HashSet::new();
    for ev in events {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind.starts_with("destroy") {
            if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                destroyed_event_handles.insert(hid.to_owned());
            }
        }
    }
    for ev in events {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        if is_immutable_create_kind(kind) {
            if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                if !destroyed_event_handles.contains(hid) {
                    retained_handles.insert(hid.to_owned());
                }
            }
        }
    }

    // Steady mode retains ALL bootstrap handles plus immutable event handles.
    let mut steady_retained_handles = retained_handles.clone();
    for b in bootstrap {
        steady_retained_handles.insert(b.handle_id.clone());
    }

    MutationAnalysis {
        retained_handles,
        steady_retained_handles,
        mutated_bootstrap_handles: mutated_bootstrap,
        clear_first_textures,
        steady_blocker,
    }
}

pub fn decode_tape(bytes: &[u8]) -> Result<DecodedTape, ReplayError> {
    if bytes.len() < TAPE_PREAMBLE_BYTES {
        return Err(ReplayError::tape_invalid(
            "tape buffer is shorter than 15-byte preamble",
        ));
    }
    if &bytes[0..TAPE_MAGIC.len()] != TAPE_MAGIC {
        return Err(ReplayError::tape_invalid(
            "invalid tape magic (expected RHITAPE)",
        ));
    }
    let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
    let payload_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
    let total_expected = TAPE_PREAMBLE_BYTES
        .checked_add(json_len)
        .and_then(|v| v.checked_add(payload_len))
        .ok_or_else(|| ReplayError::tape_invalid("tape header lengths overflow"))?;
    if total_expected != bytes.len() {
        return Err(ReplayError::tape_invalid(format!(
            "tape byte length {} does not match preamble total {}",
            bytes.len(),
            total_expected
        )));
    }

    let json_slice = &bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len];
    let payload_slice = &bytes[TAPE_PREAMBLE_BYTES + json_len..];
    let root: Value = serde_json::from_slice(json_slice)
        .map_err(|e| ReplayError::tape_invalid(format!("invalid JSON index: {e}")))?;

    let header = root
        .get("header")
        .and_then(Value::as_object)
        .ok_or_else(|| ReplayError::tape_invalid("missing header object"))?;
    let rhi_caps = header.get("rhiCaps").cloned().unwrap_or_else(|| json!({}));

    let blob_arr = root
        .get("blobs")
        .and_then(Value::as_array)
        .ok_or_else(|| ReplayError::tape_invalid("missing blobs array"))?;
    let mut blob_tasks: Vec<RawBlobTask<'_>> = Vec::with_capacity(blob_arr.len());
    let mut total_stored_bytes = 0usize;
    for entry in blob_arr {
        let hash = entry
            .get("hash")
            .and_then(Value::as_str)
            .ok_or_else(|| ReplayError::tape_invalid("blob entry missing hash"))?;
        let compression = entry
            .get("compression")
            .and_then(Value::as_str)
            .unwrap_or("none");
        let offset = entry
            .get("offset")
            .and_then(Value::as_u64)
            .ok_or_else(|| ReplayError::tape_invalid("blob entry missing offset"))?
            as usize;
        let length = entry
            .get("length")
            .and_then(Value::as_u64)
            .ok_or_else(|| ReplayError::tape_invalid("blob entry missing length"))?
            as usize;
        let end = offset
            .checked_add(length)
            .ok_or_else(|| ReplayError::tape_invalid("blob slice overflow"))?;
        if end > payload_slice.len() {
            return Err(ReplayError::tape_invalid(format!(
                "blob {hash} range [{offset}..{end}) exceeds payload length {}",
                payload_slice.len()
            )));
        }
        total_stored_bytes = total_stored_bytes.saturating_add(length);
        blob_tasks.push(RawBlobTask {
            hash,
            compression,
            expected_digest: entry.get("digest").and_then(Value::as_str),
            stored: &payload_slice[offset..end],
        });
    }

    let mut blobs = HashMap::with_capacity(blob_tasks.len());
    if blob_tasks.len() >= 2 && total_stored_bytes >= PARALLEL_DECODE_THRESHOLD_BYTES {
        let max_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(blob_tasks.len());
        if max_threads <= 1 {
            for task in &blob_tasks {
                let (h, raw) = decode_single_blob(task)?;
                blobs.insert(h, raw);
            }
        } else {
            use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
            type DecodedBlobBatch = Vec<(String, Vec<u8>)>;
            let next_idx = AtomicUsize::new(0);
            let failed = AtomicBool::new(false);
            let batches: Vec<Result<DecodedBlobBatch, ReplayError>> = std::thread::scope(|scope| {
                let handles: Vec<_> = (0..max_threads)
                    .map(|_| {
                        let tasks_ref = &blob_tasks;
                        let next_ref = &next_idx;
                        let failed_ref = &failed;
                        scope.spawn(move || {
                            let mut local = Vec::new();
                            loop {
                                if failed_ref.load(Ordering::Relaxed) {
                                    break;
                                }
                                let i = next_ref.fetch_add(1, Ordering::Relaxed);
                                if i >= tasks_ref.len() {
                                    break;
                                }
                                match decode_single_blob(&tasks_ref[i]) {
                                    Ok(pair) => local.push(pair),
                                    Err(e) => {
                                        failed_ref.store(true, Ordering::Relaxed);
                                        return Err(e);
                                    }
                                }
                            }
                            Ok(local)
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().expect("blob decoder worker panicked"))
                    .collect()
            });
            for batch in batches {
                for (h, raw) in batch? {
                    blobs.insert(h, raw);
                }
            }
        }
    } else {
        for task in &blob_tasks {
            let (h, raw) = decode_single_blob(task)?;
            blobs.insert(h, raw);
        }
    }

    let bootstrap_arr = root
        .get("bootstrap")
        .and_then(Value::as_array)
        .ok_or_else(|| ReplayError::tape_invalid("missing bootstrap array"))?;
    let mut bootstrap = Vec::with_capacity(bootstrap_arr.len());
    for item in bootstrap_arr {
        let handle_id = item
            .get("handleId")
            .and_then(Value::as_str)
            .ok_or_else(|| ReplayError::tape_invalid("bootstrap entry missing handleId"))?
            .to_owned();
        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let create = item
            .get("create")
            .cloned()
            .ok_or_else(|| ReplayError::tape_invalid("bootstrap entry missing create"))?;
        let mut initial_data = Vec::new();
        if let Some(slices) = item.get("initialData").and_then(Value::as_array) {
            for s in slices {
                let hash = s
                    .get("hash")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ReplayError::tape_invalid("initialData slice missing hash"))?
                    .to_owned();
                let byte_offset = s.get("byteOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let byte_length = s.get("byteLength").and_then(Value::as_u64).ok_or_else(|| {
                    ReplayError::tape_invalid("initialData slice missing byteLength")
                })? as usize;
                initial_data.push(InitialDataSlice {
                    hash,
                    byte_offset,
                    byte_length,
                });
            }
        }
        let seed = if let Some(seed_val) = item.get("seed") {
            let valid_tag = matches!(seed_val.as_str(), Some("omitted" | "written"));
            if !valid_tag || !initial_data.is_empty() {
                return Err(ReplayError::tape_invalid(format!(
                    "bootstrap {handle_id} seed must be 'omitted' or 'written' with no initialData"
                )));
            }
            seed_val.as_str().map(ToOwned::to_owned)
        } else {
            None
        };
        bootstrap.push(BootstrapEntry {
            handle_id,
            kind,
            create,
            initial_data,
            seed,
        });
    }

    let events = root
        .get("events")
        .and_then(Value::as_array)
        .ok_or_else(|| ReplayError::tape_invalid("missing events array"))?
        .clone();

    let uses_acceleration_structures =
        bootstrap.iter().any(|b| event_uses_as(&b.create)) || events.iter().any(event_uses_as);

    // Build structural pass & work index matching `packages/rhi-debug/src/protocol/tape-index.ts`.
    let mut passes: Vec<TapePassEntry> = Vec::new();
    let mut open_pass_by_handle: HashMap<String, usize> = HashMap::new();
    let mut works: Vec<TapeWorkEntry> = Vec::new();

    for (event_index, ev) in events.iter().enumerate() {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        match kind {
            "beginRenderPass" | "beginComputePass" => {
                let pass_index = passes.len();
                let pass_kind = if kind == "beginRenderPass" {
                    PassKind::Render
                } else {
                    PassKind::Compute
                };
                let cmd_handle_id = ev
                    .get("cmdHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let pass_handle_id = ev
                    .get("passHandleId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let label = ev
                    .get("desc")
                    .and_then(|d| d.get("label"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                open_pass_by_handle.insert(pass_handle_id.clone(), pass_index);
                passes.push(TapePassEntry {
                    pass_index,
                    kind: pass_kind,
                    label,
                    cmd_handle_id,
                    pass_handle_id,
                    begin_event_index: event_index,
                    end_event_index: None,
                    work_indices: Vec::new(),
                });
            }
            "endRenderPass" | "endComputePass" => {
                if let Some(pass_handle_id) = ev.get("passHandleId").and_then(Value::as_str) {
                    if let Some(pass_index) = open_pass_by_handle.remove(pass_handle_id) {
                        passes[pass_index].end_event_index = Some(event_index);
                    }
                }
            }
            _ if is_work_kind(kind) => {
                let pass_handle_id = ev.get("passHandleId").and_then(Value::as_str).unwrap_or("");
                if let Some(&pass_index) = open_pass_by_handle.get(pass_handle_id) {
                    let work_index = works.len();
                    passes[pass_index].work_indices.push(work_index);
                    works.push(TapeWorkEntry {
                        work_index,
                        event_index,
                        pass_index,
                        kind: kind.to_owned(),
                    });
                }
            }
            _ => {}
        }
    }

    let analysis = analyze_mutations(&bootstrap, &events);

    Ok(DecodedTape {
        rhi_caps,
        bootstrap,
        events,
        blobs,
        works,
        passes,
        uses_acceleration_structures,
        retained_handles: analysis.retained_handles,
        steady_retained_handles: analysis.steady_retained_handles,
        mutated_bootstrap_handles: analysis.mutated_bootstrap_handles,
        clear_first_textures: analysis.clear_first_textures,
        steady_blocker: analysis.steady_blocker,
    })
}

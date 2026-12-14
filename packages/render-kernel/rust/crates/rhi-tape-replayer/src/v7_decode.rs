//! `.rhitape` v7 binary container decoder, blob pool inflator, and structural tape index.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::ops::Deref;

use flate2::read::GzDecoder;
use forgeax_rhi_tape_recorder::sha256::sha256_prefixed;
use forgeax_rhi_tape_recorder::v7_codec::{TAPE_FORMAT_VERSION, TAPE_MAGIC};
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
    pub found_version: Option<u32>,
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
            found_version: None,
        }))
    }

    pub fn version_unsupported(found_version: u32) -> Self {
        Self(Box::new(ReplayErrorInner {
            code: "tape-version-unsupported",
            stage: "decode",
            cause: format!("unsupported tape format version {found_version}, expected 7"),
            event_index: None,
            kind: None,
            requested: None,
            available: None,
            found_version: Some(found_version),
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
            found_version: None,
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
            found_version: None,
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
            found_version: None,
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
            found_version: None,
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
            found_version: None,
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
            "foundVersion": self.found_version,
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

fn is_mutating_kind(kind: &str) -> bool {
    matches!(
        kind,
        "writeBuffer"
            | "writeTexture"
            | "copyExternalImageToTexture"
            | "destroyBuffer"
            | "destroyTexture"
            | "destroyQuerySet"
            | "destroyBlas"
            | "destroyTlas"
            | "buildAccelerationStructures"
    ) || is_command_closure_kind(kind)
}

fn collect_json_strings(val: &Value, into: &mut HashSet<String>) {
    match val {
        Value::String(s) => {
            into.insert(s.clone());
        }
        Value::Array(arr) => {
            for item in arr {
                collect_json_strings(item, into);
            }
        }
        Value::Object(map) => {
            for item in map.values() {
                collect_json_strings(item, into);
            }
        }
        _ => {}
    }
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

pub fn decode_v7_tape(bytes: &[u8]) -> Result<DecodedTape, ReplayError> {
    if bytes.len() < 19 {
        return Err(ReplayError::tape_invalid(
            "tape buffer is shorter than 19-byte v7 preamble",
        ));
    }
    if &bytes[0..7] != TAPE_MAGIC {
        return Err(ReplayError::tape_invalid(
            "invalid tape magic (expected RHITAPE)",
        ));
    }
    let version = u32::from_le_bytes(bytes[7..11].try_into().unwrap());
    if version != TAPE_FORMAT_VERSION {
        return Err(ReplayError::version_unsupported(version));
    }
    let json_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
    let payload_len = u32::from_le_bytes(bytes[15..19].try_into().unwrap()) as usize;
    let total_expected = 19usize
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

    let json_slice = &bytes[19..19 + json_len];
    let payload_slice = &bytes[19 + json_len..];
    let root: Value = serde_json::from_slice(json_slice)
        .map_err(|e| ReplayError::tape_invalid(format!("invalid v7 JSON index: {e}")))?;

    let header = root
        .get("header")
        .ok_or_else(|| ReplayError::tape_invalid("missing header object"))?;
    let header_ver = header
        .get("formatVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| ReplayError::tape_invalid("missing header.formatVersion"))?
        as u32;
    if header_ver != TAPE_FORMAT_VERSION {
        return Err(ReplayError::version_unsupported(header_ver));
    }
    let rhi_caps = header.get("rhiCaps").cloned().unwrap_or_else(|| json!({}));

    let blob_arr = root
        .get("blobs")
        .and_then(Value::as_array)
        .ok_or_else(|| ReplayError::tape_invalid("missing blobs array"))?;
    let mut blobs = HashMap::with_capacity(blob_arr.len());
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
        let stored = &payload_slice[offset..end];
        if let Some(expected_digest) = entry.get("digest").and_then(Value::as_str) {
            let actual_digest = sha256_prefixed(stored);
            if actual_digest != expected_digest {
                return Err(ReplayError::tape_invalid(format!(
                    "blob {hash} stored digest mismatch: expected {expected_digest}, got {actual_digest}"
                )));
            }
        }
        let raw = match compression {
            "none" => stored.to_vec(),
            "gzip" => {
                let mut decoder = GzDecoder::new(stored);
                let mut inflated = Vec::new();
                decoder.read_to_end(&mut inflated).map_err(|e| {
                    ReplayError::tape_invalid(format!("gzip decode failed for {hash}: {e}"))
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
        if raw_hash != hash {
            return Err(ReplayError::tape_invalid(format!(
                "blob content hash mismatch: expected {hash}, got {raw_hash}"
            )));
        }
        blobs.insert(hash.to_owned(), raw);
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
        bootstrap.push(BootstrapEntry {
            handle_id,
            kind,
            create,
            initial_data,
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

    // Derive retained immutable bootstrap & event handles across replays.
    let mut touched = HashSet::new();
    for ev in &events {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        if is_mutating_kind(kind) {
            collect_json_strings(ev, &mut touched);
        }
    }
    let mut retained_handles = HashSet::new();
    let mut retained_textures = HashSet::new();
    for b in &bootstrap {
        if touched.contains(&b.handle_id) {
            continue;
        }
        let create_kind = b.create.get("kind").and_then(Value::as_str).unwrap_or("");
        let desc = b.create.get("desc");
        let usage = desc
            .and_then(|d| d.get("usage"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if b.kind == "buffer" {
            if (usage & (0x01 | 0x02 | 0x80 | 0x200)) == 0 {
                retained_handles.insert(b.handle_id.clone());
            }
        } else if b.kind == "texture" {
            let fmt = desc
                .and_then(|d| d.get("format"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if (usage & (0x08 | 0x10)) == 0
                && !fmt.starts_with("depth")
                && !fmt.starts_with("stencil")
            {
                retained_handles.insert(b.handle_id.clone());
                retained_textures.insert(b.handle_id.clone());
            }
        } else if is_immutable_create_kind(create_kind) {
            retained_handles.insert(b.handle_id.clone());
        }
    }
    for b in &bootstrap {
        if b.kind == "texture-view" && !touched.contains(&b.handle_id) {
            if let Some(src) = b.create.get("sourceHandleId").and_then(Value::as_str) {
                if retained_textures.contains(src) {
                    retained_handles.insert(b.handle_id.clone());
                }
            }
        }
    }
    for ev in &events {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        if is_immutable_create_kind(kind) {
            if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                if !touched.contains(hid) {
                    retained_handles.insert(hid.to_owned());
                }
            }
        }
    }

    Ok(DecodedTape {
        rhi_caps,
        bootstrap,
        events,
        blobs,
        works,
        passes,
        uses_acceleration_structures,
        retained_handles,
    })
}

//! `.rhitape` binary container encoder and content-addressed blob pool.
//! Mirrors `packages/rhi-debug/src/protocol/codec.ts` byte-for-byte:
//! - 15-byte preamble: `"RHITAPE"` (7 B) + `u32 LE` jsonLen + `u32 LE` payloadLen
//! - Canonical UTF-8 JSON index
//! - Contiguous blob payload bytes (`none` or `gzip`)

use std::collections::{HashMap, HashSet};
use std::io::Write;

use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::canonical_json::canonical_json;
use crate::sha256::sha256_prefixed;

pub const TAPE_MAGIC: &[u8; 7] = b"RHITAPE";
pub const TAPE_PREAMBLE_BYTES: usize = TAPE_MAGIC.len() + 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TapeCompressionMode {
    #[default]
    Auto,
    None,
    Gzip,
}

#[derive(Debug, Default)]
pub struct BlobPool {
    ordered: Vec<(String, Vec<u8>)>,
    by_hash: HashMap<String, usize>,
}

impl BlobPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.ordered.clear();
        self.by_hash.clear();
    }

    pub fn insert(&mut self, bytes: Vec<u8>) -> String {
        let hash = sha256_prefixed(&bytes);
        if !self.by_hash.contains_key(&hash) {
            let idx = self.ordered.len();
            self.by_hash.insert(hash.clone(), idx);
            self.ordered.push((hash.clone(), bytes));
        }
        hash
    }

    pub fn insert_slice(&mut self, bytes: &[u8]) -> String {
        let hash = sha256_prefixed(bytes);
        if !self.by_hash.contains_key(&hash) {
            let idx = self.ordered.len();
            self.by_hash.insert(hash.clone(), idx);
            self.ordered.push((hash.clone(), bytes.to_vec()));
        }
        hash
    }

    pub fn byte_len(&self, hash: &str) -> Option<usize> {
        let &idx = self.by_hash.get(hash)?;
        Some(self.ordered[idx].1.len())
    }
}

/// Blobs at or above 1 MiB use fast gzip (level 1) so multi-hundred-MiB Surface Cache /
/// PBR texture captures encode in seconds instead of tens of seconds while still achieving
/// >90% compression on sparse atlases. Smaller blobs use default gzip (level 6).
const FAST_GZIP_THRESHOLD_BYTES: usize = 1024 * 1024;

#[inline]
fn gzip_level_for_len(len: usize) -> Compression {
    if len >= FAST_GZIP_THRESHOLD_BYTES {
        Compression::fast()
    } else {
        Compression::default()
    }
}

fn encode_blob_payload(raw: &[u8], mode: TapeCompressionMode) -> (&'static str, Vec<u8>) {
    match mode {
        TapeCompressionMode::None => ("none", raw.to_vec()),
        TapeCompressionMode::Gzip => {
            let mut enc = GzEncoder::new(Vec::new(), gzip_level_for_len(raw.len()));
            if enc.write_all(raw).is_ok() {
                if let Ok(compressed) = enc.finish() {
                    return ("gzip", compressed);
                }
            }
            ("none", raw.to_vec())
        }
        TapeCompressionMode::Auto => {
            let min_savings = 32usize.max(raw.len().div_ceil(100));
            if raw.len() <= min_savings {
                return ("none", raw.to_vec());
            }
            let mut enc = GzEncoder::new(Vec::new(), gzip_level_for_len(raw.len()));
            if enc.write_all(raw).is_ok() {
                if let Ok(compressed) = enc.finish() {
                    if compressed.len() + min_savings < raw.len() {
                        return ("gzip", compressed);
                    }
                }
            }
            ("none", raw.to_vec())
        }
    }
}

pub fn encode_tape(
    rhi_caps: &Value,
    bootstrap: &[Value],
    events: &[Value],
    blob_pool: &BlobPool,
    referenced_hashes: &HashSet<String>,
    compression: TapeCompressionMode,
) -> Result<Vec<u8>, String> {
    let mut blob_entries = Vec::new();
    let mut payload_chunks: Vec<Vec<u8>> = Vec::new();
    let mut payload_offset: usize = 0;

    for (hash, raw) in &blob_pool.ordered {
        if !referenced_hashes.contains(hash) {
            continue;
        }
        let (comp_str, stored) = encode_blob_payload(raw, compression);
        let digest = if comp_str == "none" {
            hash.clone()
        } else {
            sha256_prefixed(&stored)
        };
        let len = stored.len();
        blob_entries.push(json!({
            "compression": comp_str,
            "digest": digest,
            "hash": hash,
            "length": len,
            "offset": payload_offset,
        }));
        payload_offset = payload_offset
            .checked_add(len)
            .ok_or_else(|| "rhitape blob payload exceeds usize".to_owned())?;
        payload_chunks.push(stored);
    }

    if payload_offset > u32::MAX as usize {
        return Err(format!(
            "rhitape payload size ({payload_offset} bytes) exceeds 4 GiB u32 container header limit"
        ));
    }

    let index_val = json!({
        "blobs": blob_entries,
        "bootstrap": bootstrap,
        "events": events,
        "header": {
            "blobCount": blob_entries.len(),
            "eventCount": events.len(),
            "rhiCaps": rhi_caps,
        }
    });

    let index_json = canonical_json(&index_val);
    let json_bytes = index_json.as_bytes();
    if json_bytes.len() > u32::MAX as usize {
        return Err(format!(
            "rhitape JSON index ({} bytes) exceeds u32 header limit",
            json_bytes.len()
        ));
    }

    let total_len = TAPE_PREAMBLE_BYTES + json_bytes.len() + payload_offset;
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(TAPE_MAGIC);
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payload_offset as u32).to_le_bytes());
    out.extend_from_slice(json_bytes);
    for chunk in payload_chunks {
        out.extend_from_slice(&chunk);
    }
    debug_assert_eq!(out.len(), total_len);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use serde_json::{json, Value};

    use super::{encode_tape, BlobPool, TapeCompressionMode, TAPE_MAGIC, TAPE_PREAMBLE_BYTES};

    #[test]
    fn encodes_valid_preamble_and_deduplicates_blobs() {
        let mut pool = BlobPool::new();
        let h1 = pool.insert(vec![42u8; 4096]);
        let h2 = pool.insert(vec![42u8; 4096]);
        assert_eq!(h1, h2);

        let mut kept = HashSet::new();
        kept.insert(h1.clone());

        let caps = json!({
            "canvasColorSpace": "srgb",
            "canvasFormat": "bgra8unorm",
            "firstInstanceIndirect": true,
            "float32Filterable": true,
            "rg11b10ufloatRenderable": true,
            "rgba16floatRenderable": true,
            "rgba16floatStorage": true,
            "rgba32floatRenderable": true,
            "rgba32floatStorage": true,
            "storageBuffer": true,
            "textureCompressionAstc": false,
            "textureCompressionBc": true,
            "textureCompressionEtc2": false,
            "timestampQuery": true
        });
        let events = vec![json!({ "kind": "frameMark", "frameIdx": 0 })];
        let bytes = encode_tape(&caps, &[], &events, &pool, &kept, TapeCompressionMode::Auto)
            .expect("encode tape");

        assert_eq!(&bytes[0..7], TAPE_MAGIC);
        let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
        let payload_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
        assert_eq!(TAPE_PREAMBLE_BYTES + json_len + payload_len, bytes.len());
        assert!(payload_len < 4096, "repetitive 4 KiB blob should auto-gzip");

        let parsed: Value =
            serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len])
                .expect("valid json");
        assert!(parsed["header"].get("formatVersion").is_none());
        assert_eq!(parsed["header"]["blobCount"], 1);
        assert_eq!(parsed["blobs"][0]["compression"], "gzip");
        assert_eq!(parsed["blobs"][0]["hash"], h1);
    }
}

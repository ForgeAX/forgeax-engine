//! Stateless thread-safe native Meshopt vertex/index/filter decoder.
//! Mirrors `EXT_meshopt_compression` and Three.js `MeshoptDecoder`.

const MAX_MESHOPT_OUTPUT_BYTES: usize = 256 * 1024 * 1024;

#[cfg(forgeax_has_meshopt)]
extern "C" {
    fn forgeax_meshopt_decode(
        mode: u32,
        filter: u32,
        count: usize,
        stride: usize,
        src: *const u8,
        src_len: usize,
        dst: *mut u8,
        dst_len: usize,
    ) -> i32;
}

fn parse_mode(mode: &str) -> Result<u32, String> {
    match mode.trim().to_ascii_uppercase().as_str() {
        "ATTRIBUTES" | "VERTEX" => Ok(0),
        "TRIANGLES" | "INDEX" => Ok(1),
        "INDICES" | "SEQUENCE" => Ok(2),
        other => Err(format!("meshopt-unsupported-mode: {other}")),
    }
}

fn parse_filter(filter: &str) -> Result<u32, String> {
    match filter.trim().to_ascii_uppercase().as_str() {
        "" | "NONE" => Ok(0),
        "OCTAHEDRAL" => Ok(1),
        "QUATERNION" => Ok(2),
        "EXPONENTIAL" => Ok(3),
        other => Err(format!("meshopt-unsupported-filter: {other}")),
    }
}

/// Decodes a Meshopt-compressed vertex/index buffer and applies optional post-filter.
pub fn decode_meshopt_buffer(
    count: u32,
    stride: u32,
    source: &[u8],
    mode: &str,
    filter: &str,
) -> Result<Vec<u8>, String> {
    let mode_id = parse_mode(mode)?;
    let filter_id = parse_filter(filter)?;
    if count == 0 || stride == 0 {
        return Ok(Vec::new());
    }
    let out_len = (count as usize)
        .checked_mul(stride as usize)
        .ok_or_else(|| "meshopt-decode-failed: count * stride overflow".to_owned())?;
    if out_len > MAX_MESHOPT_OUTPUT_BYTES {
        return Err(format!(
            "meshopt-decode-failed: output {out_len} exceeds limit {MAX_MESHOPT_OUTPUT_BYTES}"
        ));
    }
    if source.is_empty() {
        return Err("meshopt-decode-failed: empty source buffer".to_owned());
    }

    #[cfg(forgeax_has_meshopt)]
    {
        let mut out = vec![0u8; out_len];
        let rc = unsafe {
            forgeax_meshopt_decode(
                mode_id,
                filter_id,
                count as usize,
                stride as usize,
                source.as_ptr(),
                source.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        if rc != 0 {
            return Err(format!(
                "meshopt-decode-failed: rc={rc} mode={mode} filter={filter} count={count} stride={stride}"
            ));
        }
        Ok(out)
    }

    #[cfg(not(forgeax_has_meshopt))]
    {
        let _ = (mode_id, filter_id, source, out_len);
        Err("meshopt-not-compiled: run `node packages/codec/scripts/fetch-meshopt.mjs` before building native codec".to_owned())
    }
}

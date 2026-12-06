//! Procedural PBR surface texture generation RPC (`"surface.generate_pbr"`) for runtime
//! procedural assets over `forgeax-modeling-kernel::surface`.

use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::surface::{
    gen_brick, gen_brushed, gen_perlin_fbm, gen_wood, gen_worley, height_to_normal, ImageBuffer,
    WorleyMode,
};

use crate::wire::{BinReader, BinWriter, FXM1_VERSION, FXR1_MAGIC};

pub const BLOB_RGBA8_ALBEDO: u32 = 10;
pub const BLOB_RGBA8_NORMAL: u32 = 11;
pub const BLOB_RGBA8_ROUGHNESS: u32 = 12;
pub const BLOB_RGBA8_METALLIC: u32 = 13;

pub const GEN_FBM: u8 = 0;
pub const GEN_BRICK: u8 = 1;
pub const GEN_WOOD: u8 = 2;
pub const GEN_WORLEY: u8 = 3;
pub const GEN_BRUSHED: u8 = 4;

fn float_to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
}

fn image_to_rgba8(img: &ImageBuffer) -> Vec<u8> {
    let n_px = (img.width as usize) * (img.height as usize);
    let ch = img.channels as usize;
    let mut out = Vec::with_capacity(n_px * 4);
    for i in 0..n_px {
        let base = i * ch;
        match ch {
            1 => {
                let v = float_to_u8(img.data[base]);
                out.extend_from_slice(&[v, v, v, 255]);
            }
            3 => {
                out.push(float_to_u8(img.data[base]));
                out.push(float_to_u8(img.data[base + 1]));
                out.push(float_to_u8(img.data[base + 2]));
                out.push(255);
            }
            _ => {
                out.push(float_to_u8(img.data[base]));
                out.push(float_to_u8(img.data[base + 1]));
                out.push(float_to_u8(img.data[base + 2]));
                out.push(float_to_u8(img.data[base + 3]));
            }
        }
    }
    out
}

/// Generate a procedural PBR texture set (albedo + normal + roughness + metallic RGBA8) in one call.
///
/// Binary payload:
/// `[width: u32, height: u32, generator: u8, seed: u32, scale: f64, octaves: u32,
///   base_rgb: 3*f64, accent_rgb: 3*f64, roughness_min: f64, roughness_max: f64,
///   metallic: f64, normal_strength: f64]`
///
/// Returns an `FXR1` receipt containing 4 RGBA8 blobs (`BLOB_RGBA8_ALBEDO`, `BLOB_RGBA8_NORMAL`,
/// `BLOB_RGBA8_ROUGHNESS`, `BLOB_RGBA8_METALLIC`).
pub fn exec_surface_generate_pbr(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let width = r.read_u32()?;
    let height = r.read_u32()?;
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err(KernelError::invalid_value(
            "dimensions",
            "surface dimensions must be in 1..=4096",
        ));
    }
    let generator = r.read_u8()?;
    let seed = r.read_u32()?;
    let scale = r.read_f64()? as f32;
    let octaves = r.read_u32()?.clamp(1, 12);
    let base_rgb = r.read_vec3()?;
    let accent_rgb = r.read_vec3()?;
    let rough_min = r.read_f64()? as f32;
    let rough_max = r.read_f64()? as f32;
    let metallic = r.read_f64()? as f32;
    let normal_strength = r.read_f64()? as f32;

    let sc = (scale.max(1.0) as u32).max(1);
    let height_img = match generator {
        GEN_FBM => gen_perlin_fbm(width, height, sc, sc, octaves, 0.5, seed)?,
        GEN_BRICK => gen_brick(width, height, sc, (sc * 2).max(1), 0.05, 0.03, 0.25, seed)?,
        GEN_WOOD => gen_wood(width, height, scale.max(1.0), 0.3, seed)?,
        GEN_WORLEY => gen_worley(width, height, sc, sc, 0.85, WorleyMode::F1, seed)?,
        GEN_BRUSHED => gen_brushed(width, height, sc, (sc * 8).max(1), seed)?,
        _ => {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "generator",
                format!("unknown procedural generator {generator}"),
            ));
        }
    };

    let normal_img = height_to_normal(&height_img, normal_strength)?;
    let n_px = (width as usize) * (height as usize);
    let h_ch = height_img.channels as usize;

    let mut albedo = Vec::with_capacity(n_px * 4);
    let mut roughness = Vec::with_capacity(n_px * 4);
    let mut metal_buf = Vec::with_capacity(n_px * 4);
    let metal_byte = float_to_u8(metallic);

    for i in 0..n_px {
        let h = height_img.data[i * h_ch].clamp(0.0, 1.0);
        let r_ch = (base_rgb[0] as f32) * (1.0 - h) + (accent_rgb[0] as f32) * h;
        let g_ch = (base_rgb[1] as f32) * (1.0 - h) + (accent_rgb[1] as f32) * h;
        let b_ch = (base_rgb[2] as f32) * (1.0 - h) + (accent_rgb[2] as f32) * h;
        albedo.push(float_to_u8(r_ch));
        albedo.push(float_to_u8(g_ch));
        albedo.push(float_to_u8(b_ch));
        albedo.push(255);

        let rough_byte = float_to_u8(rough_min + (rough_max - rough_min) * (1.0 - h));
        roughness.push(rough_byte);
        roughness.push(rough_byte);
        roughness.push(rough_byte);
        roughness.push(255);

        metal_buf.push(metal_byte);
        metal_buf.push(metal_byte);
        metal_buf.push(metal_byte);
        metal_buf.push(255);
    }
    let normal = image_to_rgba8(&normal_img);

    let blobs = [
        (BLOB_RGBA8_ALBEDO, albedo),
        (BLOB_RGBA8_NORMAL, normal),
        (BLOB_RGBA8_ROUGHNESS, roughness),
        (BLOB_RGBA8_METALLIC, metal_buf),
    ];
    let total: usize = 28 + blobs.iter().map(|(_, b)| 8 + b.len()).sum::<usize>();
    let mut w = BinWriter::with_capacity(total);
    w.push_u32(FXR1_MAGIC);
    w.push_u32(FXM1_VERSION);
    w.push_u64(0);
    w.push_u32(width);
    w.push_u32(height);
    w.push_u32(blobs.len() as u32);
    for (kind, bytes) in blobs {
        w.push_u32(kind);
        w.push_u32(bytes.len() as u32);
        w.push_bytes(&bytes);
    }
    Ok(w.finish())
}

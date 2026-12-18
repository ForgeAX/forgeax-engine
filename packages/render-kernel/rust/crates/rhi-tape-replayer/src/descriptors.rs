//! Bijective WebGPU `.rhitape` v7 JSON -> `wgpu` v30 descriptor lowering.

use std::num::NonZeroU64;

use serde_json::Value;

use crate::decode::ReplayError;

pub fn parse_texture_format(name: &str) -> Option<wgpu::TextureFormat> {
    use wgpu::{AstcBlock as B, AstcChannel as C, TextureFormat as F};
    Some(match name {
        "r8unorm" => F::R8Unorm,
        "r8snorm" => F::R8Snorm,
        "r8uint" => F::R8Uint,
        "r8sint" => F::R8Sint,
        "r16uint" => F::R16Uint,
        "r16sint" => F::R16Sint,
        "r16unorm" => F::R16Unorm,
        "r16snorm" => F::R16Snorm,
        "r16float" => F::R16Float,
        "rg8unorm" => F::Rg8Unorm,
        "rg8snorm" => F::Rg8Snorm,
        "rg8uint" => F::Rg8Uint,
        "rg8sint" => F::Rg8Sint,
        "r32uint" => F::R32Uint,
        "r32sint" => F::R32Sint,
        "r32float" => F::R32Float,
        "rg16uint" => F::Rg16Uint,
        "rg16sint" => F::Rg16Sint,
        "rg16unorm" => F::Rg16Unorm,
        "rg16snorm" => F::Rg16Snorm,
        "rg16float" => F::Rg16Float,
        "rgba8unorm" => F::Rgba8Unorm,
        "rgba8unorm-srgb" => F::Rgba8UnormSrgb,
        "rgba8snorm" => F::Rgba8Snorm,
        "rgba8uint" => F::Rgba8Uint,
        "rgba8sint" => F::Rgba8Sint,
        "bgra8unorm" => F::Bgra8Unorm,
        "bgra8unorm-srgb" => F::Bgra8UnormSrgb,
        "rgb9e5ufloat" => F::Rgb9e5Ufloat,
        "rgb10a2uint" => F::Rgb10a2Uint,
        "rgb10a2unorm" => F::Rgb10a2Unorm,
        "rg11b10ufloat" => F::Rg11b10Ufloat,
        "rg32uint" => F::Rg32Uint,
        "rg32sint" => F::Rg32Sint,
        "rg32float" => F::Rg32Float,
        "rgba16uint" => F::Rgba16Uint,
        "rgba16sint" => F::Rgba16Sint,
        "rgba16unorm" => F::Rgba16Unorm,
        "rgba16snorm" => F::Rgba16Snorm,
        "rgba16float" => F::Rgba16Float,
        "rgba32uint" => F::Rgba32Uint,
        "rgba32sint" => F::Rgba32Sint,
        "rgba32float" => F::Rgba32Float,
        "stencil8" => F::Stencil8,
        "depth16unorm" => F::Depth16Unorm,
        "depth24plus" => F::Depth24Plus,
        "depth24plus-stencil8" => F::Depth24PlusStencil8,
        "depth32float" => F::Depth32Float,
        "depth32float-stencil8" => F::Depth32FloatStencil8,
        "bc1-rgba-unorm" => F::Bc1RgbaUnorm,
        "bc1-rgba-unorm-srgb" => F::Bc1RgbaUnormSrgb,
        "bc2-rgba-unorm" => F::Bc2RgbaUnorm,
        "bc2-rgba-unorm-srgb" => F::Bc2RgbaUnormSrgb,
        "bc3-rgba-unorm" => F::Bc3RgbaUnorm,
        "bc3-rgba-unorm-srgb" => F::Bc3RgbaUnormSrgb,
        "bc4-r-unorm" => F::Bc4RUnorm,
        "bc4-r-snorm" => F::Bc4RSnorm,
        "bc5-rg-unorm" => F::Bc5RgUnorm,
        "bc5-rg-snorm" => F::Bc5RgSnorm,
        "bc6h-rgb-ufloat" => F::Bc6hRgbUfloat,
        "bc6h-rgb-float" => F::Bc6hRgbFloat,
        "bc7-rgba-unorm" => F::Bc7RgbaUnorm,
        "bc7-rgba-unorm-srgb" => F::Bc7RgbaUnormSrgb,
        "etc2-rgb8unorm" => F::Etc2Rgb8Unorm,
        "etc2-rgb8unorm-srgb" => F::Etc2Rgb8UnormSrgb,
        "etc2-rgb8a1unorm" => F::Etc2Rgb8A1Unorm,
        "etc2-rgb8a1unorm-srgb" => F::Etc2Rgb8A1UnormSrgb,
        "etc2-rgba8unorm" => F::Etc2Rgba8Unorm,
        "etc2-rgba8unorm-srgb" => F::Etc2Rgba8UnormSrgb,
        "eac-r11unorm" => F::EacR11Unorm,
        "eac-r11snorm" => F::EacR11Snorm,
        "eac-rg11unorm" => F::EacRg11Unorm,
        "eac-rg11snorm" => F::EacRg11Snorm,
        "astc-4x4-unorm" => F::Astc {
            block: B::B4x4,
            channel: C::Unorm,
        },
        "astc-4x4-unorm-srgb" => F::Astc {
            block: B::B4x4,
            channel: C::UnormSrgb,
        },
        "astc-5x4-unorm" => F::Astc {
            block: B::B5x4,
            channel: C::Unorm,
        },
        "astc-5x4-unorm-srgb" => F::Astc {
            block: B::B5x4,
            channel: C::UnormSrgb,
        },
        "astc-5x5-unorm" => F::Astc {
            block: B::B5x5,
            channel: C::Unorm,
        },
        "astc-5x5-unorm-srgb" => F::Astc {
            block: B::B5x5,
            channel: C::UnormSrgb,
        },
        "astc-6x5-unorm" => F::Astc {
            block: B::B6x5,
            channel: C::Unorm,
        },
        "astc-6x5-unorm-srgb" => F::Astc {
            block: B::B6x5,
            channel: C::UnormSrgb,
        },
        "astc-6x6-unorm" => F::Astc {
            block: B::B6x6,
            channel: C::Unorm,
        },
        "astc-6x6-unorm-srgb" => F::Astc {
            block: B::B6x6,
            channel: C::UnormSrgb,
        },
        "astc-8x5-unorm" => F::Astc {
            block: B::B8x5,
            channel: C::Unorm,
        },
        "astc-8x5-unorm-srgb" => F::Astc {
            block: B::B8x5,
            channel: C::UnormSrgb,
        },
        "astc-8x6-unorm" => F::Astc {
            block: B::B8x6,
            channel: C::Unorm,
        },
        "astc-8x6-unorm-srgb" => F::Astc {
            block: B::B8x6,
            channel: C::UnormSrgb,
        },
        "astc-8x8-unorm" => F::Astc {
            block: B::B8x8,
            channel: C::Unorm,
        },
        "astc-8x8-unorm-srgb" => F::Astc {
            block: B::B8x8,
            channel: C::UnormSrgb,
        },
        "astc-10x5-unorm" => F::Astc {
            block: B::B10x5,
            channel: C::Unorm,
        },
        "astc-10x5-unorm-srgb" => F::Astc {
            block: B::B10x5,
            channel: C::UnormSrgb,
        },
        "astc-10x6-unorm" => F::Astc {
            block: B::B10x6,
            channel: C::Unorm,
        },
        "astc-10x6-unorm-srgb" => F::Astc {
            block: B::B10x6,
            channel: C::UnormSrgb,
        },
        "astc-10x8-unorm" => F::Astc {
            block: B::B10x8,
            channel: C::Unorm,
        },
        "astc-10x8-unorm-srgb" => F::Astc {
            block: B::B10x8,
            channel: C::UnormSrgb,
        },
        "astc-10x10-unorm" => F::Astc {
            block: B::B10x10,
            channel: C::Unorm,
        },
        "astc-10x10-unorm-srgb" => F::Astc {
            block: B::B10x10,
            channel: C::UnormSrgb,
        },
        "astc-12x10-unorm" => F::Astc {
            block: B::B12x10,
            channel: C::Unorm,
        },
        "astc-12x10-unorm-srgb" => F::Astc {
            block: B::B12x10,
            channel: C::UnormSrgb,
        },
        "astc-12x12-unorm" => F::Astc {
            block: B::B12x12,
            channel: C::Unorm,
        },
        "astc-12x12-unorm-srgb" => F::Astc {
            block: B::B12x12,
            channel: C::UnormSrgb,
        },
        _ => return None,
    })
}

pub fn parse_extent_3d(val: &Value) -> Option<wgpu::Extent3d> {
    if let Some(arr) = val.as_array() {
        let width = arr.first()?.as_u64()? as u32;
        let height = arr.get(1).and_then(Value::as_u64).unwrap_or(1) as u32;
        let depth_or_array_layers = arr.get(2).and_then(Value::as_u64).unwrap_or(1) as u32;
        Some(wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers,
        })
    } else if let Some(obj) = val.as_object() {
        let width = obj.get("width")?.as_u64()? as u32;
        let height = obj.get("height").and_then(Value::as_u64).unwrap_or(1) as u32;
        let depth_or_array_layers = obj
            .get("depthOrArrayLayers")
            .and_then(Value::as_u64)
            .unwrap_or(1) as u32;
        Some(wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers,
        })
    } else {
        None
    }
}

pub fn parse_origin_3d(val: Option<&Value>) -> wgpu::Origin3d {
    let Some(v) = val else {
        return wgpu::Origin3d::ZERO;
    };
    if let Some(arr) = v.as_array() {
        wgpu::Origin3d {
            x: arr.first().and_then(Value::as_u64).unwrap_or(0) as u32,
            y: arr.get(1).and_then(Value::as_u64).unwrap_or(0) as u32,
            z: arr.get(2).and_then(Value::as_u64).unwrap_or(0) as u32,
        }
    } else if let Some(obj) = v.as_object() {
        wgpu::Origin3d {
            x: obj.get("x").and_then(Value::as_u64).unwrap_or(0) as u32,
            y: obj.get("y").and_then(Value::as_u64).unwrap_or(0) as u32,
            z: obj.get("z").and_then(Value::as_u64).unwrap_or(0) as u32,
        }
    } else {
        wgpu::Origin3d::ZERO
    }
}

pub fn parse_color(val: Option<&Value>) -> wgpu::Color {
    let Some(v) = val else {
        return wgpu::Color::TRANSPARENT;
    };
    if let Some(arr) = v.as_array() {
        wgpu::Color {
            r: arr.first().and_then(Value::as_f64).unwrap_or(0.0),
            g: arr.get(1).and_then(Value::as_f64).unwrap_or(0.0),
            b: arr.get(2).and_then(Value::as_f64).unwrap_or(0.0),
            a: arr.get(3).and_then(Value::as_f64).unwrap_or(0.0),
        }
    } else if let Some(obj) = v.as_object() {
        wgpu::Color {
            r: obj.get("r").and_then(Value::as_f64).unwrap_or(0.0),
            g: obj.get("g").and_then(Value::as_f64).unwrap_or(0.0),
            b: obj.get("b").and_then(Value::as_f64).unwrap_or(0.0),
            a: obj.get("a").and_then(Value::as_f64).unwrap_or(0.0),
        }
    } else {
        wgpu::Color::TRANSPARENT
    }
}

pub fn parse_texture_dimension(s: Option<&str>) -> wgpu::TextureDimension {
    match s.unwrap_or("2d") {
        "1d" => wgpu::TextureDimension::D1,
        "3d" => wgpu::TextureDimension::D3,
        _ => wgpu::TextureDimension::D2,
    }
}

pub fn parse_view_dimension(s: Option<&str>) -> Option<wgpu::TextureViewDimension> {
    Some(match s? {
        "1d" => wgpu::TextureViewDimension::D1,
        "2d" => wgpu::TextureViewDimension::D2,
        "2d-array" => wgpu::TextureViewDimension::D2Array,
        "cube" => wgpu::TextureViewDimension::Cube,
        "cube-array" => wgpu::TextureViewDimension::CubeArray,
        "3d" => wgpu::TextureViewDimension::D3,
        _ => return None,
    })
}

pub fn parse_texture_aspect(s: Option<&str>) -> wgpu::TextureAspect {
    match s.unwrap_or("all") {
        "depth-only" => wgpu::TextureAspect::DepthOnly,
        "stencil-only" => wgpu::TextureAspect::StencilOnly,
        _ => wgpu::TextureAspect::All,
    }
}

pub fn parse_address_mode(s: Option<&str>) -> wgpu::AddressMode {
    match s.unwrap_or("clamp-to-edge") {
        "repeat" => wgpu::AddressMode::Repeat,
        "mirror-repeat" => wgpu::AddressMode::MirrorRepeat,
        _ => wgpu::AddressMode::ClampToEdge,
    }
}

pub fn parse_filter_mode(s: Option<&str>) -> wgpu::FilterMode {
    match s.unwrap_or("nearest") {
        "linear" => wgpu::FilterMode::Linear,
        _ => wgpu::FilterMode::Nearest,
    }
}

pub fn parse_mipmap_filter_mode(s: Option<&str>) -> wgpu::MipmapFilterMode {
    match s.unwrap_or("nearest") {
        "linear" => wgpu::MipmapFilterMode::Linear,
        _ => wgpu::MipmapFilterMode::Nearest,
    }
}

pub fn parse_compare_function(s: &str) -> Option<wgpu::CompareFunction> {
    Some(match s {
        "never" => wgpu::CompareFunction::Never,
        "less" => wgpu::CompareFunction::Less,
        "equal" => wgpu::CompareFunction::Equal,
        "less-equal" => wgpu::CompareFunction::LessEqual,
        "greater" => wgpu::CompareFunction::Greater,
        "not-equal" => wgpu::CompareFunction::NotEqual,
        "greater-equal" => wgpu::CompareFunction::GreaterEqual,
        "always" => wgpu::CompareFunction::Always,
        _ => return None,
    })
}

pub fn parse_vertex_format(s: &str) -> Option<wgpu::VertexFormat> {
    use wgpu::VertexFormat as V;
    Some(match s {
        "uint8" => V::Uint8,
        "uint8x2" => V::Uint8x2,
        "uint8x4" => V::Uint8x4,
        "sint8" => V::Sint8,
        "sint8x2" => V::Sint8x2,
        "sint8x4" => V::Sint8x4,
        "unorm8" => V::Unorm8,
        "unorm8x2" => V::Unorm8x2,
        "unorm8x4" => V::Unorm8x4,
        "snorm8" => V::Snorm8,
        "snorm8x2" => V::Snorm8x2,
        "snorm8x4" => V::Snorm8x4,
        "uint16" => V::Uint16,
        "uint16x2" => V::Uint16x2,
        "uint16x4" => V::Uint16x4,
        "sint16" => V::Sint16,
        "sint16x2" => V::Sint16x2,
        "sint16x4" => V::Sint16x4,
        "unorm16" => V::Unorm16,
        "unorm16x2" => V::Unorm16x2,
        "unorm16x4" => V::Unorm16x4,
        "snorm16" => V::Snorm16,
        "snorm16x2" => V::Snorm16x2,
        "snorm16x4" => V::Snorm16x4,
        "float16" => V::Float16,
        "float16x2" => V::Float16x2,
        "float16x4" => V::Float16x4,
        "float32" => V::Float32,
        "float32x2" => V::Float32x2,
        "float32x3" => V::Float32x3,
        "float32x4" => V::Float32x4,
        "uint32" => V::Uint32,
        "uint32x2" => V::Uint32x2,
        "uint32x3" => V::Uint32x3,
        "uint32x4" => V::Uint32x4,
        "sint32" => V::Sint32,
        "sint32x2" => V::Sint32x2,
        "sint32x3" => V::Sint32x3,
        "sint32x4" => V::Sint32x4,
        "unorm10-10-10-2" => V::Unorm10_10_10_2,
        "unorm8x4-bgra" => V::Unorm8x4Bgra,
        _ => return None,
    })
}

pub fn parse_index_format(s: &str) -> Option<wgpu::IndexFormat> {
    match s {
        "uint16" => Some(wgpu::IndexFormat::Uint16),
        "uint32" => Some(wgpu::IndexFormat::Uint32),
        _ => None,
    }
}

pub fn parse_primitive_topology(s: Option<&str>) -> wgpu::PrimitiveTopology {
    match s.unwrap_or("triangle-list") {
        "point-list" => wgpu::PrimitiveTopology::PointList,
        "line-list" => wgpu::PrimitiveTopology::LineList,
        "line-strip" => wgpu::PrimitiveTopology::LineStrip,
        "triangle-strip" => wgpu::PrimitiveTopology::TriangleStrip,
        _ => wgpu::PrimitiveTopology::TriangleList,
    }
}

pub fn parse_stencil_op(s: Option<&str>) -> wgpu::StencilOperation {
    use wgpu::StencilOperation as S;
    match s.unwrap_or("keep") {
        "zero" => S::Zero,
        "replace" => S::Replace,
        "invert" => S::Invert,
        "increment-clamp" => S::IncrementClamp,
        "decrement-clamp" => S::DecrementClamp,
        "increment-wrap" => S::IncrementWrap,
        "decrement-wrap" => S::DecrementWrap,
        _ => S::Keep,
    }
}

pub fn parse_stencil_face(val: Option<&Value>) -> wgpu::StencilFaceState {
    let Some(obj) = val.and_then(Value::as_object) else {
        return wgpu::StencilFaceState::IGNORE;
    };
    wgpu::StencilFaceState {
        compare: obj
            .get("compare")
            .and_then(Value::as_str)
            .and_then(parse_compare_function)
            .unwrap_or(wgpu::CompareFunction::Always),
        fail_op: parse_stencil_op(obj.get("failOp").and_then(Value::as_str)),
        depth_fail_op: parse_stencil_op(obj.get("depthFailOp").and_then(Value::as_str)),
        pass_op: parse_stencil_op(obj.get("passOp").and_then(Value::as_str)),
    }
}

pub fn parse_blend_factor(s: Option<&str>) -> wgpu::BlendFactor {
    use wgpu::BlendFactor as B;
    match s.unwrap_or("one") {
        "zero" => B::Zero,
        "one" => B::One,
        "src" => B::Src,
        "one-minus-src" => B::OneMinusSrc,
        "src-alpha" => B::SrcAlpha,
        "one-minus-src-alpha" => B::OneMinusSrcAlpha,
        "dst" => B::Dst,
        "one-minus-dst" => B::OneMinusDst,
        "dst-alpha" => B::DstAlpha,
        "one-minus-dst-alpha" => B::OneMinusDstAlpha,
        "src-alpha-saturated" => B::SrcAlphaSaturated,
        "constant" => B::Constant,
        "one-minus-constant" => B::OneMinusConstant,
        "src1" => B::Src1,
        "one-minus-src1" => B::OneMinusSrc1,
        "src1-alpha" => B::Src1Alpha,
        "one-minus-src1-alpha" => B::OneMinusSrc1Alpha,
        _ => B::One,
    }
}

pub fn parse_blend_component(
    val: Option<&Value>,
    default_dst: wgpu::BlendFactor,
) -> wgpu::BlendComponent {
    let Some(obj) = val.and_then(Value::as_object) else {
        return wgpu::BlendComponent::REPLACE;
    };
    let operation = match obj
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("add")
    {
        "subtract" => wgpu::BlendOperation::Subtract,
        "reverse-subtract" => wgpu::BlendOperation::ReverseSubtract,
        "min" => wgpu::BlendOperation::Min,
        "max" => wgpu::BlendOperation::Max,
        _ => wgpu::BlendOperation::Add,
    };
    let src_factor = obj
        .get("srcFactor")
        .and_then(Value::as_str)
        .map(|s| parse_blend_factor(Some(s)))
        .unwrap_or(wgpu::BlendFactor::One);
    let dst_factor = obj
        .get("dstFactor")
        .and_then(Value::as_str)
        .map(|s| parse_blend_factor(Some(s)))
        .unwrap_or(default_dst);
    wgpu::BlendComponent {
        src_factor,
        dst_factor,
        operation,
    }
}

pub fn replay_buffer_usages(raw_bits: u32, ray_query_supported: bool) -> wgpu::BufferUsages {
    let allowed = if ray_query_supported { 0x07ff } else { 0x03ff };
    let mut bits = raw_bits & allowed;
    const MAP_READ: u32 = 0x0001;
    const MAP_WRITE: u32 = 0x0002;
    const COPY_SRC: u32 = 0x0004;
    const COPY_DST: u32 = 0x0008;

    if (bits & MAP_WRITE) != 0 {
        bits = (bits & !MAP_WRITE) | COPY_SRC | COPY_DST;
    } else if (bits & MAP_READ) == 0 {
        bits |= COPY_SRC | COPY_DST;
    } else {
        bits |= COPY_DST;
    }
    if bits == 0 {
        bits = COPY_SRC | COPY_DST;
    }
    wgpu::BufferUsages::from_bits_truncate(bits)
}

pub fn replay_texture_usages(
    raw_bits: u32,
    format: wgpu::TextureFormat,
    sample_count: u32,
) -> wgpu::TextureUsages {
    let mut bits = raw_bits & 0x1f;
    bits |= 0x01; // COPY_SRC
    if sample_count <= 1 {
        bits |= 0x02; // COPY_DST
    }
    if format.is_depth_stencil_format() {
        bits |= 0x04; // TEXTURE_BINDING
    }
    if format == wgpu::TextureFormat::Depth32Float && sample_count <= 1 {
        bits |= 0x10; // RENDER_ATTACHMENT for SEED_DEPTH_WGSL
    }
    wgpu::TextureUsages::from_bits_truncate(bits)
}

pub fn parse_bind_group_layout_entries(
    desc: &Value,
    event_index: i64,
) -> Result<Vec<wgpu::BindGroupLayoutEntry>, ReplayError> {
    let arr = desc
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            ReplayError::event_failed(
                event_index,
                "createBindGroupLayout",
                "create",
                "missing entries array",
            )
        })?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let binding = entry
            .get("binding")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    "createBindGroupLayout",
                    "create",
                    "entry missing binding",
                )
            })? as u32;
        let vis_bits = entry.get("visibility").and_then(Value::as_u64).unwrap_or(0) as u32;
        let visibility = wgpu::ShaderStages::from_bits_truncate(vis_bits & 0x07);

        let ty = if let Some(buf) = entry.get("buffer").and_then(Value::as_object) {
            let bty = match buf.get("type").and_then(Value::as_str).unwrap_or("uniform") {
                "storage" => wgpu::BufferBindingType::Storage { read_only: false },
                "read-only-storage" => wgpu::BufferBindingType::Storage { read_only: true },
                _ => wgpu::BufferBindingType::Uniform,
            };
            let has_dynamic_offset = buf
                .get("hasDynamicOffset")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let min_binding_size = buf
                .get("minBindingSize")
                .and_then(Value::as_u64)
                .and_then(NonZeroU64::new);
            wgpu::BindingType::Buffer {
                ty: bty,
                has_dynamic_offset,
                min_binding_size,
            }
        } else if let Some(samp) = entry.get("sampler").and_then(Value::as_object) {
            let sty = match samp
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("filtering")
            {
                "non-filtering" => wgpu::SamplerBindingType::NonFiltering,
                "comparison" => wgpu::SamplerBindingType::Comparison,
                _ => wgpu::SamplerBindingType::Filtering,
            };
            wgpu::BindingType::Sampler(sty)
        } else if let Some(tex) = entry.get("texture").and_then(Value::as_object) {
            let sample_type = match tex
                .get("sampleType")
                .and_then(Value::as_str)
                .unwrap_or("float")
            {
                "unfilterable-float" => wgpu::TextureSampleType::Float { filterable: false },
                "depth" => wgpu::TextureSampleType::Depth,
                "sint" => wgpu::TextureSampleType::Sint,
                "uint" => wgpu::TextureSampleType::Uint,
                _ => wgpu::TextureSampleType::Float { filterable: true },
            };
            let view_dimension =
                parse_view_dimension(tex.get("viewDimension").and_then(Value::as_str))
                    .unwrap_or(wgpu::TextureViewDimension::D2);
            let multisampled = tex
                .get("multisampled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            wgpu::BindingType::Texture {
                sample_type,
                view_dimension,
                multisampled,
            }
        } else if let Some(stex) = entry.get("storageTexture").and_then(Value::as_object) {
            let access = match stex
                .get("access")
                .and_then(Value::as_str)
                .unwrap_or("write-only")
            {
                "read-only" => wgpu::StorageTextureAccess::ReadOnly,
                "read-write" => wgpu::StorageTextureAccess::ReadWrite,
                _ => wgpu::StorageTextureAccess::WriteOnly,
            };
            let fmt_str = stex.get("format").and_then(Value::as_str).unwrap_or("");
            let format = parse_texture_format(fmt_str).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    "createBindGroupLayout",
                    "create",
                    format!("unsupported storageTexture format '{fmt_str}'"),
                )
            })?;
            let view_dimension =
                parse_view_dimension(stex.get("viewDimension").and_then(Value::as_str))
                    .unwrap_or(wgpu::TextureViewDimension::D2);
            wgpu::BindingType::StorageTexture {
                access,
                format,
                view_dimension,
            }
        } else if entry.get("accelerationStructure").is_some() {
            wgpu::BindingType::AccelerationStructure {
                vertex_return: false,
            }
        } else if entry.get("externalTexture").is_some() {
            wgpu::BindingType::ExternalTexture
        } else {
            return Err(ReplayError::event_failed(
                event_index,
                "createBindGroupLayout",
                "create",
                format!("entry {binding} has no recognized binding type"),
            ));
        };

        let count = entry
            .get("count")
            .and_then(Value::as_u64)
            .and_then(|n| std::num::NonZeroU32::new(n as u32));
        out.push(wgpu::BindGroupLayoutEntry {
            binding,
            visibility,
            ty,
            count,
        });
    }
    Ok(out)
}

pub fn parse_as_flags_and_mode(
    desc: &Value,
) -> (
    wgpu::AccelerationStructureFlags,
    wgpu::AccelerationStructureUpdateMode,
) {
    let mut flags = match desc
        .get("preference")
        .and_then(Value::as_str)
        .unwrap_or("fast-trace")
    {
        "fast-build" => wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
        _ => wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
    };
    let mode = match desc
        .get("updateMode")
        .and_then(Value::as_str)
        .unwrap_or("rebuild")
    {
        "refit" => {
            flags |= wgpu::AccelerationStructureFlags::ALLOW_UPDATE;
            wgpu::AccelerationStructureUpdateMode::PreferUpdate
        }
        _ => wgpu::AccelerationStructureUpdateMode::Build,
    };
    (flags, mode)
}

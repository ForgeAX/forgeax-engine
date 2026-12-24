//! Exact `wgpu-core` / `wgpu-types` -> WebGPU & `@forgeax/engine-rhi-debug` v7 JSON translation.

use serde_json::{json, Map, Value};
use wgpu::wgc;
use wgpu::wgt;

pub fn format_texture_format(format: wgt::TextureFormat) -> Option<&'static str> {
    use wgt::TextureFormat as F;
    Some(match format {
        F::R8Unorm => "r8unorm",
        F::R8Snorm => "r8snorm",
        F::R8Uint => "r8uint",
        F::R8Sint => "r8sint",
        F::R16Uint => "r16uint",
        F::R16Sint => "r16sint",
        F::R16Unorm => "r16unorm",
        F::R16Snorm => "r16snorm",
        F::R16Float => "r16float",
        F::Rg8Unorm => "rg8unorm",
        F::Rg8Snorm => "rg8snorm",
        F::Rg8Uint => "rg8uint",
        F::Rg8Sint => "rg8sint",
        F::R32Uint => "r32uint",
        F::R32Sint => "r32sint",
        F::R32Float => "r32float",
        F::Rg16Uint => "rg16uint",
        F::Rg16Sint => "rg16sint",
        F::Rg16Unorm => "rg16unorm",
        F::Rg16Snorm => "rg16snorm",
        F::Rg16Float => "rg16float",
        F::Rgba8Unorm => "rgba8unorm",
        F::Rgba8UnormSrgb => "rgba8unorm-srgb",
        F::Rgba8Snorm => "rgba8snorm",
        F::Rgba8Uint => "rgba8uint",
        F::Rgba8Sint => "rgba8sint",
        F::Bgra8Unorm => "bgra8unorm",
        F::Bgra8UnormSrgb => "bgra8unorm-srgb",
        F::Rgb9e5Ufloat => "rgb9e5ufloat",
        F::Rgb10a2Uint => "rgb10a2uint",
        F::Rgb10a2Unorm => "rgb10a2unorm",
        F::Rg11b10Ufloat => "rg11b10ufloat",
        F::Rg32Uint => "rg32uint",
        F::Rg32Sint => "rg32sint",
        F::Rg32Float => "rg32float",
        F::Rgba16Uint => "rgba16uint",
        F::Rgba16Sint => "rgba16sint",
        F::Rgba16Unorm => "rgba16unorm",
        F::Rgba16Snorm => "rgba16snorm",
        F::Rgba16Float => "rgba16float",
        F::Rgba32Uint => "rgba32uint",
        F::Rgba32Sint => "rgba32sint",
        F::Rgba32Float => "rgba32float",
        F::Stencil8 => "stencil8",
        F::Depth16Unorm => "depth16unorm",
        F::Depth24Plus => "depth24plus",
        F::Depth24PlusStencil8 => "depth24plus-stencil8",
        F::Depth32Float => "depth32float",
        F::Depth32FloatStencil8 => "depth32float-stencil8",
        F::Bc1RgbaUnorm => "bc1-rgba-unorm",
        F::Bc1RgbaUnormSrgb => "bc1-rgba-unorm-srgb",
        F::Bc2RgbaUnorm => "bc2-rgba-unorm",
        F::Bc2RgbaUnormSrgb => "bc2-rgba-unorm-srgb",
        F::Bc3RgbaUnorm => "bc3-rgba-unorm",
        F::Bc3RgbaUnormSrgb => "bc3-rgba-unorm-srgb",
        F::Bc4RUnorm => "bc4-r-unorm",
        F::Bc4RSnorm => "bc4-r-snorm",
        F::Bc5RgUnorm => "bc5-rg-unorm",
        F::Bc5RgSnorm => "bc5-rg-snorm",
        F::Bc6hRgbUfloat => "bc6h-rgb-ufloat",
        F::Bc6hRgbFloat => "bc6h-rgb-float",
        F::Bc7RgbaUnorm => "bc7-rgba-unorm",
        F::Bc7RgbaUnormSrgb => "bc7-rgba-unorm-srgb",
        F::Etc2Rgb8Unorm => "etc2-rgb8unorm",
        F::Etc2Rgb8UnormSrgb => "etc2-rgb8unorm-srgb",
        F::Etc2Rgb8A1Unorm => "etc2-rgb8a1unorm",
        F::Etc2Rgb8A1UnormSrgb => "etc2-rgb8a1unorm-srgb",
        F::Etc2Rgba8Unorm => "etc2-rgba8unorm",
        F::Etc2Rgba8UnormSrgb => "etc2-rgba8unorm-srgb",
        F::EacR11Unorm => "eac-r11unorm",
        F::EacR11Snorm => "eac-r11snorm",
        F::EacRg11Unorm => "eac-rg11unorm",
        F::EacRg11Snorm => "eac-rg11snorm",
        F::Astc { block, channel } => {
            use wgt::{AstcBlock as B, AstcChannel as C};
            match (block, channel) {
                (B::B4x4, C::Unorm) => "astc-4x4-unorm",
                (B::B4x4, C::UnormSrgb) => "astc-4x4-unorm-srgb",
                (B::B5x4, C::Unorm) => "astc-5x4-unorm",
                (B::B5x4, C::UnormSrgb) => "astc-5x4-unorm-srgb",
                (B::B5x5, C::Unorm) => "astc-5x5-unorm",
                (B::B5x5, C::UnormSrgb) => "astc-5x5-unorm-srgb",
                (B::B6x5, C::Unorm) => "astc-6x5-unorm",
                (B::B6x5, C::UnormSrgb) => "astc-6x5-unorm-srgb",
                (B::B6x6, C::Unorm) => "astc-6x6-unorm",
                (B::B6x6, C::UnormSrgb) => "astc-6x6-unorm-srgb",
                (B::B8x5, C::Unorm) => "astc-8x5-unorm",
                (B::B8x5, C::UnormSrgb) => "astc-8x5-unorm-srgb",
                (B::B8x6, C::Unorm) => "astc-8x6-unorm",
                (B::B8x6, C::UnormSrgb) => "astc-8x6-unorm-srgb",
                (B::B8x8, C::Unorm) => "astc-8x8-unorm",
                (B::B8x8, C::UnormSrgb) => "astc-8x8-unorm-srgb",
                (B::B10x5, C::Unorm) => "astc-10x5-unorm",
                (B::B10x5, C::UnormSrgb) => "astc-10x5-unorm-srgb",
                (B::B10x6, C::Unorm) => "astc-10x6-unorm",
                (B::B10x6, C::UnormSrgb) => "astc-10x6-unorm-srgb",
                (B::B10x8, C::Unorm) => "astc-10x8-unorm",
                (B::B10x8, C::UnormSrgb) => "astc-10x8-unorm-srgb",
                (B::B10x10, C::Unorm) => "astc-10x10-unorm",
                (B::B10x10, C::UnormSrgb) => "astc-10x10-unorm-srgb",
                (B::B12x10, C::Unorm) => "astc-12x10-unorm",
                (B::B12x10, C::UnormSrgb) => "astc-12x10-unorm-srgb",
                (B::B12x12, C::Unorm) => "astc-12x12-unorm",
                (B::B12x12, C::UnormSrgb) => "astc-12x12-unorm-srgb",
                (_, C::Hdr) => return None,
            }
        }
        _ => return None,
    })
}

pub fn format_texture_dimension(dim: wgt::TextureDimension) -> &'static str {
    match dim {
        wgt::TextureDimension::D1 => "1d",
        wgt::TextureDimension::D2 => "2d",
        wgt::TextureDimension::D3 => "3d",
    }
}

pub fn format_view_dimension(dim: wgt::TextureViewDimension) -> &'static str {
    match dim {
        wgt::TextureViewDimension::D1 => "1d",
        wgt::TextureViewDimension::D2 => "2d",
        wgt::TextureViewDimension::D2Array => "2d-array",
        wgt::TextureViewDimension::Cube => "cube",
        wgt::TextureViewDimension::CubeArray => "cube-array",
        wgt::TextureViewDimension::D3 => "3d",
    }
}

pub fn format_texture_aspect(aspect: wgt::TextureAspect) -> &'static str {
    match aspect {
        wgt::TextureAspect::All => "all",
        wgt::TextureAspect::StencilOnly => "stencil-only",
        wgt::TextureAspect::DepthOnly => "depth-only",
        _ => "all",
    }
}

pub fn format_address_mode(mode: wgt::AddressMode) -> &'static str {
    match mode {
        wgt::AddressMode::ClampToEdge => "clamp-to-edge",
        wgt::AddressMode::Repeat => "repeat",
        wgt::AddressMode::MirrorRepeat => "mirror-repeat",
        wgt::AddressMode::ClampToBorder => "clamp-to-edge",
    }
}

pub fn format_filter_mode(mode: wgt::FilterMode) -> &'static str {
    match mode {
        wgt::FilterMode::Nearest => "nearest",
        wgt::FilterMode::Linear => "linear",
    }
}

pub fn format_mipmap_filter_mode(mode: wgt::MipmapFilterMode) -> &'static str {
    match mode {
        wgt::MipmapFilterMode::Nearest => "nearest",
        wgt::MipmapFilterMode::Linear => "linear",
    }
}

pub fn format_compare_function(cmp: wgt::CompareFunction) -> &'static str {
    match cmp {
        wgt::CompareFunction::Never => "never",
        wgt::CompareFunction::Less => "less",
        wgt::CompareFunction::Equal => "equal",
        wgt::CompareFunction::LessEqual => "less-equal",
        wgt::CompareFunction::Greater => "greater",
        wgt::CompareFunction::NotEqual => "not-equal",
        wgt::CompareFunction::GreaterEqual => "greater-equal",
        wgt::CompareFunction::Always => "always",
    }
}

pub fn format_vertex_format(fmt: wgt::VertexFormat) -> &'static str {
    use wgt::VertexFormat as V;
    match fmt {
        V::Uint8 => "uint8",
        V::Uint8x2 => "uint8x2",
        V::Uint8x4 => "uint8x4",
        V::Sint8 => "sint8",
        V::Sint8x2 => "sint8x2",
        V::Sint8x4 => "sint8x4",
        V::Unorm8 => "unorm8",
        V::Unorm8x2 => "unorm8x2",
        V::Unorm8x4 => "unorm8x4",
        V::Snorm8 => "snorm8",
        V::Snorm8x2 => "snorm8x2",
        V::Snorm8x4 => "snorm8x4",
        V::Uint16 => "uint16",
        V::Uint16x2 => "uint16x2",
        V::Uint16x4 => "uint16x4",
        V::Sint16 => "sint16",
        V::Sint16x2 => "sint16x2",
        V::Sint16x4 => "sint16x4",
        V::Unorm16 => "unorm16",
        V::Unorm16x2 => "unorm16x2",
        V::Unorm16x4 => "unorm16x4",
        V::Snorm16 => "snorm16",
        V::Snorm16x2 => "snorm16x2",
        V::Snorm16x4 => "snorm16x4",
        V::Float16 => "float16",
        V::Float16x2 => "float16x2",
        V::Float16x4 => "float16x4",
        V::Float32 => "float32",
        V::Float32x2 => "float32x2",
        V::Float32x3 => "float32x3",
        V::Float32x4 => "float32x4",
        V::Uint32 => "uint32",
        V::Uint32x2 => "uint32x2",
        V::Uint32x3 => "uint32x3",
        V::Uint32x4 => "uint32x4",
        V::Sint32 => "sint32",
        V::Sint32x2 => "sint32x2",
        V::Sint32x3 => "sint32x3",
        V::Sint32x4 => "sint32x4",
        V::Unorm10_10_10_2 => "unorm10-10-10-2",
        V::Unorm8x4Bgra => "unorm8x4-bgra",
        _ => "float32x4",
    }
}

pub fn format_index_format(fmt: wgt::IndexFormat) -> &'static str {
    match fmt {
        wgt::IndexFormat::Uint16 => "uint16",
        wgt::IndexFormat::Uint32 => "uint32",
    }
}

pub fn format_primitive_topology(topo: wgt::PrimitiveTopology) -> &'static str {
    match topo {
        wgt::PrimitiveTopology::PointList => "point-list",
        wgt::PrimitiveTopology::LineList => "line-list",
        wgt::PrimitiveTopology::LineStrip => "line-strip",
        wgt::PrimitiveTopology::TriangleList => "triangle-list",
        wgt::PrimitiveTopology::TriangleStrip => "triangle-strip",
    }
}

pub fn format_stencil_op(op: wgt::StencilOperation) -> &'static str {
    use wgt::StencilOperation as S;
    match op {
        S::Keep => "keep",
        S::Zero => "zero",
        S::Replace => "replace",
        S::Invert => "invert",
        S::IncrementClamp => "increment-clamp",
        S::DecrementClamp => "decrement-clamp",
        S::IncrementWrap => "increment-wrap",
        S::DecrementWrap => "decrement-wrap",
    }
}

pub fn format_blend_factor(f: wgt::BlendFactor) -> &'static str {
    use wgt::BlendFactor as B;
    match f {
        B::Zero => "zero",
        B::One => "one",
        B::Src => "src",
        B::OneMinusSrc => "one-minus-src",
        B::SrcAlpha => "src-alpha",
        B::OneMinusSrcAlpha => "one-minus-src-alpha",
        B::Dst => "dst",
        B::OneMinusDst => "one-minus-dst",
        B::DstAlpha => "dst-alpha",
        B::OneMinusDstAlpha => "one-minus-dst-alpha",
        B::SrcAlphaSaturated => "src-alpha-saturated",
        B::Constant => "constant",
        B::OneMinusConstant => "one-minus-constant",
        B::Src1 => "src1",
        B::OneMinusSrc1 => "one-minus-src1",
        B::Src1Alpha => "src1-alpha",
        B::OneMinusSrc1Alpha => "one-minus-src1-alpha",
    }
}

pub fn format_blend_op(op: wgt::BlendOperation) -> &'static str {
    use wgt::BlendOperation as O;
    match op {
        O::Add => "add",
        O::Subtract => "subtract",
        O::ReverseSubtract => "reverse-subtract",
        O::Min => "min",
        O::Max => "max",
    }
}

/// Normalizes `BufferUsages` for WebGPU + `@forgeax/engine-rhi` replay:
/// - Preserves standard WebGPU flags (`0x03ff`) plus `BLAS_INPUT` (`0x0400`), stripping `TLAS_INPUT` (`0x0800`).
/// - Converts `MAP_WRITE` (`0x02`) into `COPY_DST` (`0x08`) because `.rhitape` v7 records `unmap()` writes as `writeBuffer` events.
/// - Promotes non-`MAP_READ` buffers with `COPY_SRC | COPY_DST` (`0x0c`) so `ReplaySession` can write and inspect any buffer.
pub fn normalize_replay_buffer_usage(usage: wgt::BufferUsages) -> u32 {
    let mut bits = usage.bits() & 0x07ff;
    const MAP_READ: u32 = 0x0001;
    const MAP_WRITE: u32 = 0x0002;
    const COPY_SRC: u32 = 0x0004;
    const COPY_DST: u32 = 0x0008;

    if (bits & MAP_WRITE) != 0 {
        bits = (bits & !MAP_WRITE) | COPY_DST | COPY_SRC;
    } else if (bits & MAP_READ) == 0 {
        bits |= COPY_SRC | COPY_DST;
    }
    if bits == 0 {
        bits = COPY_SRC | COPY_DST;
    }
    bits
}

/// Normalizes `TextureUsages` for WebGPU + `ReplaySession` bootstrap seeding & inspection.
pub fn normalize_replay_texture_usage(
    usage: wgt::TextureUsages,
    format: wgt::TextureFormat,
    sample_count: u32,
) -> u32 {
    let raw = usage.bits();
    // Strip wgpu-only TRANSIENT_ATTACHMENT (1 << 5) and native atomic flags; keep RENDER_ATTACHMENT if transient.
    let mut bits = raw & 0x1f;
    if usage.contains(wgt::TextureUsages::TRANSIENT_ATTACHMENT) {
        bits |= 0x10;
    }
    // ReplaySession needs COPY_SRC for pass output readback and COPY_DST for writeTexture seeding.
    bits |= 0x01;
    if sample_count <= 1 {
        bits |= 0x02;
    }
    if format.is_depth_stencil_format() {
        bits |= 0x04; // TEXTURE_BINDING for ReplaySession depth-to-color readback shader
    }
    if format == wgt::TextureFormat::Depth32Float && sample_count <= 1 {
        bits |= 0x10; // RENDER_ATTACHMENT for ReplaySession seedDepthInitialData pass
    }
    bits
}

pub fn build_rhi_caps_json(features: wgt::Features, canvas_format: wgt::TextureFormat) -> Value {
    let canvas_fmt = format_texture_format(canvas_format).unwrap_or("bgra8unorm");
    let f32_filterable = features.contains(wgt::Features::FLOAT32_FILTERABLE);
    let rg11b10_render = features.contains(wgt::Features::RG11B10UFLOAT_RENDERABLE);
    let tier2 = features.contains(wgt::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES);
    json!({
        "canvasColorSpace": "srgb",
        "canvasFormat": canvas_fmt,
        "firstInstanceIndirect": features.contains(wgt::Features::INDIRECT_FIRST_INSTANCE),
        "float32Filterable": f32_filterable,
        "rg11b10ufloatRenderable": rg11b10_render,
        "rgba16floatRenderable": true,
        "rgba16floatStorage": true,
        "rgba32floatRenderable": true,
        "rgba32floatStorage": true,
        "storageBuffer": true,
        "textureCompressionAstc": features.contains(wgt::Features::TEXTURE_COMPRESSION_ASTC),
        "textureCompressionBc": features.contains(wgt::Features::TEXTURE_COMPRESSION_BC),
        "textureCompressionEtc2": features.contains(wgt::Features::TEXTURE_COMPRESSION_ETC2),
        "timestampQuery": features.contains(wgt::Features::TIMESTAMP_QUERY),
        "textureFormatsTier2": tier2,
    })
}

pub fn translate_create_buffer(
    handle_id: &str,
    desc: &wgc::resource::BufferDescriptor<'_>,
) -> Value {
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert("size".to_owned(), json!(desc.size));
    d.insert(
        "usage".to_owned(),
        json!(normalize_replay_buffer_usage(desc.usage)),
    );
    json!({
        "kind": "createBuffer",
        "handleId": handle_id,
        "desc": Value::Object(d),
    })
}

pub fn translate_create_texture(
    handle_id: &str,
    desc: &wgc::resource::TextureDescriptor<'_>,
    origin_swapchain: bool,
) -> Option<Value> {
    let fmt = format_texture_format(desc.format)?;
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert(
        "size".to_owned(),
        json!({
            "width": desc.size.width,
            "height": desc.size.height,
            "depthOrArrayLayers": desc.size.depth_or_array_layers,
        }),
    );
    d.insert("mipLevelCount".to_owned(), json!(desc.mip_level_count));
    d.insert("sampleCount".to_owned(), json!(desc.sample_count));
    d.insert(
        "dimension".to_owned(),
        Value::String(format_texture_dimension(desc.dimension).to_owned()),
    );
    d.insert("format".to_owned(), Value::String(fmt.to_owned()));
    d.insert(
        "usage".to_owned(),
        json!(normalize_replay_texture_usage(
            desc.usage,
            desc.format,
            desc.sample_count
        )),
    );
    if !desc.view_formats.is_empty() {
        let vf: Vec<Value> = desc
            .view_formats
            .iter()
            .filter_map(|&f| format_texture_format(f).map(|s| Value::String(s.to_owned())))
            .collect();
        if !vf.is_empty() {
            d.insert("viewFormats".to_owned(), Value::Array(vf));
        }
    }

    let mut ev = Map::new();
    ev.insert("kind".to_owned(), Value::String("createTexture".to_owned()));
    ev.insert("handleId".to_owned(), Value::String(handle_id.to_owned()));
    if origin_swapchain {
        ev.insert("origin".to_owned(), Value::String("swapchain".to_owned()));
    }
    ev.insert("desc".to_owned(), Value::Object(d));
    Some(Value::Object(ev))
}

pub fn translate_create_texture_view(
    result_handle_id: &str,
    source_handle_id: &str,
    desc: &wgc::resource::TextureViewDescriptor<'_>,
) -> Value {
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    if let Some(fmt) = desc.format.and_then(format_texture_format) {
        d.insert("format".to_owned(), Value::String(fmt.to_owned()));
    }
    if let Some(dim) = desc.dimension {
        d.insert(
            "dimension".to_owned(),
            Value::String(format_view_dimension(dim).to_owned()),
        );
    }
    if let Some(usage) = desc.usage {
        let masked = usage.bits() & 0x1f;
        if masked != 0 {
            d.insert("usage".to_owned(), json!(masked));
        }
    }
    d.insert(
        "aspect".to_owned(),
        Value::String(format_texture_aspect(desc.range.aspect).to_owned()),
    );
    if desc.range.base_mip_level != 0 {
        d.insert("baseMipLevel".to_owned(), json!(desc.range.base_mip_level));
    }
    if let Some(mips) = desc.range.mip_level_count {
        d.insert("mipLevelCount".to_owned(), json!(mips));
    }
    if desc.range.base_array_layer != 0 {
        d.insert(
            "baseArrayLayer".to_owned(),
            json!(desc.range.base_array_layer),
        );
    }
    if let Some(layers) = desc.range.array_layer_count {
        d.insert("arrayLayerCount".to_owned(), json!(layers));
    }
    json!({
        "kind": "createTextureView",
        "sourceHandleId": source_handle_id,
        "resultHandleId": result_handle_id,
        "desc": Value::Object(d),
    })
}

pub fn translate_create_sampler(
    handle_id: &str,
    desc: &wgc::resource::SamplerDescriptor<'_>,
) -> Value {
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert(
        "addressModeU".to_owned(),
        Value::String(format_address_mode(desc.address_modes[0]).to_owned()),
    );
    d.insert(
        "addressModeV".to_owned(),
        Value::String(format_address_mode(desc.address_modes[1]).to_owned()),
    );
    d.insert(
        "addressModeW".to_owned(),
        Value::String(format_address_mode(desc.address_modes[2]).to_owned()),
    );
    d.insert(
        "magFilter".to_owned(),
        Value::String(format_filter_mode(desc.mag_filter).to_owned()),
    );
    d.insert(
        "minFilter".to_owned(),
        Value::String(format_filter_mode(desc.min_filter).to_owned()),
    );
    d.insert(
        "mipmapFilter".to_owned(),
        Value::String(format_mipmap_filter_mode(desc.mipmap_filter).to_owned()),
    );
    d.insert("lodMinClamp".to_owned(), json!(desc.lod_min_clamp));
    let lod_max = if desc.lod_max_clamp.is_finite() {
        desc.lod_max_clamp.min(1.0e9)
    } else {
        32.0
    };
    d.insert("lodMaxClamp".to_owned(), json!(lod_max));
    if let Some(cmp) = desc.compare {
        d.insert(
            "compare".to_owned(),
            Value::String(format_compare_function(cmp).to_owned()),
        );
    }
    if desc.anisotropy_clamp > 1 {
        d.insert("maxAnisotropy".to_owned(), json!(desc.anisotropy_clamp));
    }
    json!({
        "kind": "createSampler",
        "handleId": handle_id,
        "desc": Value::Object(d),
    })
}

pub fn translate_create_bind_group_layout(
    handle_id: &str,
    desc: &wgc::binding_model::BindGroupLayoutDescriptor<'_>,
) -> Value {
    let mut entries = Vec::with_capacity(desc.entries.len());
    for entry in desc.entries.iter() {
        let mut e = Map::new();
        e.insert("binding".to_owned(), json!(entry.binding));
        e.insert(
            "visibility".to_owned(),
            json!(entry.visibility.bits() & 0x07),
        );
        match entry.ty {
            wgt::BindingType::Buffer {
                ty,
                has_dynamic_offset,
                min_binding_size,
            } => {
                let ty_str = match ty {
                    wgt::BufferBindingType::Uniform => "uniform",
                    wgt::BufferBindingType::Storage { read_only: false } => "storage",
                    wgt::BufferBindingType::Storage { read_only: true } => "read-only-storage",
                };
                let mut b = Map::new();
                b.insert("type".to_owned(), Value::String(ty_str.to_owned()));
                if has_dynamic_offset {
                    b.insert("hasDynamicOffset".to_owned(), Value::Bool(true));
                }
                if let Some(sz) = min_binding_size {
                    b.insert("minBindingSize".to_owned(), json!(sz.get()));
                }
                e.insert("buffer".to_owned(), Value::Object(b));
            }
            wgt::BindingType::Sampler(sty) => {
                let s = match sty {
                    wgt::SamplerBindingType::Filtering => "filtering",
                    wgt::SamplerBindingType::NonFiltering => "non-filtering",
                    wgt::SamplerBindingType::Comparison => "comparison",
                };
                e.insert("sampler".to_owned(), json!({ "type": s }));
            }
            wgt::BindingType::Texture {
                sample_type,
                view_dimension,
                multisampled,
            } => {
                let st = match sample_type {
                    wgt::TextureSampleType::Float { filterable: true } => "float",
                    wgt::TextureSampleType::Float { filterable: false } => "unfilterable-float",
                    wgt::TextureSampleType::Depth => "depth",
                    wgt::TextureSampleType::Sint => "sint",
                    wgt::TextureSampleType::Uint => "uint",
                };
                let mut t = Map::new();
                t.insert("sampleType".to_owned(), Value::String(st.to_owned()));
                t.insert(
                    "viewDimension".to_owned(),
                    Value::String(format_view_dimension(view_dimension).to_owned()),
                );
                if multisampled {
                    t.insert("multisampled".to_owned(), Value::Bool(true));
                }
                e.insert("texture".to_owned(), Value::Object(t));
            }
            wgt::BindingType::StorageTexture {
                access,
                format,
                view_dimension,
            } => {
                if let Some(fmt) = format_texture_format(format) {
                    let acc = match access {
                        wgt::StorageTextureAccess::WriteOnly => "write-only",
                        wgt::StorageTextureAccess::ReadOnly => "read-only",
                        wgt::StorageTextureAccess::ReadWrite => "read-write",
                        wgt::StorageTextureAccess::Atomic => "read-write",
                    };
                    e.insert(
                        "storageTexture".to_owned(),
                        json!({
                            "access": acc,
                            "format": fmt,
                            "viewDimension": format_view_dimension(view_dimension),
                        }),
                    );
                }
            }
            wgt::BindingType::AccelerationStructure { .. } => {
                e.insert("accelerationStructure".to_owned(), json!({}));
            }
            wgt::BindingType::ExternalTexture => {
                e.insert("externalTexture".to_owned(), json!({}));
            }
        }
        if let Some(cnt) = entry.count {
            e.insert("count".to_owned(), json!(cnt.get()));
        }
        entries.push(Value::Object(e));
    }

    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert("entries".to_owned(), Value::Array(entries));
    json!({
        "kind": "createBindGroupLayout",
        "handleId": handle_id,
        "desc": Value::Object(d),
    })
}

fn translate_stencil_face(face: &wgt::StencilFaceState) -> Value {
    json!({
        "compare": format_compare_function(face.compare),
        "failOp": format_stencil_op(face.fail_op),
        "depthFailOp": format_stencil_op(face.depth_fail_op),
        "passOp": format_stencil_op(face.pass_op),
    })
}

fn translate_blend_component(comp: &wgt::BlendComponent) -> Value {
    json!({
        "srcFactor": format_blend_factor(comp.src_factor),
        "dstFactor": format_blend_factor(comp.dst_factor),
        "operation": format_blend_op(comp.operation),
    })
}

pub fn translate_create_compute_pipeline(
    handle_id: &str,
    layout_handle_id: &str,
    module_handle_id: &str,
    desc: &wgc::device::trace::TraceComputePipelineDescriptor<'_>,
) -> Value {
    let mut compute = Map::new();
    if let Some(ep) = desc.stage.entry_point.as_deref() {
        compute.insert("entryPoint".to_owned(), Value::String(ep.to_owned()));
    }
    if !desc.stage.constants.is_empty() {
        let mut constants = Map::new();
        for (k, v) in &desc.stage.constants {
            constants.insert(k.clone(), json!(*v));
        }
        compute.insert("constants".to_owned(), Value::Object(constants));
    }
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert("compute".to_owned(), Value::Object(compute));
    json!({
        "kind": "createComputePipeline",
        "handleId": handle_id,
        "layoutHandleId": layout_handle_id,
        "computeShaderModuleHandleId": module_handle_id,
        "desc": Value::Object(d),
    })
}

pub fn translate_create_render_pipeline(
    handle_id: &str,
    layout_handle_id: &str,
    vertex_module_handle_id: Option<&str>,
    fragment_module_handle_id: Option<&str>,
    desc: &wgc::device::trace::TraceGeneralRenderPipelineDescriptor<'_>,
) -> Option<Value> {
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }

    match &desc.vertex {
        wgc::pipeline::RenderPipelineVertexProcessor::Vertex(vs) => {
            let mut v = Map::new();
            if let Some(ep) = vs.stage.entry_point.as_deref() {
                v.insert("entryPoint".to_owned(), Value::String(ep.to_owned()));
            }
            if !vs.stage.constants.is_empty() {
                let mut constants = Map::new();
                for (k, val) in &vs.stage.constants {
                    constants.insert(k.clone(), json!(*val));
                }
                v.insert("constants".to_owned(), Value::Object(constants));
            }
            let mut buffers = Vec::with_capacity(vs.buffers.len());
            for opt_buf in vs.buffers.iter() {
                match opt_buf {
                    None => buffers.push(Value::Null),
                    Some(b) => {
                        let step = match b.step_mode {
                            wgt::VertexStepMode::Vertex => "vertex",
                            wgt::VertexStepMode::Instance => "instance",
                        };
                        let attrs: Vec<Value> = b
                            .attributes
                            .iter()
                            .map(|a| {
                                json!({
                                    "format": format_vertex_format(a.format),
                                    "offset": a.offset,
                                    "shaderLocation": a.shader_location,
                                })
                            })
                            .collect();
                        buffers.push(json!({
                            "arrayStride": b.array_stride,
                            "stepMode": step,
                            "attributes": attrs,
                        }));
                    }
                }
            }
            v.insert("buffers".to_owned(), Value::Array(buffers));
            d.insert("vertex".to_owned(), Value::Object(v));
        }
        wgc::pipeline::RenderPipelineVertexProcessor::Mesh(_, _) => return None,
    }

    let mut prim = Map::new();
    prim.insert(
        "topology".to_owned(),
        Value::String(format_primitive_topology(desc.primitive.topology).to_owned()),
    );
    if let Some(strip) = desc.primitive.strip_index_format {
        prim.insert(
            "stripIndexFormat".to_owned(),
            Value::String(format_index_format(strip).to_owned()),
        );
    }
    prim.insert(
        "frontFace".to_owned(),
        Value::String(
            match desc.primitive.front_face {
                wgt::FrontFace::Ccw => "ccw",
                wgt::FrontFace::Cw => "cw",
            }
            .to_owned(),
        ),
    );
    prim.insert(
        "cullMode".to_owned(),
        Value::String(
            match desc.primitive.cull_mode {
                None => "none",
                Some(wgt::Face::Front) => "front",
                Some(wgt::Face::Back) => "back",
            }
            .to_owned(),
        ),
    );
    if desc.primitive.unclipped_depth {
        prim.insert("unclippedDepth".to_owned(), Value::Bool(true));
    }
    d.insert("primitive".to_owned(), Value::Object(prim));

    if let Some(ds) = &desc.depth_stencil {
        let fmt = format_texture_format(ds.format)?;
        let mut ds_map = Map::new();
        ds_map.insert("format".to_owned(), Value::String(fmt.to_owned()));
        if let Some(dwe) = ds.depth_write_enabled {
            ds_map.insert("depthWriteEnabled".to_owned(), Value::Bool(dwe));
        }
        if let Some(dc) = ds.depth_compare {
            ds_map.insert(
                "depthCompare".to_owned(),
                Value::String(format_compare_function(dc).to_owned()),
            );
        }
        ds_map.insert(
            "stencilFront".to_owned(),
            translate_stencil_face(&ds.stencil.front),
        );
        ds_map.insert(
            "stencilBack".to_owned(),
            translate_stencil_face(&ds.stencil.back),
        );
        ds_map.insert("stencilReadMask".to_owned(), json!(ds.stencil.read_mask));
        ds_map.insert("stencilWriteMask".to_owned(), json!(ds.stencil.write_mask));
        ds_map.insert("depthBias".to_owned(), json!(ds.bias.constant));
        ds_map.insert("depthBiasSlopeScale".to_owned(), json!(ds.bias.slope_scale));
        ds_map.insert("depthBiasClamp".to_owned(), json!(ds.bias.clamp));
        d.insert("depthStencil".to_owned(), Value::Object(ds_map));
    }

    d.insert(
        "multisample".to_owned(),
        json!({
            "count": desc.multisample.count,
            "mask": desc.multisample.mask as u32,
            "alphaToCoverageEnabled": desc.multisample.alpha_to_coverage_enabled,
        }),
    );

    if let Some(fs) = &desc.fragment {
        let mut f = Map::new();
        if let Some(ep) = fs.stage.entry_point.as_deref() {
            f.insert("entryPoint".to_owned(), Value::String(ep.to_owned()));
        }
        if !fs.stage.constants.is_empty() {
            let mut constants = Map::new();
            for (k, val) in &fs.stage.constants {
                constants.insert(k.clone(), json!(*val));
            }
            f.insert("constants".to_owned(), Value::Object(constants));
        }
        let mut targets = Vec::with_capacity(fs.targets.len());
        for opt_t in fs.targets.iter() {
            match opt_t {
                None => targets.push(Value::Null),
                Some(t) => {
                    let fmt = format_texture_format(t.format)?;
                    let mut tm = Map::new();
                    tm.insert("format".to_owned(), Value::String(fmt.to_owned()));
                    if let Some(blend) = &t.blend {
                        tm.insert(
                            "blend".to_owned(),
                            json!({
                                "color": translate_blend_component(&blend.color),
                                "alpha": translate_blend_component(&blend.alpha),
                            }),
                        );
                    }
                    tm.insert("writeMask".to_owned(), json!(t.write_mask.bits() & 0x0f));
                    targets.push(Value::Object(tm));
                }
            }
        }
        f.insert("targets".to_owned(), Value::Array(targets));
        d.insert("fragment".to_owned(), Value::Object(f));
    }

    let mut ev = Map::new();
    ev.insert(
        "kind".to_owned(),
        Value::String("createRenderPipeline".to_owned()),
    );
    ev.insert("handleId".to_owned(), Value::String(handle_id.to_owned()));
    ev.insert(
        "layoutHandleId".to_owned(),
        Value::String(layout_handle_id.to_owned()),
    );
    if let Some(vm) = vertex_module_handle_id {
        ev.insert(
            "vertexShaderModuleHandleId".to_owned(),
            Value::String(vm.to_owned()),
        );
    }
    if let Some(fm) = fragment_module_handle_id {
        ev.insert(
            "fragmentShaderModuleHandleId".to_owned(),
            Value::String(fm.to_owned()),
        );
    }
    ev.insert("desc".to_owned(), Value::Object(d));
    Some(Value::Object(ev))
}

pub fn translate_create_blas(
    handle_id: &str,
    desc: &wgc::resource::BlasDescriptor<'_>,
    sizes: &wgt::BlasGeometrySizeDescriptors,
) -> Option<Value> {
    let wgt::BlasGeometrySizeDescriptors::Triangles { descriptors } = sizes else {
        return None;
    };
    let mut geoms = Vec::with_capacity(descriptors.len());
    for g in descriptors {
        let mut gm = Map::new();
        gm.insert(
            "vertexFormat".to_owned(),
            Value::String(format_vertex_format(g.vertex_format).to_owned()),
        );
        gm.insert("vertexCount".to_owned(), json!(g.vertex_count));
        gm.insert(
            "opaque".to_owned(),
            Value::Bool(
                g.flags
                    .contains(wgt::AccelerationStructureGeometryFlags::OPAQUE),
            ),
        );
        if let (Some(ifmt), Some(icount)) = (g.index_format, g.index_count) {
            gm.insert(
                "index".to_owned(),
                json!({
                    "format": format_index_format(ifmt),
                    "count": icount,
                }),
            );
        }
        geoms.push(Value::Object(gm));
    }
    let pref = if desc
        .flags
        .contains(wgt::AccelerationStructureFlags::PREFER_FAST_BUILD)
    {
        "fast-build"
    } else {
        "fast-trace"
    };
    let update = match desc.update_mode {
        wgt::AccelerationStructureUpdateMode::Build => "rebuild",
        wgt::AccelerationStructureUpdateMode::PreferUpdate => "refit",
    };
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert("geometries".to_owned(), Value::Array(geoms));
    d.insert("preference".to_owned(), Value::String(pref.to_owned()));
    d.insert("updateMode".to_owned(), Value::String(update.to_owned()));
    Some(json!({
        "kind": "createBlas",
        "handleId": handle_id,
        "desc": Value::Object(d),
    }))
}

pub fn translate_create_tlas(handle_id: &str, desc: &wgc::resource::TlasDescriptor<'_>) -> Value {
    let pref = if desc
        .flags
        .contains(wgt::AccelerationStructureFlags::PREFER_FAST_BUILD)
    {
        "fast-build"
    } else {
        "fast-trace"
    };
    let update = match desc.update_mode {
        wgt::AccelerationStructureUpdateMode::Build => "rebuild",
        wgt::AccelerationStructureUpdateMode::PreferUpdate => "refit",
    };
    let mut d = Map::new();
    if let Some(label) = desc.label.as_deref() {
        d.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    d.insert("maxInstances".to_owned(), json!(desc.max_instances));
    d.insert("preference".to_owned(), Value::String(pref.to_owned()));
    d.insert("updateMode".to_owned(), Value::String(update.to_owned()));
    json!({
        "kind": "createTlas",
        "handleId": handle_id,
        "desc": Value::Object(d),
    })
}

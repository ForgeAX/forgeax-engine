//! WebGPU `GPUSupportedLimits` / `GPUFeatureName` projection of wgpu limits and features.

use serde_json::{Map, Value};

/// Every WebGPU limit plus the Ray Query acceleration-structure limits the RHI reads.
macro_rules! limit_table {
    ($macro:ident) => {
        $macro! {
            "maxTextureDimension1D" => max_texture_dimension_1d,
            "maxTextureDimension2D" => max_texture_dimension_2d,
            "maxTextureDimension3D" => max_texture_dimension_3d,
            "maxTextureArrayLayers" => max_texture_array_layers,
            "maxBindGroups" => max_bind_groups,
            "maxBindGroupsPlusVertexBuffers" => max_bind_groups_plus_vertex_buffers,
            "maxBindingsPerBindGroup" => max_bindings_per_bind_group,
            "maxDynamicUniformBuffersPerPipelineLayout" => max_dynamic_uniform_buffers_per_pipeline_layout,
            "maxDynamicStorageBuffersPerPipelineLayout" => max_dynamic_storage_buffers_per_pipeline_layout,
            "maxSampledTexturesPerShaderStage" => max_sampled_textures_per_shader_stage,
            "maxSamplersPerShaderStage" => max_samplers_per_shader_stage,
            "maxStorageBuffersPerShaderStage" => max_storage_buffers_per_shader_stage,
            "maxStorageTexturesPerShaderStage" => max_storage_textures_per_shader_stage,
            "maxUniformBuffersPerShaderStage" => max_uniform_buffers_per_shader_stage,
            "maxUniformBufferBindingSize" => max_uniform_buffer_binding_size,
            "maxStorageBufferBindingSize" => max_storage_buffer_binding_size,
            "minUniformBufferOffsetAlignment" => min_uniform_buffer_offset_alignment,
            "minStorageBufferOffsetAlignment" => min_storage_buffer_offset_alignment,
            "maxVertexBuffers" => max_vertex_buffers,
            "maxBufferSize" => max_buffer_size,
            "maxVertexAttributes" => max_vertex_attributes,
            "maxVertexBufferArrayStride" => max_vertex_buffer_array_stride,
            "maxInterStageShaderVariables" => max_inter_stage_shader_variables,
            "maxColorAttachments" => max_color_attachments,
            "maxColorAttachmentBytesPerSample" => max_color_attachment_bytes_per_sample,
            "maxComputeWorkgroupStorageSize" => max_compute_workgroup_storage_size,
            "maxComputeInvocationsPerWorkgroup" => max_compute_invocations_per_workgroup,
            "maxComputeWorkgroupSizeX" => max_compute_workgroup_size_x,
            "maxComputeWorkgroupSizeY" => max_compute_workgroup_size_y,
            "maxComputeWorkgroupSizeZ" => max_compute_workgroup_size_z,
            "maxComputeWorkgroupsPerDimension" => max_compute_workgroups_per_dimension,
            "maxImmediateSize" => max_immediate_size,
            "maxBlasGeometryCount" => max_blas_geometry_count,
            "maxBlasPrimitiveCount" => max_blas_primitive_count,
            "maxTlasInstanceCount" => max_tlas_instance_count,
            "maxAccelerationStructuresPerShaderStage" => max_acceleration_structures_per_shader_stage,
        }
    };
}

/// The wgpu extension feature name exposed beside the WebGPU feature names.
pub const RAY_QUERY_FEATURE: &str = "wgpu-ray-query";

pub fn limits_to_json(limits: &wgpu::Limits) -> String {
    let mut out = Map::new();
    macro_rules! put {
        ($($name:literal => $field:ident,)+) => {
            $(out.insert($name.to_owned(), Value::from(limits.$field as f64));)+
        };
    }
    limit_table!(put);
    Value::Object(out).to_string()
}

/// Apply `requiredLimits` over `base`. Unknown names and values the adapter cannot satisfy
/// are rejected, matching `GPUAdapter.requestDevice`.
pub fn apply_required_limits(
    base: &mut wgpu::Limits,
    adapter: &wgpu::Limits,
    required: &Map<String, Value>,
) -> Result<(), String> {
    for (name, value) in required {
        let Some(number) = value.as_f64() else {
            continue;
        };
        macro_rules! set {
            ($($name:literal => $field:ident,)+) => {
                match name.as_str() {
                    $($name => {
                        let supported = adapter.$field as f64;
                        let current = base.$field as f64;
                        let lower_is_better = $name.starts_with("min");
                        if (lower_is_better && number < supported) || (!lower_is_better && number > supported) {
                            return Err(format!("requiredLimits.{name} = {number} exceeds the adapter limit {supported}"));
                        }
                        if (lower_is_better && number < current) || (!lower_is_better && number > current) {
                            base.$field = number as _;
                        }
                    },)+
                    _ => return Err(format!("requiredLimits has unknown limit '{name}'")),
                }
            };
        }
        limit_table!(set);
    }
    Ok(())
}

/// WebGPU feature names supported by `features`, plus `wgpu-ray-query`.
pub fn feature_names(features: wgpu::Features) -> Vec<String> {
    let mut names: Vec<String> = features
        .iter()
        .filter_map(|flag| flag.as_str())
        .filter(|name| !name.starts_with("wgpu-") || *name == RAY_QUERY_FEATURE)
        .map(str::to_owned)
        .collect();
    names.sort();
    names
}

pub fn parse_feature(name: &str) -> Result<wgpu::Features, String> {
    name.parse::<wgpu::Features>()
        .map_err(|()| format!("requiredFeatures has unknown feature '{name}'"))
}

use super::model::{AccelerationStructureLimits, EnvironmentSnapshot, FeatureSnapshot};
use super::oracle::{approximately_equal, intersect_triangle, Ray, Triangle};
use crate::device::{
    compact_blas_blocking, create_bind_group_entries, create_compute_pipeline_wgsl,
    create_native_instance, create_readback_buffer, create_storage_and_readback, map_readback_pod,
    request_native_device, select_native_adapter, REQUIRED_BACKEND_NAME,
};
use crate::{NativeCapabilities, NativeError, WGPU_VERSION};
use bytemuck::{Pod, Zeroable};
use glam::{Mat4, Vec3};
use std::mem;
use std::process::Command;
use std::time::{Duration, Instant};
use wgpu::util::{BufferInitDescriptor, DeviceExt};

const WGPU_TAG_COMMIT: &str = "40f4a34ebaf56f9a046231f54125ad046239d3f3";
const RAY_COUNT: usize = 4;
const OBSERVATION_SIZE: usize = 176;
const UNIT_TRIANGLE: [f32; 9] = [-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0];
const DEFAULT_AS_FLAGS: wgpu::AccelerationStructureFlags =
    wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE;
const DEFAULT_UPDATE: wgpu::AccelerationStructureUpdateMode =
    wgpu::AccelerationStructureUpdateMode::Build;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct InputRay {
    origin_t_min: [f32; 4],
    direction_t_max: [f32; 4],
    flags_mask: [u32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct AabbPrimitive {
    minimum: [f32; 3],
    maximum: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct PaddedAabbPrimitive {
    primitive: AabbPrimitive,
    padding: [f32; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct GpuObservation {
    pub kind: u32,
    pub t: f32,
    pub instance_custom_data: u32,
    pub instance_index: u32,
    pub sbt_record_offset: u32,
    pub geometry_index: u32,
    pub primitive_index: u32,
    _barycentric_alignment: u32,
    pub barycentrics: [f32; 2],
    pub front_face: u32,
    _matrix_alignment: u32,
    pub object_to_world: [[f32; 4]; 4],
    pub world_to_object: [[f32; 4]; 4],
}

#[derive(Debug, Clone, Copy)]
pub enum BuildSchedule {
    OneEncoder,
    OrderedCommandBuffers,
    SeparateSubmitAndPoll,
}

impl BuildSchedule {
    pub const fn name(self) -> &'static str {
        match self {
            Self::OneEncoder => "one-encoder",
            Self::OrderedCommandBuffers => "ordered-command-buffers",
            Self::SeparateSubmitAndPoll => "separate-submit-and-poll",
        }
    }
}

pub struct CoreRunEvidence {
    pub schedule: BuildSchedule,
    pub iterations: u32,
    pub observation_hash: String,
    pub first_observations: Vec<GpuObservation>,
    pub duration: Duration,
}

struct RebuildOutcome {
    observations: Option<Vec<GpuObservation>>,
    validation: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub enum TriangleVariant {
    NonIndexed,
    Uint16Indexed,
    Uint32Indexed,
    Prefixed,
    PaddedStride,
    Float16x4,
    BlasTransform,
    PreferUpdate,
}

impl TriangleVariant {
    pub const fn name(self) -> &'static str {
        match self {
            Self::NonIndexed => "non-indexed",
            Self::Uint16Indexed => "uint16-indexed",
            Self::Uint32Indexed => "uint32-indexed",
            Self::Prefixed => "prefixed",
            Self::PaddedStride => "padded-stride",
            Self::Float16x4 => "float16x4",
            Self::BlasTransform => "blas-transform",
            Self::PreferUpdate => "prefer-update",
        }
    }
}

pub struct GpuHarness {
    pub environment: EnvironmentSnapshot,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
}

struct ReferenceScene {
    vertices: wgpu::Buffer,
    indices: wgpu::Buffer,
    blas: wgpu::Blas,
    tlas: wgpu::Tlas,
    geometry_size: wgpu::BlasTriangleGeometrySizeDescriptor,
    query: QueryResources,
}

impl GpuHarness {
    pub fn run_performance(
        &self,
        side: u32,
        ray_count: u32,
        compact: bool,
        evidence_directory: &std::path::Path,
    ) -> Result<serde_json::Value, String> {
        super::performance::run(
            &self.device,
            &self.queue,
            side,
            ray_count,
            compact,
            evidence_directory,
        )
    }

    pub async fn create() -> Result<Self, NativeError> {
        let instance = create_native_instance()?;
        let selected = select_native_adapter(&instance, None).await?;
        let environment = environment_snapshot(
            selected.capabilities.clone(),
            selected.features,
            &selected.limits,
        );
        if !selected
            .features
            .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
        {
            return Err(NativeError::RayQueryUnsupported {
                detail: format!(
                    "adapter '{}' does not expose EXPERIMENTAL_RAY_QUERY",
                    selected.capabilities.adapter.name
                ),
                capabilities: Box::new(selected.capabilities),
            });
        }
        let optional = wgpu::Features::EXPERIMENTAL_RAY_HIT_VERTEX_RETURN
            | wgpu::Features::EXTENDED_ACCELERATION_STRUCTURE_VERTEX_FORMATS
            | wgpu::Features::ACCELERATION_STRUCTURE_BINDING_ARRAY
            | wgpu::Features::TIMESTAMP_QUERY
            | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS;
        let required_features =
            wgpu::Features::EXPERIMENTAL_RAY_QUERY | (selected.features & optional);
        let mut required_limits =
            wgpu::Limits::default().using_minimum_supported_acceleration_structure_values();
        if required_features.contains(wgpu::Features::ACCELERATION_STRUCTURE_BINDING_ARRAY) {
            required_limits.max_binding_array_elements_per_shader_stage = selected
                .limits
                .max_binding_array_elements_per_shader_stage
                .min(2);
            required_limits.max_binding_array_acceleration_structure_elements_per_shader_stage =
                selected
                    .limits
                    .max_binding_array_acceleration_structure_elements_per_shader_stage
                    .min(2);
        }
        let (device, queue) =
            request_native_device(&selected.adapter, required_features, required_limits).await?;
        Ok(Self {
            environment,
            adapter: selected.adapter,
            device,
            queue,
        })
    }

    fn encoder(&self, label: &str) -> wgpu::CommandEncoder {
        self.device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some(label) })
    }

    fn poll_wait(&self, context: &str) -> Result<(), String> {
        self.device
            .poll(wgpu::PollType::wait_indefinitely())
            .map(|_| ())
            .map_err(|error| format!("{context} poll failed: {error}"))
    }

    fn blas_input(&self, label: &str, bytes: &[u8]) -> wgpu::Buffer {
        self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some(label),
            contents: bytes,
            usage: wgpu::BufferUsages::BLAS_INPUT,
        })
    }

    fn make_triangle_blas(
        &self,
        label: &str,
        descriptors: Vec<wgpu::BlasTriangleGeometrySizeDescriptor>,
        flags: wgpu::AccelerationStructureFlags,
        update_mode: wgpu::AccelerationStructureUpdateMode,
    ) -> wgpu::Blas {
        self.device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some(label),
                flags,
                update_mode,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors },
        )
    }

    fn make_default_blas(
        &self,
        label: &str,
        descriptors: Vec<wgpu::BlasTriangleGeometrySizeDescriptor>,
    ) -> wgpu::Blas {
        self.make_triangle_blas(label, descriptors, DEFAULT_AS_FLAGS, DEFAULT_UPDATE)
    }

    fn make_aabb_blas(
        &self,
        label: &str,
        primitive_count: u32,
    ) -> (wgpu::BlasAABBGeometrySizeDescriptor, wgpu::Blas) {
        let size = wgpu::BlasAABBGeometrySizeDescriptor {
            primitive_count,
            flags: wgpu::AccelerationStructureGeometryFlags::empty(),
        };
        let blas = self.device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some(label),
                flags: DEFAULT_AS_FLAGS,
                update_mode: DEFAULT_UPDATE,
            },
            wgpu::BlasGeometrySizeDescriptors::AABBs {
                descriptors: vec![size.clone()],
            },
        );
        (size, blas)
    }

    fn make_single_tlas(
        &self,
        label: &str,
        blas: &wgpu::Blas,
        custom_data: u32,
        flags: wgpu::AccelerationStructureFlags,
        update_mode: wgpu::AccelerationStructureUpdateMode,
    ) -> wgpu::Tlas {
        let mut tlas = self.device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some(label),
            max_instances: 1,
            flags,
            update_mode,
        });
        tlas[0] = Some(wgpu::TlasInstance::new(
            blas,
            affine_rows(Mat4::IDENTITY),
            custom_data,
            0xff,
        ));
        tlas
    }

    fn make_default_tlas(&self, label: &str, blas: &wgpu::Blas, custom_data: u32) -> wgpu::Tlas {
        self.make_single_tlas(label, blas, custom_data, DEFAULT_AS_FLAGS, DEFAULT_UPDATE)
    }

    fn make_unit_scene(
        &self,
        tag: &str,
        geom_flags: wgpu::AccelerationStructureGeometryFlags,
        custom_data: u32,
    ) -> (
        wgpu::Buffer,
        wgpu::BlasTriangleGeometrySizeDescriptor,
        wgpu::Blas,
        wgpu::Tlas,
    ) {
        let vertex_buffer = self.blas_input(
            &format!("forgeax conformance {tag} vertices"),
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let size = unit_triangle_size(geom_flags);
        let blas = self.make_default_blas(
            &format!("forgeax conformance {tag} BLAS"),
            vec![size.clone()],
        );
        let tlas = self.make_default_tlas(
            &format!("forgeax conformance {tag} TLAS"),
            &blas,
            custom_data,
        );
        (vertex_buffer, size, blas, tlas)
    }

    fn submit_checked(
        &self,
        context: &str,
        encode: impl FnOnce(&mut wgpu::CommandEncoder),
    ) -> Result<(), String> {
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut encoder = self.encoder(context);
        encode(&mut encoder);
        self.queue.submit(Some(encoder.finish()));
        self.poll_wait(context)?;
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("{context} validation: {error}"));
        }
        Ok(())
    }

    fn query_observations(
        &self,
        context: &str,
        tlas: &wgpu::Tlas,
        rays: &[InputRay],
        shader: Option<&'static str>,
        encode_builds: impl FnOnce(&mut wgpu::CommandEncoder),
    ) -> Result<Vec<GpuObservation>, String> {
        let resources = match shader {
            Some(source) => QueryResources::create_with_shader(&self.device, tlas, rays, source),
            None => QueryResources::create(&self.device, tlas, rays),
        };
        self.submit_checked(context, |encoder| {
            encode_builds(encoder);
            resources.encode_query(encoder);
        })?;
        map_observations(&self.device, &resources.readback)
    }

    fn query_one(
        &self,
        context: &str,
        tlas: &wgpu::Tlas,
        ray: InputRay,
        encode_builds: impl FnOnce(&mut wgpu::CommandEncoder),
    ) -> Result<GpuObservation, String> {
        self.query_observations(context, tlas, &[ray], None, encode_builds)?
            .into_iter()
            .next()
            .ok_or_else(|| format!("{context} produced no observation"))
    }

    fn capture_validation_and_probe(
        &self,
        context: &str,
        accepted_err: &str,
        probe_variant: TriangleVariant,
        probe_label: &str,
        trigger: impl FnOnce(),
    ) -> Result<String, String> {
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        trigger();
        self.poll_wait(context)?;
        let validation = pollster::block_on(scope.pop()).ok_or_else(|| accepted_err.to_string())?;
        self.run_triangle_variant(probe_variant)
            .map_err(|error| format!("device health probe failed after {probe_label}: {error}"))?;
        Ok(format!("validation captured; device healthy: {validation}"))
    }

    pub async fn validate_feature_disabled_boundary(&self) -> Result<String, String> {
        let (device, queue) = self
            .adapter
            .request_device(&wgpu::DeviceDescriptor {
                label: Some("forgeax Ray Query feature-disabled validation device"),
                required_features: wgpu::Features::empty(),
                required_limits: wgpu::Limits::default(),
                memory_hints: wgpu::MemoryHints::Performance,
                trace: wgpu::Trace::Off,
                experimental_features: wgpu::ExperimentalFeatures::disabled(),
            })
            .await
            .map_err(|error| format!("failed to request feature-disabled device: {error}"))?;
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let _invalid = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("feature-disabled BLAS input"),
            size: 64,
            usage: wgpu::BufferUsages::BLAS_INPUT,
            mapped_at_creation: false,
        });
        device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| format!("feature-disabled device poll failed: {error}"))?;
        let validation = scope
            .pop()
            .await
            .ok_or_else(|| "BLAS_INPUT without EXPERIMENTAL_RAY_QUERY was accepted".to_string())?;

        let health = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("feature-disabled health probe"),
            size: 4,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        queue.write_buffer(&health, 0, &[1, 2, 3, 4]);
        device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| format!("device health probe failed: {error}"))?;
        Ok(format!("validation captured; device healthy: {validation}"))
    }

    pub fn run_core_schedule(
        &self,
        schedule: BuildSchedule,
        iterations: u32,
    ) -> Result<CoreRunEvidence, String> {
        let scene = ReferenceScene::create(self)?;
        let started = Instant::now();
        let mut first_observations = Vec::new();
        let mut expected_hash = None;
        for iteration in 0..iterations {
            let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
            self.execute_schedule(&scene, schedule)?;
            self.poll_wait(&format!("{} iteration {iteration}", schedule.name()))?;
            if let Some(error) = pollster::block_on(scope.pop()) {
                return Err(format!(
                    "{} iteration {iteration} validation: {error}",
                    schedule.name()
                ));
            }
            let observations = map_observations(&self.device, &scene.query.readback)?;
            validate_reference_observations(&observations)?;
            let hash = hash_observations(&observations);
            match expected_hash {
                Some(expected) if expected != hash => {
                    return Err(format!(
                        "{} iteration {iteration} produced stale hash {hash:016x}, expected {expected:016x}",
                        schedule.name()
                    ));
                }
                None => {
                    expected_hash = Some(hash);
                    first_observations = observations;
                }
                _ => {}
            }
        }
        Ok(CoreRunEvidence {
            schedule,
            iterations,
            observation_hash: format!("{:016x}", expected_hash.unwrap_or(0)),
            first_observations,
            duration: started.elapsed(),
        })
    }

    pub fn run_triangle_variant(&self, variant: TriangleVariant) -> Result<GpuObservation, String> {
        let prefix = [20.0_f32, 20.0, 0.0, 21.0, 20.0, 0.0, 20.0, 21.0, 0.0];
        let mut vertex_bytes = bytemuck::cast_slice(&UNIT_TRIANGLE).to_vec();
        let vertex_count = 3;
        let mut first_vertex = 0;
        let mut vertex_stride = mem::size_of::<[f32; 3]>() as u64;
        let mut vertex_format = wgpu::VertexFormat::Float32x3;
        let mut index_bytes = None;
        let mut index_format = None;
        let mut index_count = None;
        let mut first_index = None;
        let mut ray_origin = Vec3::new(0.0, 0.0, 2.0);
        let mut blas_flags = DEFAULT_AS_FLAGS;
        let mut tlas_flags = DEFAULT_AS_FLAGS;
        let mut update_mode = DEFAULT_UPDATE;
        let mut transform_values = None;
        match variant {
            TriangleVariant::NonIndexed => {}
            TriangleVariant::Uint16Indexed => {
                index_bytes = Some(bytemuck::cast_slice(&[0_u16, 1, 2]).to_vec());
                index_format = Some(wgpu::IndexFormat::Uint16);
                index_count = Some(3);
                first_index = Some(0);
            }
            TriangleVariant::Uint32Indexed => {
                index_bytes = Some(bytemuck::cast_slice(&[0_u32, 1, 2]).to_vec());
                index_format = Some(wgpu::IndexFormat::Uint32);
                index_count = Some(3);
                first_index = Some(0);
            }
            TriangleVariant::Prefixed => {
                let mut values = prefix.to_vec();
                values.extend_from_slice(&UNIT_TRIANGLE);
                vertex_bytes = bytemuck::cast_slice(&values).to_vec();
                first_vertex = 3;
                index_bytes = Some(bytemuck::cast_slice(&[0_u32, 0, 0, 0, 1, 2]).to_vec());
                index_format = Some(wgpu::IndexFormat::Uint32);
                index_count = Some(3);
                first_index = Some(3);
            }
            TriangleVariant::PaddedStride => {
                let padded = [
                    [-1.0_f32, -1.0, 0.0, 91.0],
                    [1.0, -1.0, 0.0, 92.0],
                    [0.0, 1.0, 0.0, 93.0],
                ];
                vertex_bytes = bytemuck::cast_slice(&padded).to_vec();
                vertex_stride = mem::size_of::<[f32; 4]>() as u64;
            }
            TriangleVariant::Float16x4 => {
                let vertices: [[u16; 4]; 3] = [
                    [0xbc00, 0xbc00, 0, 0x3c00],
                    [0x3c00, 0xbc00, 0, 0x4000],
                    [0, 0x3c00, 0, 0x4200],
                ];
                vertex_bytes = bytemuck::cast_slice(&vertices).to_vec();
                vertex_stride = mem::size_of::<[u16; 4]>() as u64;
                vertex_format = wgpu::VertexFormat::Float16x4;
            }
            TriangleVariant::BlasTransform => {
                ray_origin.x = 3.0;
                blas_flags |= wgpu::AccelerationStructureFlags::USE_TRANSFORM;
                transform_values = Some(affine_rows(Mat4::from_translation(Vec3::new(
                    3.0, 0.0, 0.0,
                ))));
            }
            TriangleVariant::PreferUpdate => {
                blas_flags |= wgpu::AccelerationStructureFlags::ALLOW_UPDATE;
                tlas_flags |= wgpu::AccelerationStructureFlags::ALLOW_UPDATE;
                update_mode = wgpu::AccelerationStructureUpdateMode::PreferUpdate;
            }
        }
        let vertex_buffer = self.blas_input("forgeax conformance variant vertices", &vertex_bytes);
        let index_buffer = index_bytes
            .as_ref()
            .map(|bytes| self.blas_input("forgeax conformance variant indices", bytes));
        let transform_buffer = transform_values.as_ref().map(|values| {
            self.blas_input(
                "forgeax conformance BLAS transform",
                bytemuck::cast_slice(values),
            )
        });
        let geometry_size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format,
            vertex_count,
            index_format,
            index_count,
            flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let blas = self.make_triangle_blas(
            "forgeax conformance variant BLAS",
            vec![geometry_size.clone()],
            blas_flags,
            update_mode,
        );
        let tlas = self.make_single_tlas(
            "forgeax conformance variant TLAS",
            &blas,
            0x00_12_34,
            tlas_flags,
            update_mode,
        );
        let build_entry = wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                size: &geometry_size,
                vertex_buffer: &vertex_buffer,
                first_vertex,
                vertex_stride,
                index_buffer: index_buffer.as_ref(),
                first_index,
                transform_buffer: transform_buffer.as_ref(),
                transform_buffer_offset: transform_buffer.as_ref().map(|_| 0),
            }]),
        };
        let ray = input_ray(ray_origin, Vec3::NEG_Z, 0xff);
        let observation = self.query_one(variant.name(), &tlas, ray, |encoder| {
            encoder.build_acceleration_structures([&build_entry], [&tlas]);
        })?;
        let expected = unit_triangle_oracle(ray_origin.x)
            .ok_or_else(|| format!("{} CPU oracle missed", variant.name()))?;
        verify_triangle_hit(variant.name(), &observation, &expected)?;
        Ok(observation)
    }

    pub fn run_multi_geometry(&self) -> Result<GpuObservation, String> {
        let far_vertices: [f32; 9] = [20.0, 20.0, 0.0, 21.0, 20.0, 0.0, 20.0, 21.0, 0.0];
        let far_buffer = self.blas_input(
            "forgeax conformance far geometry",
            bytemuck::cast_slice(&far_vertices),
        );
        let target_buffer = self.blas_input(
            "forgeax conformance target geometry",
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let opaque = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let geometry_sizes = [opaque.clone(), opaque];
        let blas = self.make_default_blas(
            "forgeax conformance multi-geometry BLAS",
            geometry_sizes.to_vec(),
        );
        let tlas = self.make_default_tlas("forgeax conformance multi-geometry TLAS", &blas, 0);
        let build_entry = wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![
                triangle_geometry(&geometry_sizes[0], &far_buffer),
                triangle_geometry(&geometry_sizes[1], &target_buffer),
            ]),
        };
        let observation = self.query_one(
            "multi-geometry",
            &tlas,
            input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
            |encoder| {
                encoder.build_acceleration_structures([&build_entry], [&tlas]);
            },
        )?;
        if observation.kind != 1
            || observation.geometry_index != 1
            || observation.primitive_index != 0
        {
            return Err(format!(
                "multi-geometry observation mismatch: {observation:?}"
            ));
        }
        Ok(observation)
    }

    pub fn validate_descriptor_mismatch(&self) -> Result<String, String> {
        let vertex_buffer = self.blas_input(
            "forgeax conformance mismatch vertices",
            bytemuck::cast_slice(&[0.0_f32; 9]),
        );
        let size = wgpu::BlasTriangleGeometrySizeDescriptor {
            index_format: Some(wgpu::IndexFormat::Uint32),
            index_count: Some(3),
            ..unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE)
        };
        let blas = self.make_default_blas("forgeax conformance mismatch BLAS", vec![size.clone()]);
        let entry = single_triangle_build(&blas, &size, &vertex_buffer);
        self.capture_validation_and_probe(
            "descriptor mismatch",
            "descriptor mismatch was accepted",
            TriangleVariant::Uint32Indexed,
            "mismatch",
            || {
                let mut encoder = self.encoder("forgeax conformance descriptor mismatch");
                encoder.build_acceleration_structures([&entry], []);
                self.queue.submit(Some(encoder.finish()));
            },
        )
    }

    pub fn validate_limit_overflow(&self) -> Result<String, String> {
        let maximum = self.environment.limits.max_tlas_instance_count;
        let detail = self.capture_validation_and_probe(
            "limit overflow",
            &format!("TLAS max_instances {} was accepted", maximum + 1),
            TriangleVariant::NonIndexed,
            "overflow",
            || {
                let _invalid = self.device.create_tlas(&wgpu::CreateTlasDescriptor {
                    label: Some("forgeax conformance TLAS limit overflow"),
                    max_instances: maximum.saturating_add(1),
                    flags: DEFAULT_AS_FLAGS,
                    update_mode: DEFAULT_UPDATE,
                });
            },
        )?;
        Ok(format!("maxTlasInstanceCount={maximum}; {detail}"))
    }

    pub fn run_candidate_semantics(&self) -> Result<Vec<GpuObservation>, String> {
        let (vertex_buffer, size, blas, tlas) = self.make_unit_scene(
            "candidate",
            wgpu::AccelerationStructureGeometryFlags::empty(),
            0x00_ab_cd,
        );
        let build_entry = single_triangle_build(&blas, &size, &vertex_buffer);
        let base = input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff);
        let mut rays = [base; 9];
        for (ray, flags_mask) in rays.iter_mut().zip([
            [0x00, 0xff, 0, 0],
            [0x00, 0xff, 1, 0],
            [0x00, 0xff, 2, 0],
            [0x20, 0xff, 0, 0],
            [0x10, 0xff, 0, 0],
            [0x100, 0xff, 0, 0],
            [0x01, 0xff, 0, 0],
            [0x02, 0xff, 0, 0],
            [0x04, 0xff, 0, 0],
        ]) {
            ray.flags_mask = flags_mask;
        }
        let observations = self.query_observations(
            "candidate semantics",
            &tlas,
            &rays,
            Some(include_str!("candidate_observation.wgsl")),
            |encoder| {
                encoder.build_acceleration_structures([&build_entry], [&tlas]);
            },
        )?;
        if observations.len() != rays.len() {
            return Err(format!(
                "candidate semantics expected {} observations, got {}",
                rays.len(),
                observations.len()
            ));
        }
        Ok(observations)
    }

    pub fn run_tlas_replacement(&self) -> Result<Vec<GpuObservation>, String> {
        let second_vertices: [f32; 9] = [2.0, -1.0, 0.0, 4.0, -1.0, 0.0, 3.0, 1.0, 0.0];
        let first_buffer = self.blas_input(
            "forgeax conformance replacement first vertices",
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let second_buffer = self.blas_input(
            "forgeax conformance replacement second vertices",
            bytemuck::cast_slice(&second_vertices),
        );
        let size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let first_blas = self.make_default_blas(
            "forgeax conformance replacement first BLAS",
            vec![size.clone()],
        );
        let second_blas = self.make_default_blas(
            "forgeax conformance replacement second BLAS",
            vec![size.clone()],
        );
        let first_entry = single_triangle_build(&first_blas, &size, &first_buffer);
        let second_entry = single_triangle_build(&second_blas, &size, &second_buffer);
        let mut tlas =
            self.make_default_tlas("forgeax conformance replacement TLAS", &first_blas, 0);
        tlas[0]
            .as_mut()
            .expect("replacement slot is populated")
            .set_blas(&second_blas);
        let rays = [
            input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
            input_ray(Vec3::new(3.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
        ];
        let observations =
            self.query_observations("replacement", &tlas, &rays, None, |encoder| {
                encoder.build_acceleration_structures([&first_entry, &second_entry], [&tlas]);
            })?;
        if observations[0].kind != 0 || observations[1].kind != 1 {
            return Err(format!(
                "replacement observation mismatch: {observations:?}"
            ));
        }
        Ok(observations)
    }

    pub fn run_fragment_query(&self) -> Result<[u32; 4], String> {
        let (vertex_buffer, size, blas, tlas) = self.make_unit_scene(
            "fragment",
            wgpu::AccelerationStructureGeometryFlags::OPAQUE,
            0x00_a1_b2,
        );
        let build_entry = single_triangle_build(&blas, &size, &vertex_buffer);
        let shader = self
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("forgeax conformance fragment observation shader"),
                source: wgpu::ShaderSource::Wgsl(include_str!("fragment_observation.wgsl").into()),
            });
        let pipeline = self
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("forgeax conformance fragment Ray Query"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vertex_main"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fragment_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba32Uint,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
        let bindings = create_bind_group_entries(
            &self.device,
            "forgeax conformance fragment bindings",
            &pipeline.get_bind_group_layout(0),
            &[(0, wgpu::BindingResource::AccelerationStructure(&tlas))],
        );
        let extent_1x1 = wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        };
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("forgeax conformance fragment output"),
            size: extent_1x1,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba32Uint,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let readback = readback_buffer(&self.device, "forgeax conformance fragment readback", 256);
        self.submit_checked("fragment query", |encoder| {
            encoder.build_acceleration_structures([&build_entry], [&tlas]);
            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("forgeax conformance fragment pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                pass.set_pipeline(&pipeline);
                pass.set_bind_group(0, Some(&bindings), &[]);
                pass.draw(0..3, 0..1);
            }
            encoder.copy_texture_to_buffer(
                texture.as_image_copy(),
                wgpu::TexelCopyBufferInfo {
                    buffer: &readback,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(256),
                        rows_per_image: Some(1),
                    },
                },
                extent_1x1,
            );
        })?;
        let words: Vec<u32> = map_readback(&self.device, &readback, "fragment", Some(16))?;
        words
            .try_into()
            .map_err(|_| "fragment readback was not four words".to_string())
    }

    pub fn run_synchronized_blas_rebuild(&self) -> Result<Vec<GpuObservation>, String> {
        let outcome = self.execute_blas_rebuild(true)?;
        let observations = outcome
            .observations
            .ok_or_else(|| "synchronized rebuild produced no observations".to_string())?;
        if observations[0].kind != 0 || observations[1].kind != 1 {
            return Err(format!(
                "synchronized rebuild observation mismatch: {observations:?}"
            ));
        }
        Ok(observations)
    }

    pub fn validate_unsynchronized_blas_rebuild(&self) -> Result<String, String> {
        let outcome = self.execute_blas_rebuild(false)?;
        let validation = outcome
            .validation
            .ok_or_else(|| "BLAS rebuild without TLAS rebuild was accepted".to_string())?;
        self.run_triangle_variant(TriangleVariant::NonIndexed)
            .map_err(|error| format!("device health probe failed after stale TLAS: {error}"))?;
        Ok(format!("validation captured; device healthy: {validation}"))
    }

    pub fn run_aabb_candidate(&self) -> Result<GpuObservation, String> {
        let primitive = AabbPrimitive {
            minimum: [-1.0, -1.0, 0.0],
            maximum: [1.0, 1.0, 1.0],
        };
        let aabb_buffer = self.blas_input(
            "forgeax conformance AABB input",
            bytemuck::bytes_of(&primitive),
        );
        self.execute_aabb_query(&aabb_buffer, 1, mem::size_of::<AabbPrimitive>() as u64, 0)
    }

    pub fn run_tlas_binding_array(&self) -> Result<Vec<GpuObservation>, String> {
        let scene = ReferenceScene::create(self)?;
        let mut second = self.make_default_tlas(
            "forgeax conformance array second TLAS",
            &scene.blas,
            0x00_c3_d4,
        );
        second[0] = Some(wgpu::TlasInstance::new(
            &scene.blas,
            affine_rows(Mat4::from_translation(Vec3::new(0.0, 0.0, 0.5))),
            0x00_c3_d4,
            0xff,
        ));
        let ray = input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff);
        let resources = QueryResources::create_with_scenes(
            &self.device,
            &[&scene.tlas, &second],
            &[ray, ray],
            include_str!("binding_array_observation.wgsl"),
        );
        self.submit_checked("TLAS array", |encoder| {
            encode_build(encoder, &scene);
            encoder.build_acceleration_structures([], [&second]);
            resources.encode_query_groups(encoder, 2);
        })?;
        let observations = map_observations(&self.device, &resources.readback)?;
        for (index, (data, t)) in [(0x00_a1_b2, 2.0), (0x00_c3_d4, 1.5)]
            .into_iter()
            .enumerate()
        {
            let hit = &observations[index];
            if hit.kind != 1
                || hit.instance_custom_data != data
                || !approximately_equal(hit.t, t)
                || hit.primitive_index != 0
                || hit.geometry_index != 0
                || !approximately_equal(hit.barycentrics[0], 0.25)
                || !approximately_equal(hit.barycentrics[1], 0.5)
            {
                return Err(format!("TLAS array element {index} mismatch: {hit:?}"));
            }
        }
        Ok(observations)
    }

    pub fn run_multiple_aabb_stride(&self) -> Result<GpuObservation, String> {
        let primitives = [
            PaddedAabbPrimitive {
                primitive: AabbPrimitive {
                    minimum: [4.0, -1.0, 0.0],
                    maximum: [6.0, 1.0, 1.0],
                },
                padding: [0.0; 2],
            },
            PaddedAabbPrimitive {
                primitive: AabbPrimitive {
                    minimum: [-1.0, -1.0, 0.0],
                    maximum: [1.0, 1.0, 1.0],
                },
                padding: [0.0; 2],
            },
        ];
        let mut bytes = 0_u64.to_ne_bytes().to_vec();
        bytes.extend_from_slice(bytemuck::cast_slice(&primitives));
        let aabb_buffer = self.blas_input("forgeax conformance padded AABB input", &bytes);
        self.execute_aabb_query(
            &aabb_buffer,
            2,
            mem::size_of::<PaddedAabbPrimitive>() as u64,
            8,
        )
    }

    fn execute_aabb_query(
        &self,
        aabb_buffer: &wgpu::Buffer,
        primitive_count: u32,
        stride: u64,
        primitive_offset: u32,
    ) -> Result<GpuObservation, String> {
        let (size, blas) = self.make_aabb_blas("forgeax conformance AABB BLAS", primitive_count);
        let tlas = self.make_default_tlas("forgeax conformance AABB TLAS", &blas, 0);
        let build_entry = single_aabb_build(&blas, &size, aabb_buffer, stride, primitive_offset);
        let (output, readback) = create_storage_and_readback(
            &self.device,
            "forgeax conformance AABB observation",
            "forgeax conformance AABB readback",
            OBSERVATION_SIZE as u64,
        );
        let (pipeline, bindings) = single_tlas_compute_pipeline(
            &self.device,
            "forgeax conformance AABB",
            include_str!("aabb_observation.wgsl"),
            &tlas,
            &output,
        );
        self.submit_checked("AABB", |encoder| {
            encoder.build_acceleration_structures([&build_entry], [&tlas]);
            dispatch_compute(
                encoder,
                "forgeax conformance AABB query",
                &pipeline,
                &bindings,
                1,
            );
            encoder.copy_buffer_to_buffer(&output, 0, &readback, 0, OBSERVATION_SIZE as u64);
        })?;
        map_observations(&self.device, &readback)?
            .into_iter()
            .next()
            .ok_or_else(|| "AABB query produced no observation".to_string())
    }

    pub fn validate_invalid_aabb(&self) -> Result<String, String> {
        let primitive = AabbPrimitive {
            minimum: [-1.0; 3],
            maximum: [1.0; 3],
        };
        let aabb_buffer = self.blas_input(
            "forgeax conformance invalid AABB input",
            bytemuck::bytes_of(&primitive),
        );
        let (size, blas) = self.make_aabb_blas("forgeax conformance invalid AABB BLAS", 1);
        let entry = single_aabb_build(
            &blas,
            &size,
            &aabb_buffer,
            wgpu::AABB_GEOMETRY_MIN_STRIDE + 1,
            0,
        );
        self.capture_validation_and_probe(
            "invalid AABB",
            "invalid AABB stride was accepted",
            TriangleVariant::NonIndexed,
            "invalid AABB",
            || {
                let mut encoder = self.encoder("forgeax conformance invalid AABB encoder");
                encoder.build_acceleration_structures([&entry], []);
                let _invalid = encoder.finish();
            },
        )
    }

    pub fn run_skip_aabb_mixed_scene(&self) -> Result<GpuObservation, String> {
        let aabb = AabbPrimitive {
            minimum: [-1.0, -1.0, 0.5],
            maximum: [1.0, 1.0, 1.0],
        };
        let aabb_buffer = self.blas_input(
            "forgeax conformance mixed AABB input",
            bytemuck::bytes_of(&aabb),
        );
        let (aabb_size, aabb_blas) = self.make_aabb_blas("forgeax conformance mixed AABB BLAS", 1);
        let vertex_buffer = self.blas_input(
            "forgeax conformance mixed triangle input",
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let triangle_size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let triangle_blas = self.make_default_blas(
            "forgeax conformance mixed triangle BLAS",
            vec![triangle_size.clone()],
        );
        let mut tlas = self.device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("forgeax conformance mixed TLAS"),
            max_instances: 2,
            flags: DEFAULT_AS_FLAGS,
            update_mode: DEFAULT_UPDATE,
        });
        tlas[0] = Some(wgpu::TlasInstance::new(
            &aabb_blas,
            affine_rows(Mat4::IDENTITY),
            0,
            0xff,
        ));
        tlas[1] = Some(wgpu::TlasInstance::new(
            &triangle_blas,
            affine_rows(Mat4::IDENTITY),
            0,
            0xff,
        ));
        let mut ray = input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff);
        ray.flags_mask[0] = 0x200;
        let aabb_entry = single_aabb_build(
            &aabb_blas,
            &aabb_size,
            &aabb_buffer,
            mem::size_of::<AabbPrimitive>() as u64,
            0,
        );
        let triangle_entry = single_triangle_build(&triangle_blas, &triangle_size, &vertex_buffer);
        let observation = self.query_one("mixed AABB", &tlas, ray, |encoder| {
            encoder.build_acceleration_structures([&aabb_entry, &triangle_entry], [&tlas]);
        })?;
        if observation.kind != 1 || !approximately_equal(observation.t, 2.0) {
            return Err(format!(
                "SKIP_AABBS did not preserve triangle hit: {observation:?}"
            ));
        }
        Ok(observation)
    }

    pub fn run_compaction(&self) -> Result<GpuObservation, String> {
        let vertex_buffer = self.blas_input(
            "forgeax conformance compact vertices",
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let blas = self.make_triangle_blas(
            "forgeax conformance compact source BLAS",
            vec![size.clone()],
            wgpu::AccelerationStructureFlags::ALLOW_COMPACTION | DEFAULT_AS_FLAGS,
            DEFAULT_UPDATE,
        );
        let build_entry = single_triangle_build(&blas, &size, &vertex_buffer);
        self.submit_checked("compaction source", |encoder| {
            encoder.build_acceleration_structures([&build_entry], []);
        })?;
        let (compacted, _) = compact_blas_blocking(&self.device, &self.queue, &blas)?;
        let tlas = self.make_default_tlas("forgeax conformance compacted TLAS", &compacted, 0);
        let observation = self.query_one(
            "compacted query",
            &tlas,
            input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
            |query| {
                query.build_acceleration_structures([], [&tlas]);
            },
        )?;
        if observation.kind != 1 || !approximately_equal(observation.t, 2.0) {
            return Err(format!("compacted observation mismatch: {observation:?}"));
        }
        Ok(observation)
    }

    pub fn run_hit_vertex_return(&self, indexed: bool) -> Result<Vec<[f32; 4]>, String> {
        let vertices = [[-1.0f32, -1.0, 0.0], [1.0, -1.0, 0.0], [0.0, 1.0, 0.0]];
        let vertex_buffer =
            self.blas_input("vertex return triangle", bytemuck::cast_slice(&vertices));
        let index_buffer =
            self.blas_input("vertex return indices", bytemuck::cast_slice(&[2u32, 0, 1]));
        let size = wgpu::BlasTriangleGeometrySizeDescriptor {
            index_format: indexed.then_some(wgpu::IndexFormat::Uint32),
            index_count: indexed.then_some(3),
            ..unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::empty())
        };
        let flags = wgpu::AccelerationStructureFlags::ALLOW_RAY_HIT_VERTEX_RETURN;
        let blas = self.make_triangle_blas(
            "vertex return BLAS",
            vec![size.clone()],
            flags,
            DEFAULT_UPDATE,
        );
        let mut tlas = self.make_single_tlas("vertex return TLAS", &blas, 0, flags, DEFAULT_UPDATE);
        tlas[0] = Some(wgpu::TlasInstance::new(
            &blas,
            affine_rows(Mat4::from_translation(Vec3::new(3.0, 0.0, 0.0))),
            0,
            0xff,
        ));
        let (output, readback) = create_storage_and_readback(
            &self.device,
            "vertex return out",
            "vertex return readback",
            144,
        );
        let (pipeline, bind_group) = single_tlas_compute_pipeline(
            &self.device,
            "vertex return",
            include_str!("gpu/vertex_return.wgsl"),
            &tlas,
            &output,
        );
        let entry = wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                index_buffer: indexed.then_some(&index_buffer),
                first_index: indexed.then_some(0),
                ..triangle_geometry(&size, &vertex_buffer)
            }]),
        };
        let mut encoder = self.encoder("vertex return");
        encoder.build_acceleration_structures([&entry], [&tlas]);
        dispatch_compute(&mut encoder, "vertex return", &pipeline, &bind_group, 1);
        encoder.copy_buffer_to_buffer(&output, 0, &readback, 0, 144);
        self.queue.submit([encoder.finish()]);
        let result: Vec<[f32; 4]> = map_readback(&self.device, &readback, "vertex return", None)?;
        let values: &[f32] = bytemuck::cast_slice(&result);
        let order = if indexed { [2, 0, 1] } else { [0, 1, 2] };
        for base in [0, 12] {
            for (i, index) in order.into_iter().enumerate() {
                if values[base + i * 4..base + i * 4 + 3] != vertices[index]
                    || values[base + i * 4 + 3] != 1.0
                {
                    return Err(format!(
                        "indexed={indexed} vertex readback mismatch: {values:?}"
                    ));
                }
            }
        }
        if values[24..36] != [0.0; 12] {
            return Err(format!(
                "miss returned nonzero vertex positions: {values:?}"
            ));
        }
        Ok(result)
    }

    pub fn validate_invalid_compaction(&self) -> Result<String, String> {
        let vertex_buffer = self.blas_input(
            "forgeax conformance invalid compaction vertices",
            bytemuck::cast_slice(&[0.0_f32; 9]),
        );
        let size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let blas = self.make_triangle_blas(
            "forgeax conformance invalid compaction BLAS",
            vec![size.clone()],
            wgpu::AccelerationStructureFlags::ALLOW_COMPACTION,
            DEFAULT_UPDATE,
        );
        let entry = single_triangle_build(&blas, &size, &vertex_buffer);
        self.submit_checked("invalid compaction build", |encoder| {
            encoder.build_acceleration_structures([&entry], []);
        })?;
        self.capture_validation_and_probe(
            "invalid compaction",
            "unprepared BLAS compaction was accepted",
            TriangleVariant::NonIndexed,
            "compaction",
            || {
                let _invalid = self.queue.compact_blas(&blas);
            },
        )
    }

    pub fn run_invalid_ray_robustness(&self) -> Result<String, String> {
        let (vertex_buffer, size, blas, tlas) = self.make_unit_scene(
            "invalid-ray",
            wgpu::AccelerationStructureGeometryFlags::OPAQUE,
            0,
        );
        let build_entry = single_triangle_build(&blas, &size, &vertex_buffer);
        let invalid = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("forgeax conformance invalid-ray values"),
            contents: bytemuck::cast_slice(&[
                f32::NAN.to_bits(),
                f32::INFINITY.to_bits(),
                u32::MAX,
                0,
            ]),
            usage: wgpu::BufferUsages::STORAGE,
        });
        let (pipeline, bindings) = single_tlas_compute_pipeline(
            &self.device,
            "forgeax conformance invalid-ray",
            include_str!("invalid_ray_observation.wgsl"),
            &tlas,
            &invalid,
        );
        self.submit_checked("invalid-ray", |encoder| {
            encoder.build_acceleration_structures([&build_entry], [&tlas]);
            dispatch_compute(
                encoder,
                "forgeax conformance invalid-ray query",
                &pipeline,
                &bindings,
                1,
            );
        })?;
        self.run_triangle_variant(TriangleVariant::NonIndexed)
            .map_err(|error| format!("device health probe failed after invalid rays: {error}"))?;
        Ok("NaN, infinity, zero direction, reversed t range, and invalid flags caused no device loss; device remained healthy".to_string())
    }

    fn execute_blas_rebuild(&self, synchronize_tlas: bool) -> Result<RebuildOutcome, String> {
        let rebuilt_vertices: [f32; 9] = [2.0, -1.0, 0.0, 4.0, -1.0, 0.0, 3.0, 1.0, 0.0];
        let vertex_buffer = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("forgeax conformance rebuild vertices"),
            contents: bytemuck::cast_slice(&UNIT_TRIANGLE),
            usage: wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_DST,
        });
        let size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let blas = self.make_default_blas("forgeax conformance rebuild BLAS", vec![size.clone()]);
        let tlas = self.make_default_tlas("forgeax conformance rebuild TLAS", &blas, 0);
        let build_entry = single_triangle_build(&blas, &size, &vertex_buffer);
        let mut initial = self.encoder("forgeax conformance initial rebuild scene");
        initial.build_acceleration_structures([&build_entry], [&tlas]);
        self.queue.submit(Some(initial.finish()));
        self.poll_wait("initial rebuild scene")?;
        self.queue
            .write_buffer(&vertex_buffer, 0, bytemuck::cast_slice(&rebuilt_vertices));
        let resources = QueryResources::create(
            &self.device,
            &tlas,
            &[
                input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
                input_ray(Vec3::new(3.0, 0.0, 2.0), Vec3::NEG_Z, 0xff),
            ],
        );
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut encoder = self.encoder("forgeax conformance BLAS rebuild");
        if synchronize_tlas {
            encoder.build_acceleration_structures([&build_entry], [&tlas]);
        } else {
            encoder.build_acceleration_structures([&build_entry], []);
        }
        resources.encode_query(&mut encoder);
        self.queue.submit(Some(encoder.finish()));
        self.poll_wait("BLAS rebuild")?;
        let validation = pollster::block_on(scope.pop()).map(|error| error.to_string());
        if synchronize_tlas {
            if let Some(error) = validation {
                return Err(format!("synchronized rebuild validation: {error}"));
            }
            Ok(RebuildOutcome {
                observations: Some(map_observations(&self.device, &resources.readback)?),
                validation: None,
            })
        } else {
            Ok(RebuildOutcome {
                observations: None,
                validation,
            })
        }
    }

    fn execute_schedule(
        &self,
        scene: &ReferenceScene,
        schedule: BuildSchedule,
    ) -> Result<(), String> {
        match schedule {
            BuildSchedule::OneEncoder => {
                let mut encoder = self.encoder("forgeax conformance one-encoder");
                encode_build(&mut encoder, scene);
                scene.query.encode_query_groups(&mut encoder, 1);
                self.queue.submit(Some(encoder.finish()));
            }
            BuildSchedule::OrderedCommandBuffers => {
                let mut build = self.encoder("forgeax conformance ordered build");
                encode_build(&mut build, scene);
                let mut query = self.encoder("forgeax conformance ordered query");
                scene.query.encode_query_groups(&mut query, 1);
                self.queue.submit([build.finish(), query.finish()]);
            }
            BuildSchedule::SeparateSubmitAndPoll => {
                let mut build = self.encoder("forgeax conformance separate build");
                encode_build(&mut build, scene);
                self.queue.submit(Some(build.finish()));
                self.poll_wait("build")?;
                let mut query = self.encoder("forgeax conformance separate query");
                scene.query.encode_query_groups(&mut query, 1);
                self.queue.submit(Some(query.finish()));
            }
        }
        Ok(())
    }
}

fn single_aabb_build<'a>(
    blas: &'a wgpu::Blas,
    size: &'a wgpu::BlasAABBGeometrySizeDescriptor,
    aabb_buffer: &'a wgpu::Buffer,
    stride: u64,
    primitive_offset: u32,
) -> wgpu::BlasBuildEntry<'a> {
    wgpu::BlasBuildEntry {
        blas,
        geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry {
            size,
            stride,
            aabb_buffer,
            primitive_offset,
        }]),
    }
}

fn unit_triangle_size(
    flags: wgpu::AccelerationStructureGeometryFlags,
) -> wgpu::BlasTriangleGeometrySizeDescriptor {
    wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags,
    }
}

fn triangle_geometry<'a>(
    size: &'a wgpu::BlasTriangleGeometrySizeDescriptor,
    vertex_buffer: &'a wgpu::Buffer,
) -> wgpu::BlasTriangleGeometry<'a> {
    wgpu::BlasTriangleGeometry {
        size,
        vertex_buffer,
        first_vertex: 0,
        vertex_stride: 12,
        index_buffer: None,
        first_index: None,
        transform_buffer: None,
        transform_buffer_offset: None,
    }
}

pub(super) fn single_triangle_build<'a>(
    blas: &'a wgpu::Blas,
    size: &'a wgpu::BlasTriangleGeometrySizeDescriptor,
    vertex_buffer: &'a wgpu::Buffer,
) -> wgpu::BlasBuildEntry<'a> {
    wgpu::BlasBuildEntry {
        blas,
        geometry: wgpu::BlasGeometries::TriangleGeometries(vec![triangle_geometry(
            size,
            vertex_buffer,
        )]),
    }
}

pub(super) fn readback_buffer(device: &wgpu::Device, label: &str, size: u64) -> wgpu::Buffer {
    create_readback_buffer(device, label, size)
}

pub(super) fn single_tlas_compute_pipeline(
    device: &wgpu::Device,
    label: &str,
    shader_source: &'static str,
    tlas: &wgpu::Tlas,
    buffer: &wgpu::Buffer,
) -> (wgpu::ComputePipeline, wgpu::BindGroup) {
    let pipeline = create_compute_pipeline_wgsl(device, label, shader_source, "main");
    let bindings = create_bind_group_entries(
        device,
        label,
        &pipeline.get_bind_group_layout(0),
        &[
            (0, wgpu::BindingResource::AccelerationStructure(tlas)),
            (1, buffer.as_entire_binding()),
        ],
    );
    (pipeline, bindings)
}

pub(super) fn dispatch_compute(
    encoder: &mut wgpu::CommandEncoder,
    label: &str,
    pipeline: &wgpu::ComputePipeline,
    bindings: &wgpu::BindGroup,
    groups: u32,
) {
    let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
        label: Some(label),
        timestamp_writes: None,
    });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, Some(bindings), &[]);
    pass.dispatch_workgroups(groups, 1, 1);
}

struct QueryResources {
    _rays: wgpu::Buffer,
    output: wgpu::Buffer,
    readback: wgpu::Buffer,
    pipeline: wgpu::ComputePipeline,
    bindings: wgpu::BindGroup,
    count: usize,
}

impl QueryResources {
    fn create(device: &wgpu::Device, tlas: &wgpu::Tlas, rays: &[InputRay]) -> Self {
        Self::create_with_shader(device, tlas, rays, include_str!("core_observation.wgsl"))
    }

    fn create_with_shader(
        device: &wgpu::Device,
        tlas: &wgpu::Tlas,
        rays: &[InputRay],
        shader_source: &'static str,
    ) -> Self {
        Self::create_with_scenes(device, &[tlas], rays, shader_source)
    }

    fn create_with_scenes(
        device: &wgpu::Device,
        scenes: &[&wgpu::Tlas],
        rays: &[InputRay],
        shader_source: &'static str,
    ) -> Self {
        let ray_buffer = device.create_buffer_init(&BufferInitDescriptor {
            label: Some("forgeax conformance scenario rays"),
            contents: bytemuck::cast_slice(rays),
            usage: wgpu::BufferUsages::STORAGE,
        });
        let size = (rays.len() * OBSERVATION_SIZE) as u64;
        let (output, readback) = create_storage_and_readback(
            device,
            "forgeax conformance scenario observations",
            "forgeax conformance scenario readback",
            size,
        );
        let pipeline = create_compute_pipeline_wgsl(
            device,
            "forgeax conformance scenario",
            shader_source,
            "main",
        );
        let bindings = create_bind_group_entries(
            device,
            "forgeax conformance scenario bindings",
            &pipeline.get_bind_group_layout(0),
            &[
                (
                    0,
                    if scenes.len() == 1 {
                        wgpu::BindingResource::AccelerationStructure(scenes[0])
                    } else {
                        wgpu::BindingResource::AccelerationStructureArray(scenes)
                    },
                ),
                (1, ray_buffer.as_entire_binding()),
                (2, output.as_entire_binding()),
            ],
        );
        Self {
            _rays: ray_buffer,
            output,
            readback,
            pipeline,
            bindings,
            count: rays.len(),
        }
    }

    fn encode_query(&self, encoder: &mut wgpu::CommandEncoder) {
        self.encode_query_groups(encoder, (self.count as u32).div_ceil(4));
    }

    fn encode_query_groups(&self, encoder: &mut wgpu::CommandEncoder, groups: u32) {
        dispatch_compute(
            encoder,
            "forgeax conformance scenario query",
            &self.pipeline,
            &self.bindings,
            groups,
        );
        encoder.copy_buffer_to_buffer(
            &self.output,
            0,
            &self.readback,
            0,
            (self.count * OBSERVATION_SIZE) as u64,
        );
    }
}

impl ReferenceScene {
    fn create(harness: &GpuHarness) -> Result<Self, String> {
        let vertices = harness.blas_input(
            "forgeax conformance triangle vertices",
            bytemuck::cast_slice(&UNIT_TRIANGLE),
        );
        let index_buffer = harness.blas_input(
            "forgeax conformance triangle indices",
            bytemuck::cast_slice(&[0_u32, 1, 2]),
        );
        let geometry_size = wgpu::BlasTriangleGeometrySizeDescriptor {
            index_format: Some(wgpu::IndexFormat::Uint32),
            index_count: Some(3),
            ..unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE)
        };
        let blas = harness.make_default_blas(
            "forgeax conformance triangle BLAS",
            vec![geometry_size.clone()],
        );
        let mut tlas = harness.device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("forgeax conformance reference TLAS"),
            max_instances: 2,
            flags: DEFAULT_AS_FLAGS,
            update_mode: DEFAULT_UPDATE,
        });
        tlas[0] = Some(wgpu::TlasInstance::new(
            &blas,
            affine_rows(Mat4::IDENTITY),
            0x00_a1_b2,
            0x01,
        ));
        tlas[1] = Some(wgpu::TlasInstance::new(
            &blas,
            affine_rows(Mat4::from_translation(Vec3::new(3.0, 0.0, 0.0))),
            0x00_ff_ff_ff,
            0x02,
        ));
        let rays = [
            input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0x01),
            input_ray(Vec3::new(3.0, 0.0, 2.0), Vec3::NEG_Z, 0x02),
            input_ray(Vec3::new(0.0, 3.0, 2.0), Vec3::NEG_Z, 0xff),
            input_ray(Vec3::new(0.0, 0.0, 2.0), Vec3::NEG_Z, 0x02),
        ];
        let query = QueryResources::create(&harness.device, &tlas, &rays);
        Ok(Self {
            vertices,
            indices: index_buffer,
            blas,
            tlas,
            geometry_size,
            query,
        })
    }

    fn build_entry(&self) -> wgpu::BlasBuildEntry<'_> {
        wgpu::BlasBuildEntry {
            blas: &self.blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                index_buffer: Some(&self.indices),
                first_index: Some(0),
                ..triangle_geometry(&self.geometry_size, &self.vertices)
            }]),
        }
    }
}

fn encode_build(encoder: &mut wgpu::CommandEncoder, scene: &ReferenceScene) {
    encoder.build_acceleration_structures(Some(&scene.build_entry()), Some(&scene.tlas));
}

pub(super) fn map_readback<T: Pod>(
    device: &wgpu::Device,
    readback: &wgpu::Buffer,
    label: &str,
    byte_limit: Option<u64>,
) -> Result<Vec<T>, String> {
    map_readback_pod(device, readback, label, byte_limit, Duration::from_secs(30))
}

fn map_observations(
    device: &wgpu::Device,
    readback: &wgpu::Buffer,
) -> Result<Vec<GpuObservation>, String> {
    map_readback(device, readback, "observation", None)
}

fn unit_triangle_oracle(origin_x: f32) -> Option<super::oracle::TriangleHit> {
    intersect_triangle(
        Ray {
            origin: Vec3::new(origin_x, 0.0, 2.0),
            direction: Vec3::NEG_Z,
            t_min: 0.01,
            t_max: 10.0,
        },
        Triangle {
            vertices: [
                Vec3::new(-1.0 + origin_x, -1.0, 0.0),
                Vec3::new(1.0 + origin_x, -1.0, 0.0),
                Vec3::new(origin_x, 1.0, 0.0),
            ],
        },
    )
}

fn verify_triangle_hit(
    label: &str,
    actual: &GpuObservation,
    expected: &super::oracle::TriangleHit,
) -> Result<(), String> {
    if actual.kind != 1
        || actual.geometry_index != 0
        || actual.primitive_index != 0
        || !approximately_equal(actual.t, expected.t)
        || !approximately_equal(actual.barycentrics[0], expected.barycentrics[0])
        || !approximately_equal(actual.barycentrics[1], expected.barycentrics[1])
    {
        return Err(format!("{label} observation mismatch: {actual:?}"));
    }
    Ok(())
}

fn validate_reference_observations(observations: &[GpuObservation]) -> Result<(), String> {
    if observations.len() != RAY_COUNT {
        return Err(format!(
            "expected {RAY_COUNT} observations, got {}",
            observations.len()
        ));
    }
    let expected = unit_triangle_oracle(0.0)
        .ok_or_else(|| "CPU triangle oracle unexpectedly missed".to_string())?;
    for (index, custom_data, instance_index) in [(0, 0x00_a1_b2, 0), (1, 0x00_ff_ff_ff, 1)] {
        let actual = &observations[index];
        verify_triangle_hit(&format!("ray {index}"), actual, &expected)?;
        if actual.instance_custom_data != custom_data || actual.instance_index != instance_index {
            return Err(format!("ray {index} observation mismatch: {actual:?}"));
        }
    }
    for index in [2, 3] {
        if observations[index].kind != 0 {
            return Err(format!(
                "ray {index} expected NONE, got {:?}",
                observations[index]
            ));
        }
    }
    let translated = &observations[1];
    if !approximately_equal(translated.object_to_world[3][0], 3.0)
        || !approximately_equal(translated.world_to_object[3][0], -3.0)
    {
        return Err(format!(
            "instance transform mismatch: object_to_world={:?} world_to_object={:?}",
            translated.object_to_world, translated.world_to_object
        ));
    }
    Ok(())
}

fn input_ray(origin: Vec3, direction: Vec3, mask: u32) -> InputRay {
    InputRay {
        origin_t_min: [origin.x, origin.y, origin.z, 0.01],
        direction_t_max: [direction.x, direction.y, direction.z, 10.0],
        flags_mask: [0, mask, 0, 0],
    }
}

fn affine_rows(transform: Mat4) -> [f32; 12] {
    transform.transpose().to_cols_array()[..12]
        .try_into()
        .expect("Mat4 always contains 16 values")
}

fn hash_observations(observations: &[GpuObservation]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in bytemuck::cast_slice::<GpuObservation, u8>(observations) {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn environment_snapshot(
    capabilities: NativeCapabilities,
    features: wgpu::Features,
    limits: &wgpu::Limits,
) -> EnvironmentSnapshot {
    let names = features
        .iter_names()
        .map(|(name, _)| name.to_string())
        .collect();
    let has = |flag| features.contains(flag);
    EnvironmentSnapshot {
        wgpu_version: WGPU_VERSION.to_string(),
        wgpu_tag: format!("v{WGPU_VERSION}"),
        wgpu_tag_commit: WGPU_TAG_COMMIT.to_string(),
        wgpu_source_commit: option_env!("FORGEAX_WGPU_SOURCE_COMMIT")
            .map(str::to_string)
            .unwrap_or_else(|| command_output("git", &["rev-parse", "HEAD:third_party/wgpu"])),
        engine_commit: command_output("git", &["rev-parse", "HEAD"]),
        rustc: command_output("rustc", &["--version"]),
        os: std::env::consts::OS.to_string(),
        architecture: std::env::consts::ARCH.to_string(),
        capabilities,
        features: FeatureSnapshot {
            names,
            experimental_ray_query: has(wgpu::Features::EXPERIMENTAL_RAY_QUERY),
            experimental_ray_hit_vertex_return: has(
                wgpu::Features::EXPERIMENTAL_RAY_HIT_VERTEX_RETURN,
            ),
            extended_acceleration_structure_vertex_formats: has(
                wgpu::Features::EXTENDED_ACCELERATION_STRUCTURE_VERTEX_FORMATS,
            ),
            acceleration_structure_binding_array: has(
                wgpu::Features::ACCELERATION_STRUCTURE_BINDING_ARRAY,
            ),
            experimental_ray_tracing_pipelines: has(
                wgpu::Features::EXPERIMENTAL_RAY_TRACING_PIPELINES,
            ),
            timestamp_query: has(wgpu::Features::TIMESTAMP_QUERY),
        },
        limits: AccelerationStructureLimits {
            max_blas_primitive_count: limits.max_blas_primitive_count,
            max_blas_geometry_count: limits.max_blas_geometry_count,
            max_tlas_instance_count: limits.max_tlas_instance_count,
            max_acceleration_structures_per_shader_stage: limits
                .max_acceleration_structures_per_shader_stage,
            max_buffers_and_acceleration_structures_per_shader_stage: limits
                .max_buffers_and_acceleration_structures_per_shader_stage,
            max_binding_array_acceleration_structure_elements_per_shader_stage: limits
                .max_binding_array_acceleration_structure_elements_per_shader_stage,
        },
    }
}

fn command_output(program: &str, arguments: &[&str]) -> String {
    Command::new(program)
        .args(arguments)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|output| !output.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

pub fn backend_name() -> &'static str {
    REQUIRED_BACKEND_NAME
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_layouts_match_wgsl_contract() {
        assert_eq!(mem::size_of::<InputRay>(), 48);
        assert_eq!(mem::size_of::<GpuObservation>(), OBSERVATION_SIZE);
        assert_eq!(mem::offset_of!(GpuObservation, barycentrics), 32);
        assert_eq!(mem::offset_of!(GpuObservation, front_face), 40);
        assert_eq!(mem::offset_of!(GpuObservation, object_to_world), 48);
    }

    #[test]
    fn affine_rows_matches_wgpu_row_major_contract() {
        assert_eq!(
            affine_rows(Mat4::IDENTITY),
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]
        );
        let translated = affine_rows(Mat4::from_translation(Vec3::new(3.0, 2.0, 1.0)));
        assert_eq!(
            [translated[3], translated[7], translated[11]],
            [3.0, 2.0, 1.0]
        );
    }

    #[test]
    fn every_conformance_shader_parses_and_validates_with_naga_30() {
        for (name, source) in [
            ("core", include_str!("core_observation.wgsl")),
            ("candidate", include_str!("candidate_observation.wgsl")),
            ("fragment", include_str!("fragment_observation.wgsl")),
            ("aabb", include_str!("aabb_observation.wgsl")),
            (
                "binding-array",
                include_str!("binding_array_observation.wgsl"),
            ),
            ("invalid-ray", include_str!("invalid_ray_observation.wgsl")),
        ] {
            let module = naga::front::wgsl::parse_str(source)
                .unwrap_or_else(|error| panic!("{name} WGSL parse failed: {error}"));
            naga::valid::Validator::new(
                naga::valid::ValidationFlags::all(),
                naga::valid::Capabilities::all(),
            )
            .validate(&module)
            .unwrap_or_else(|error| panic!("{name} WGSL validation failed: {error}"));
        }
    }

    #[test]
    fn blas_prefer_update_refits_moved_vertices_on_real_gpu() {
        let Ok(harness) = pollster::block_on(GpuHarness::create()) else {
            return;
        };
        let vb = harness.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("refit test vb"),
            size: std::mem::size_of_val(&UNIT_TRIANGLE) as u64,
            usage: wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        harness
            .queue
            .write_buffer(&vb, 0, bytemuck::cast_slice(&UNIT_TRIANGLE));
        let size = unit_triangle_size(wgpu::AccelerationStructureGeometryFlags::OPAQUE);
        let blas = harness.device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("refit test blas"),
                flags: wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                    | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                update_mode: wgpu::AccelerationStructureUpdateMode::PreferUpdate,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles {
                descriptors: vec![size.clone()],
            },
        );
        let tlas = harness.make_default_tlas("refit test tlas", &blas, 7);

        let make_entry = || wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                size: &size,
                vertex_buffer: &vb,
                first_vertex: 0,
                vertex_stride: 12,
                index_buffer: None,
                first_index: None,
                transform_buffer: None,
                transform_buffer_offset: None,
            }]),
        };

        let ray_at = |x: f32| InputRay {
            origin_t_min: [x, 0.0, 2.0, 0.01],
            direction_t_max: [0.0, 0.0, -1.0, 10.0],
            flags_mask: [0, 0xff, 0, 0],
        };
        let shift_x = |dx: f32| -> [f32; 9] {
            let mut out = UNIT_TRIANGLE;
            out[0] += dx;
            out[3] += dx;
            out[6] += dx;
            out
        };

        let entry = make_entry();

        // Frame 1: initial full Build centered at x = 0.
        let obs1 = harness
            .query_observations(
                "refit frame1",
                &tlas,
                &[ray_at(0.0), ray_at(5.0)],
                None,
                |enc| {
                    enc.build_acceleration_structures(
                        std::iter::once(&entry),
                        std::iter::once(&tlas),
                    );
                },
            )
            .expect("frame 1 build + trace must succeed");
        assert_eq!(obs1[0].kind, 1, "frame 1 ray at x=0 must hit");
        assert!((obs1[0].t - 2.0).abs() < 1e-3);
        assert_eq!(obs1[1].kind, 0, "frame 1 ray at x=5 must miss");

        // Frame 2: move vertices +5.0 along X and invoke hardware BLAS Update (refit).
        let shifted5 = shift_x(5.0);
        harness
            .queue
            .write_buffer(&vb, 0, bytemuck::cast_slice(&shifted5));
        let obs2 = harness
            .query_observations(
                "refit frame2",
                &tlas,
                &[ray_at(0.0), ray_at(5.0)],
                None,
                |enc| {
                    enc.build_acceleration_structures(
                        std::iter::once(&entry),
                        std::iter::once(&tlas),
                    );
                },
            )
            .expect("frame 2 refit + trace must succeed");
        assert_eq!(
            obs2[0].kind, 0,
            "frame 2 ray at old x=0 must miss after refit"
        );
        assert_eq!(
            obs2[1].kind, 1,
            "frame 2 ray at shifted x=5 must hit after refit"
        );
        assert!((obs2[1].t - 2.0).abs() < 1e-3);

        // Frame 3: BLAS-only refit pass (exercises Metal update_scratch_size == 0 path), then TLAS build.
        let shifted10 = shift_x(10.0);
        harness
            .queue
            .write_buffer(&vb, 0, bytemuck::cast_slice(&shifted10));
        harness
            .submit_checked("refit frame3 blas-only", |enc| {
                enc.build_acceleration_structures(std::iter::once(&entry), std::iter::empty());
            })
            .expect("BLAS-only refit must succeed");
        let obs3 = harness
            .query_observations(
                "refit frame3 tlas",
                &tlas,
                &[ray_at(5.0), ray_at(10.0)],
                None,
                |enc| {
                    enc.build_acceleration_structures(std::iter::empty(), std::iter::once(&tlas));
                },
            )
            .expect("frame 3 trace after BLAS-only refit must succeed");
        assert_eq!(obs3[0].kind, 0, "frame 3 ray at old x=5 must miss");
        assert_eq!(obs3[1].kind, 1, "frame 3 ray at shifted x=10 must hit");
        assert!((obs3[1].t - 2.0).abs() < 1e-3);
    }
}

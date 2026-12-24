
const PI: f32 = 3.141592654;

__FX_TPL_0__
__FX_TPL_1__
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_2____FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__

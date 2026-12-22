
__FX_TPL_0__
__FX_TPL_1__
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
__FX_TPL_2__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_3__
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__
__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__
__FX_TPL_10__

@fragment
fn __FX_TPL_11__(in: VsOut, @builtin(front_facing) is_front: bool)__FX_TPL_12__ {
__FX_TPL_13__
__FX_TPL_14__
__FX_TPL_15____FX_TPL_16__
}

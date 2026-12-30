/* tslint:disable */
/* eslint-disable */

/**
 * The native renderer returns a scene after encoding. The single-threaded
 * host must never block waiting for an earlier frame or another worker.
 */
export class BlitzPainter {
    free(): void;
    [Symbol.dispose](): void;
    constructor();
    paint(kernel: WasmWgpuRenderKernel, document: UiDocument, target: number, reset: boolean): boolean;
}

/**
 * Handle for the `parse` output. JS holds an opaque struct it cannot inspect; the
 * only legal next move is to feed it into `validate` (plan-strategy §S-1 opaque handle).
 */
export class ParsedModule {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
}

export class UiDocument {
    free(): void;
    [Symbol.dispose](): void;
    active_modal(): bigint;
    add_font(font: Uint8Array, family_name?: string | null): void;
    attach_shadow(id: bigint): bigint;
    attribute(id: bigint, attr: string): string | undefined;
    attribute_names(id: bigint): string[];
    /**
     * Resolves layout once and packs 14 `f64` values per requested element:
     * `[pad_l, pad_t, content_w, content_h, border_w, border_h, vertical,
     *   layer_x, layer_y, layer_w, layer_h, layer_border_radius, viewport_w, viewport_h]`.
     */
    batch_geometry(ids: BigUint64Array): Float64Array;
    can_focus(id: bigint): boolean;
    children(id: bigint): BigUint64Array;
    clone_node(id: bigint, deep: boolean): bigint;
    /**
     * Collect only detached subtrees with no reachable JS node wrappers. A
     * retained descendant also retains its parents and siblings, as in DOM.
     */
    collect_detached(retained: BigUint64Array): number;
    computed_style(id: bigint, property: string): string;
    create_element(tag: string): bigint;
    create_element_ns(namespace: string | null | undefined, tag: string): bigint;
    create_fragment(): bigint;
    create_text(text: string): bigint;
    document_element(): bigint;
    /**
     * Returns the promoted layer's physical box and corner radius, followed by the
     * physical width and height of the UI viewport that owns that box.
     */
    element_layer_rect(id: bigint): Float64Array;
    focus(id: bigint, by_pointer: boolean): void;
    focused(): bigint;
    form_owner(id: bigint): bigint;
    has_detached_candidates(): boolean;
    hit(x: number, y: number): bigint;
    inner_html(id: bigint): string;
    input_bad_input(id: bigint): boolean;
    input_checked(id: bigint): boolean;
    /**
     * Native keyboard editing and the rendered caret borrow the same editor.
     */
    input_selection(id: bigint): Uint32Array;
    input_step(id: bigint, count: number): void;
    input_text(id: bigint): string;
    input_value(id: bigint): string;
    insert(parent: bigint, child: bigint, before: bigint): void;
    is_dirty(): boolean;
    keyboard_focus(): void;
    layout_version(): number;
    matches(id: bigint, selector: string): boolean;
    namespace_uri(id: bigint): string | undefined;
    /**
     * Whether the document requires an immediate frame tick (dirty DOM/style or actively
     * interpolating non-plateau animation/transition/scroll).
     */
    needs_clock_tick(): boolean;
    constructor(html: string, width: number, height: number, scale: number, font: Uint8Array);
    /**
     * Earliest host timestamp in milliseconds at which an active animation/transition exits its
     * current constant plateau or delay window (`f64::INFINITY` when completely idle).
     */
    next_animation_wake_ms(): number;
    node_type(id: bigint): number;
    /**
     * User number stepping accepts step=any as a unit increment, as native browsers do.
     */
    number_step(id: bigint, count: number): void;
    /**
     * Number button hit-testing reuses the native transformed/clipped hit path.
     */
    number_stepper_hit(id: bigint, x: number, y: number): number;
    option_selected(id: bigint): boolean;
    parent(id: bigint): bigint;
    query(scope: bigint, selector: string): BigUint64Array;
    radio_group(id: bigint): BigUint64Array;
    range_key(id: bigint, key: string): void;
    /**
     * Pointer defaults and painting use the same native value and thumb geometry.
     */
    range_pointer(id: bigint, x: number, y: number): void;
    rect(id: bigint): Float64Array;
    remove(id: bigint): void;
    /**
     * In-place removal of an inline CSS property (or shorthand's longhands), returning its
     * previous canonical CSSOM value.
     */
    remove_style_prop(id: bigint, property: string): string;
    reset_form(id: bigint): void;
    resize_box_metrics(id: bigint): Float64Array;
    /**
     * Alternating URL/message pairs, drained after each transport batch.
     */
    resource_errors(): string[];
    resource_failed(id: number, message: string): void;
    resource_requests(): Uint32Array;
    resource_response(id: number, bytes: Uint8Array): void;
    resource_url(id: number): string;
    root(): bigint;
    /**
     * CSS/wheel deltas are positive towards larger scroll offsets. Return the
     * actual core scrollers, so JS dispatches events after releasing the borrow.
     */
    scroll_by_user(id: bigint, x: number, y: number): BigUint64Array;
    scroll_into_view(id: bigint, block: string, inline: string): BigUint64Array;
    scroll_metrics(id: bigint): Float64Array;
    scroll_to(id: bigint, x: number, y: number): void;
    select_close(id: bigint): void;
    select_index(id: bigint): number;
    select_input_text(id: bigint): boolean;
    select_key(id: bigint, key: string): boolean;
    select_options(id: bigint): BigUint64Array;
    select_pointer(id: bigint, x: number, y: number, commit: boolean): boolean;
    sequential_focus_target(reverse: boolean): bigint;
    set_active(id: bigint): void;
    set_attribute(id: bigint, attr: string, value?: string | null): void;
    /**
     * Directly binds straight RGBA8 pixel data to a `<canvas>` (or image) DOM element without
     * PNG encoding, base64 data URLs, or CSS stylesheet re-parsing.
     */
    set_canvas_image(id: bigint, width: number, height: number, rgba: Uint8Array): void;
    /**
     * Marks a `<canvas>` element as an independently composited GPU layer.
     * Clears any inline `SpecialElementData::Image` once so Blitz keeps its CSS layout box
     * transparent without dirtying or triggering full-document Stylo/Taffy/`vello_gpu` repaints.
     */
    set_canvas_layer_promoted(id: bigint, promoted: boolean): void;
    set_hover(id: bigint): void;
    set_hover_at(id: bigint, x: number, y: number): void;
    set_inner_html(id: bigint, html: string): void;
    set_input_checked(id: bigint, checked: boolean): void;
    set_input_selection(id: bigint, anchor: number, caret: number): void;
    set_input_text(id: bigint, value: string): boolean;
    set_input_value(id: bigint, value: string): void;
    set_option_selected(id: bigint, selected: boolean): void;
    set_reduced_motion(reduce: boolean): void;
    set_safe_area_insets(top: number, right: number, bottom: number, left: number): void;
    set_select_index(id: bigint, index: number): void;
    set_style(id: bigint, property: string, value: string, priority: string): void;
    /**
     * In-place `PropertyDeclarationBlock` mutation with lazy `style` attribute serialization.
     * Returns `Ok(true)` if the declaration block actually changed.
     */
    set_style_prop(id: bigint, property: string, value: string, priority: string): boolean;
    set_text_content(id: bigint, text: string): void;
    set_time(time_ms: number): void;
    set_viewport(width: number, height: number, scale: number): void;
    shadow_host(id: bigint): bigint;
    shadow_root(id: bigint): bigint;
    show_modal(id: bigint): boolean;
    show_validation_message(id: bigint, message: string): void;
    style_priority(id: bigint, property: string): string;
    style_value(id: bigint, property: string): string;
    tag_name(id: bigint): string;
    template_content(id: bigint): bigint;
    text_content(id: bigint): string;
    /**
     * Snapshot direct-manipulation pan permissions at pointerdown. Bit 0 is X,
     * bit 1 is Y. Wheel/programmatic scrolling has independent semantics.
     */
    touch_pan_axes(id: bigint): number;
    viewport_height(): number;
    viewport_width(): number;
    static with_resources(html: string, width: number, height: number, scale: number, font: Uint8Array, font_family?: string | null, base_url?: string | null): UiDocument;
}

/**
 * Handle for the `validate` output. Carries both Module and ModuleInfo; passed into
 * `emit_reflection`.
 */
export class ValidatedModule {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
}

export class WasmWgpuRenderKernel {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Closes the active frame without submitting it; see `KernelCore::abandon_frame`.
     */
    abandon_frame(): void;
    /**
     * Aborts any open frame batch without submitting its recorded GPU commands, and invalidates
     * incremental scene/material GPU upload caches so the retry frame re-uploads authoritative state.
     */
    abort_frame_batch(): void;
    /**
     * Cancels and destroys all pending texture and buffer readbacks.
     */
    abort_in_flight_readbacks(): void;
    begin_frame(frame_id: number, surface_width: number, surface_height: number): void;
    /**
     * Opens a frame batch so subsequent `submit_frame_words` calls encode into one command
     * encoder and submit once on `end_frame_batch`.
     */
    begin_frame_batch(): void;
    /**
     * Starts async readback of the 4 atomic GPU cull counters; poll via `poll_read_buffer`.
     */
    begin_hzb_read_cull_counters(): number;
    /**
     * Starts async readback of one `r32float` mip level of `prev_hzb`; poll via `poll_readback_ticket`.
     */
    begin_hzb_read_prev_mip(mip_level: number): number;
    /**
     * Copies a GPU buffer into a staging buffer and initiates async mapping; returns a ticket id.
     */
    begin_read_buffer(id: number, size: number): number;
    /**
     * Requests the map of a queued readback. Browser WebGPU resolves maps only between tasks,
     * so the caller yields to the event loop and then polls.
     */
    begin_readback_ticket(ticket_id: number): void;
    /**
     * Asks the device to report when everything submitted so far has finished; returns the
     * serial `completed_work_serial` reaches then.
     */
    begin_submitted_work_done(): number;
    cmd_buffer_capacity(): number;
    commit_scene_delta_len(byte_len: number): number;
    /**
     * The highest `begin_submitted_work_done` serial whose work the device has finished.
     */
    completed_work_serial(): number;
    /**
     * Copies a video, canvas, bitmap or image into a kernel texture.
     */
    copy_external_image_to_texture(id: number, source: any, width: number, height: number, flip_y?: boolean | null, premultiplied_alpha?: boolean | null): void;
    create_buffer(size: number, usage: number, data?: Uint8Array | null, label?: string | null): number;
    create_dynamic_texture(width: number, height: number, format_code: number): number;
    /**
     * Creates a material from the kernel contract's descriptor, serialized as on the native
     * binding, so custom bindings and dynamic textures reach the executor.
     */
    create_material(desc_json: string, param_bytes: Uint8Array): number;
    create_mesh(vertex_layout_id: number, vertex_data: Uint8Array, index_data: Uint8Array | null | undefined, index_count: number, vertex_count: number, is_uint32_index: boolean, topology: number, label?: string | null): number;
    create_sampler(hash: number, address_mode_u?: string | null, address_mode_v?: string | null, address_mode_w?: string | null, mag_filter?: string | null, min_filter?: string | null, mipmap_filter?: string | null, compare?: string | null, label?: string | null, max_anisotropy?: number | null): number;
    create_texture(width: number, height: number, format_code: number, usage: number, data: Uint8Array | null | undefined, mip_level_count: number, array_layer_count: number, sample_count: number, label?: string | null, dimension?: string | null): number;
    cull(cam_x: number, cam_y: number, cam_z: number, layer_mask: number, flags: number, lod_bias: number): number;
    cull_lights_ptr(): number;
    cull_summary_ptr(): number;
    cull_vp_ptr(): number;
    delta_buffer_capacity(): number;
    destroy_buffer(id: number): void;
    destroy_dynamic_texture(id: number): void;
    destroy_material(id: number): void;
    destroy_mesh(id: number): void;
    destroy_sampler(id: number): void;
    destroy_shader_program(id: number): void;
    destroy_texture(id: number): void;
    /**
     * Limits of the device this kernel owns, in the order `KERNEL_DEVICE_LIMIT_NAMES` lists.
     */
    device_limits(): Uint32Array;
    /**
     * Discards a single pending readback ticket and destroys its staging buffer.
     */
    discard_readback_ticket(ticket_id: number): void;
    /**
     * Starts GPU pass timing; false when the device has no timestamp queries.
     */
    enable_pass_timing(max_passes: number, max_frames: number): boolean;
    /**
     * Closes one frame batch level and flushes the batched command buffer when depth reaches 0.
     */
    end_frame_batch(): void;
    ensure_cmd_buffer(min_words: number): number;
    ensure_delta_buffer(min_bytes: number): number;
    float16_storage_load_mask(): number;
    gpu_memory_bytes(): number;
    hdr_color_targets(): boolean;
    hzb_is_history_valid(): boolean;
    /**
     * Returns `[width, height, mipCount]` of the committed `prev_hzb` pyramid, or `undefined`.
     */
    hzb_prev_info(): Uint32Array | undefined;
    hzb_pyramid_memory_bytes(): number;
    /**
     * Binds a 2D `GPUTexture` created on `native_device()` as kernel texture `id`. The caller
     * allocates `id` outside the kernel's own range and keeps the texture alive while bound.
     */
    import_gpu_texture(id: number, texture: any): void;
    /**
     * The browser `GPUBuffer` owned by kernel buffer handle `id`, or `undefined` if `id` is not
     * live or the kernel is not running on WebGPU.
     */
    native_buffer(id: number): any;
    /**
     * The browser `GPUDevice` an owning kernel renders with, or `undefined` on WebGL2. A
     * caller creates textures on it and hands them back through `import_gpu_texture`.
     */
    native_device(): any;
    object_count(): number;
    peak_mesh_retiring_bytes(): number;
    /**
     * `[dropped, label, kind, begin tick, end tick, ...]`, or `undefined` while mapping.
     */
    poll_pass_timing(ticket: number): BigUint64Array | undefined;
    /**
     * Returns the mapped buffer bytes as `Uint8Array`, or `undefined` while still mapping.
     */
    poll_read_buffer(ticket_id: number): any;
    /**
     * Returns the readback's pixels, or `undefined` while its map is outstanding.
     */
    poll_readback_ticket(ticket_id: number): any;
    /**
     * Mesh, material and queue triples from explicit loading requests. The frame
     * just submitted supplies the target formats, never a guessed canvas format.
     */
    prewarm_surface_pipelines(words: Uint32Array): number;
    receipt_ptr(): number;
    register_shader_program(code: string, vertex_entry_point: string | null | undefined, fragment_entry_point: string | null | undefined, compute_entry_point: string | null | undefined, layout_family_id: number, vertex_layouts_json: string | null | undefined, color_formats_json: string | null | undefined, depth_format: string | null | undefined, sample_count: number, blend_mode?: string | null, primitive_topology?: string | null, label?: string | null, extra_state_json?: string | null): number;
    release_pass_timing(ticket: number): void;
    remove_object_world_origin_f64(object_id: number): void;
    /**
     * Resets HZB temporal history so the next frame runs conservative early visibility.
     */
    reset_visible_surface_hzb(): void;
    resize_surface(width: number, height: number): void;
    resolved_cmds_len(): number;
    resolved_cmds_ptr(): number;
    /**
     * Bytes of the world-bounds buffer; 0 while it is not enabled.
     */
    scene_bounds_bytes(): number;
    /**
     * Bytes of the occluded draws' buffers; 0 while they are not enabled.
     */
    scene_occlusion_draws_bytes(): number;
    scene_row_to_object_id_len(): number;
    scene_row_to_object_id_ptr(): number;
    set_capture_resolved(enabled: boolean): void;
    /**
     * Binds a `GPUExternalTexture` imported on `native_device()` under external id `id`, or
     * clears the id when `external` is `undefined`. The browser expires the handle after the
     * current task, so the host sets it again before each frame that samples it.
     */
    set_external_texture(id: number, external: any): void;
    /**
     * Binds the active 2D environment prefilter texture for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`;
     * id 0 clears the explicit override.
     */
    set_forward_screen_prefilter(tex_id: number): void;
    /**
     * Uploads the 112-byte L2 `SkyShPolynomial` uniform for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`.
     */
    set_forward_screen_sky_sh(bytes: Uint8Array): void;
    /**
     * Uploads the 80-byte forward screen-shadow skylight uniform buffer (plus optional trailing
     * 112-byte `SkyShPolynomial` payload when `bytes.len() > 80`).
     */
    set_forward_screen_skylight(bytes: Uint8Array): void;
    /**
     * Presents the frames that follow to a 2D `GPUTexture` created on `native_device()`, for
     * a host whose canvas the kernel cannot bind. `null` or `undefined` stops presenting. The
     * host keeps the texture alive while it is set.
     */
    set_host_surface_texture(texture: any): void;
    set_mesh_external_vertex_buffer(id: number, buffer_id: number): void;
    set_mesh_submeshes(id: number, packed: Uint32Array): void;
    set_mesh_vertex_streams(id: number, streams_json: string): void;
    /**
     * Registers an authoritative `f64` world-space origin for `object_id`.
     */
    set_object_world_origin_f64(object_id: number, ox: number, oy: number, oz: number): void;
    /**
     * Names the passes of the current graph by label id; index 0 is the unnamed pass.
     */
    set_pass_labels(labels: string[]): void;
    /**
     * Sets the `f64` camera-relative `TranslatedWorld` shift (`-cameraPos`) applied on CPU.
     */
    set_pre_view_translation(tx: number, ty: number, tz: number): void;
    /**
     * Binds the scene's multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table UBO; id 0 means none.
     */
    set_reflection_probes(pmrem_array: number, table: number): void;
    /**
     * Creates or frees the per-row world-bounds buffer that occlusion tests bind.
     */
    set_scene_bounds_enabled(enabled: boolean): void;
    /**
     * Binds the scene's cloud shadow map; id 0 means none.
     */
    set_scene_cloud_shadow(map: number): void;
    /**
     * Binds the scene's light-function atlas texture and info buffer; id 0 means none.
     */
    set_scene_light_function_atlas(atlas: number, info: number): void;
    /**
     * Binds the scene's IES and cookie arrays, sampler and modifier buffer; id 0 means none.
     */
    set_scene_light_modifiers(ies: number, cookie: number, sampler: number, info: number): void;
    /**
     * Binds the Heitz 64x64 `rgba16float` LTC LUT textures (`@binding(24)` Lambert, `@binding(25)` GGX);
     * id 0 restores the 1x1 identity fallback.
     */
    set_scene_ltc_textures(lambert_tex_id: number, ggx_tex_id: number): void;
    /**
     * Creates or frees the buffers behind occluded draws.
     */
    set_scene_occlusion_draws_enabled(enabled: boolean): void;
    /**
     * Binds the inline planar reflection HDR texture (`@binding(26)`) and 112-byte
     * `PlanarReflectionUniform` UBO (`@binding(27)`); id 0 restores disabled black fallbacks.
     */
    set_scene_planar_reflection(reflection_tex_id: number, uniform_buf_id: number): void;
    /**
     * Binds the 3 typed shadow arrays (`@binding(2)` CSM `2d-array`, `@binding(22)` Spot `2d-array`,
     * `@binding(23)` Point `cube-array`); id 0 restores the Reverse-Z `0.0` fallback.
     */
    set_scene_shadow_arrays(csm_tex_id: number, spot_tex_id: number, point_tex_id: number): void;
    /**
     * Phase-1 compatibility wrapper forwarding single CSM shadow map binding to `set_scene_shadow_arrays`.
     */
    set_scene_shadow_map(tex_id: number): void;
    set_skin_joints(slot_offset: number, joint_matrices: Float32Array): void;
    /**
     * Presents the owned surface in Display P3 (`true`) or sRGB. Returns whether the surface
     * now presents in the requested space; an unsupported request leaves it unchanged.
     */
    set_surface_display_p3(enabled: boolean): boolean;
    /**
     * Arms or disarms visible-surface two-phase HZB culling (`bounds_mode = 0`).
     */
    set_visible_surface_two_phase(enabled: boolean, width: number, height: number, curr_vp: Float32Array, prev_vp: Float32Array, reset_hzb: boolean): void;
    /**
     * Executes `RenderKernelCore::submit_frame` + `WgpuKernelExecutor::sync_scene_gpu_buffers`
     * + `WgpuKernelExecutor::execute_physical_stream_with_target` in a single WASM call.
     */
    submit_frame_words(word_len: number, uniform_data: Uint8Array): number;
    submitted_bitmap_len(): number;
    submitted_bitmap_ptr(): number;
    submitted_scene_draw_count(): number;
    submitted_triangle_count(): number;
    supports_compute(): boolean;
    supports_cube_array_depth(): boolean;
    supports_depth32float_stencil8(): boolean;
    supports_extended_lighting(): boolean;
    supports_float16_filterable(): boolean;
    supports_forward_extras(): boolean;
    supports_hzb_occlusion(): boolean;
    supports_indirect_first_instance(): boolean;
    /**
     * Whether the device can run occluded draws (indirect draws with a first instance).
     */
    supports_occlusion_draws(): boolean;
    supports_primitive_index(): boolean;
    supports_r16float_renderable(): boolean;
    supports_rg11b10ufloat_renderable(): boolean;
    supports_rg16float_renderable(): boolean;
    supports_rgba16float_renderable(): boolean;
    supports_rgba32float_renderable(): boolean;
    supports_scene_4bgl(): boolean;
    surface_format(): string | undefined;
    /**
     * The first validation, out-of-memory or internal error the device reported since the
     * last call. WebGPU delivers these after the submit that caused them, so the host reads
     * this after each submit and reports it; the frame loop keeps running.
     */
    take_device_error(): string | undefined;
    take_pass_timing_ticket(): number;
    /**
     * Nanoseconds per timestamp tick, or `undefined` without timestamp queries.
     */
    timestamp_period_ns(): number | undefined;
    trim_pool_textures(): number;
    unregister_borrowed_texture(id: number): void;
    update_material_params(id: number, param_bytes: Uint8Array): void;
    update_mesh_indices(id: number, index_data: Uint8Array, byte_offset: number): void;
    update_mesh_vertices(id: number, vertex_data: Uint8Array): void;
    upload_dynamic_texture(id: number, revision: number, width: number, height: number, data: Uint8Array): boolean;
    /**
     * Uploads compute-only per-object temporal bounds (`bounds_mode = 1`) and arms two-phase HZB culling.
     */
    upload_occlusion_culling_data(object_bounds_bytes: Uint8Array, byte_len: number, width: number, height: number, curr_vp: Float32Array, prev_vp: Float32Array, reset_hzb: boolean, frustum_cull_enabled: boolean): void;
    /**
     * Uploads deferred visible-surface indirection rows, previous-frame object transforms,
     * and the 144-byte temporal view uniform.
     */
    upload_visible_surface_data(visible_surface_rows: Uint32Array, prev_objects_bytes: Uint8Array, temporal_view_bytes: Uint8Array): void;
    write_buffer(id: number, offset: number, data: Uint8Array): void;
    /**
     * Writes tightly packed texels to one mip of one array layer of a kernel texture.
     */
    write_texture_layer(id: number, mip_level: number, layer: number, bytes: Uint8Array): void;
    /**
     * Writes a sub-region of an owned texture.
     */
    write_texture_region(id: number, bytes: Uint8Array, offset: number, bytes_per_row: number, rows_per_image: number | null | undefined, origin_x: number, origin_y: number, origin_z: number, width: number, height: number, depth_or_array_layers: number): void;
}

/**
 * Compose a WGSL shader via naga_oil and serialise the composed naga module
 * back to WGSL text (plan-strategy D-01 Rust-side composer).
 */
export function compose_shader(entry_source: string, imports_json: string, defines_json: string, normalize?: Function | null): string;

/**
 * Creates a kernel that owns its device on the host's WebGPU (`"webgpu"`) or WebGL2
 * (`"webgl2"`) implementation. With a canvas it presents to that canvas itself; with `null`
 * it is headless and renders only into its own textures. On WebGPU, a function passed as
 * `on_device_created` receives the `GPUDevice` before the kernel creates any resource on it; a returned promise
 * is awaited. `premultiplied_alpha` selects how the page composites the canvas.
 */
export function createWasmWgpuKernelForCanvas(canvas: any, backend: string, on_device_lost: Function, on_device_created: any, premultiplied_alpha?: boolean | null, disable_indirect_first_instance?: boolean | null): Promise<WasmWgpuRenderKernel>;

/**
 * `ValidatedModule` + options JSON -> `BindGroupLayoutDescriptor[]` JSON string.
 *
 * `options_json` shape: `{ "dynamicOffsets": [{ "group": u32, "binding": u32 }, ...] }`.
 * The naga IR does not express the dynamic-offset dimension (see research Finding 2
 * footnote), so it is injected via JS-side options.
 */
export function emit_reflection(validated: ValidatedModule, options_json: string): string;

/**
 * Exposes the render-wasm linear WebAssembly.Memory for zero-copy TypedArray views in JS.
 */
export function kernelWasmMemory(): any;

/**
 * WGSL source -> `naga::Module`. On failure throws a `JsError` whose payload carries
 * `message` / `line_num` / `line_pos`.
 */
export function parse(source: string): ParsedModule;

/**
 * Produce portable WGSL for each selected compute entry; never driver binaries.
 */
export function specialize_compute_entries(source: string, entries_json: string): string;

export function start(): void;

/**
 * A WebGL program's two stages -> one validated WGSL module, as JSON.
 *
 * The stages are linked as a WebGL program links them: uniforms are shared by
 * name in one block, and the fragment stage reads the vertex stage's outputs
 * by name. Failures throw as `translate_glsl_stage` does; a parse position
 * refers to the stage that failed.
 */
export function translate_glsl_program(vertex: string, fragment: string, options_json: string): string;

/**
 * One GLSL stage -> validated WGSL and its interface, as JSON.
 *
 * Vulkan GLSL must declare explicit locations and bindings. With `webgl` the
 * frontend resolves a WebGL program's loose interface itself: bare uniforms,
 * combined samplers, unlocated varyings and `gl_FragColor`. A parse failure
 * throws the `parse` payload shape for the first diagnostic with every
 * diagnostic in `summary`; a validation failure throws the validator's prose.
 */
export function translate_glsl_stage(source: string, options_json: string): string;

/**
 * `naga::Module` -> `ModuleInfo`. On failure throws a `JsError` whose message is the
 * validator's prose diagnostic (no source position is attached).
 */
export function validate(parsed: ParsedModule): ValidatedModule;

/**
 * Validate the selected graphics stages, rather than merely the whole module.
 */
export function validate_render_entries(validated: ValidatedModule, vertex: string, fragment?: string | null, color_formats?: string | null): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_blitzpainter_free: (a: number, b: number) => void;
    readonly __wbg_parsedmodule_free: (a: number, b: number) => void;
    readonly __wbg_uidocument_free: (a: number, b: number) => void;
    readonly __wbg_validatedmodule_free: (a: number, b: number) => void;
    readonly __wbg_wasmwgpurenderkernel_free: (a: number, b: number) => void;
    readonly blitzpainter_new: () => number;
    readonly blitzpainter_paint: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly compose_shader: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly createWasmWgpuKernelForCanvas: (a: any, b: number, c: number, d: any, e: any, f: number, g: number) => any;
    readonly emit_reflection: (a: number, b: number, c: number) => [number, number, number, number];
    readonly kernelWasmMemory: () => any;
    readonly parse: (a: number, b: number) => [number, number, number];
    readonly specialize_compute_entries: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly start: () => void;
    readonly translate_glsl_program: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly translate_glsl_stage: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly uidocument_active_modal: (a: number) => bigint;
    readonly uidocument_add_font: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly uidocument_attach_shadow: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_attribute: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_attribute_names: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_batch_geometry: (a: number, b: number, c: number) => [number, number];
    readonly uidocument_can_focus: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_children: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_clone_node: (a: number, b: bigint, c: number) => [bigint, number, number];
    readonly uidocument_collect_detached: (a: number, b: number, c: number) => [number, number, number];
    readonly uidocument_computed_style: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_create_element: (a: number, b: number, c: number) => [bigint, number, number];
    readonly uidocument_create_element_ns: (a: number, b: number, c: number, d: number, e: number) => [bigint, number, number];
    readonly uidocument_create_fragment: (a: number) => bigint;
    readonly uidocument_create_text: (a: number, b: number, c: number) => bigint;
    readonly uidocument_document_element: (a: number) => bigint;
    readonly uidocument_element_layer_rect: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_focus: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_focused: (a: number) => bigint;
    readonly uidocument_form_owner: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_has_detached_candidates: (a: number) => number;
    readonly uidocument_hit: (a: number, b: number, c: number) => [bigint, number, number];
    readonly uidocument_inner_html: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_input_bad_input: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_input_checked: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_input_selection: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_input_step: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_input_text: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_input_value: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_insert: (a: number, b: bigint, c: bigint, d: bigint) => [number, number];
    readonly uidocument_is_dirty: (a: number) => number;
    readonly uidocument_keyboard_focus: (a: number) => void;
    readonly uidocument_layout_version: (a: number) => number;
    readonly uidocument_matches: (a: number, b: bigint, c: number, d: number) => [number, number, number];
    readonly uidocument_namespace_uri: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_needs_clock_tick: (a: number) => number;
    readonly uidocument_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly uidocument_next_animation_wake_ms: (a: number) => number;
    readonly uidocument_node_type: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_number_step: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_number_stepper_hit: (a: number, b: bigint, c: number, d: number) => [number, number, number];
    readonly uidocument_option_selected: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_parent: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_query: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_radio_group: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_range_key: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_range_pointer: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_rect: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_remove: (a: number, b: bigint) => [number, number];
    readonly uidocument_remove_style_prop: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_reset_form: (a: number, b: bigint) => [number, number];
    readonly uidocument_resize_box_metrics: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_resource_errors: (a: number) => [number, number];
    readonly uidocument_resource_failed: (a: number, b: number, c: number, d: number) => [number, number];
    readonly uidocument_resource_requests: (a: number) => [number, number];
    readonly uidocument_resource_response: (a: number, b: number, c: number, d: number) => [number, number];
    readonly uidocument_resource_url: (a: number, b: number) => [number, number, number, number];
    readonly uidocument_root: (a: number) => bigint;
    readonly uidocument_scroll_by_user: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_scroll_into_view: (a: number, b: bigint, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly uidocument_scroll_metrics: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_scroll_to: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_select_close: (a: number, b: bigint) => [number, number];
    readonly uidocument_select_index: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_select_input_text: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_select_key: (a: number, b: bigint, c: number, d: number) => [number, number, number];
    readonly uidocument_select_options: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_select_pointer: (a: number, b: bigint, c: number, d: number, e: number) => [number, number, number];
    readonly uidocument_sequential_focus_target: (a: number, b: number) => bigint;
    readonly uidocument_set_active: (a: number, b: bigint) => [number, number];
    readonly uidocument_set_attribute: (a: number, b: bigint, c: number, d: number, e: number, f: number) => [number, number];
    readonly uidocument_set_canvas_image: (a: number, b: bigint, c: number, d: number, e: number, f: number) => [number, number];
    readonly uidocument_set_canvas_layer_promoted: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_set_hover: (a: number, b: bigint) => [number, number];
    readonly uidocument_set_hover_at: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_set_inner_html: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_set_input_checked: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_set_input_selection: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_set_input_text: (a: number, b: bigint, c: number, d: number) => [number, number, number];
    readonly uidocument_set_input_value: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_set_option_selected: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_set_reduced_motion: (a: number, b: number) => void;
    readonly uidocument_set_safe_area_insets: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly uidocument_set_select_index: (a: number, b: bigint, c: number) => [number, number];
    readonly uidocument_set_style: (a: number, b: bigint, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly uidocument_set_style_prop: (a: number, b: bigint, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly uidocument_set_text_content: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_set_time: (a: number, b: number) => [number, number];
    readonly uidocument_set_viewport: (a: number, b: number, c: number, d: number) => [number, number];
    readonly uidocument_shadow_host: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_shadow_root: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_show_modal: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_show_validation_message: (a: number, b: bigint, c: number, d: number) => [number, number];
    readonly uidocument_style_priority: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_style_value: (a: number, b: bigint, c: number, d: number) => [number, number, number, number];
    readonly uidocument_tag_name: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_template_content: (a: number, b: bigint) => [bigint, number, number];
    readonly uidocument_text_content: (a: number, b: bigint) => [number, number, number, number];
    readonly uidocument_touch_pan_axes: (a: number, b: bigint) => [number, number, number];
    readonly uidocument_viewport_height: (a: number) => number;
    readonly uidocument_viewport_width: (a: number) => number;
    readonly uidocument_with_resources: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number];
    readonly validate: (a: number) => [number, number, number];
    readonly validate_render_entries: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly wasmwgpurenderkernel_abandon_frame: (a: number) => void;
    readonly wasmwgpurenderkernel_abort_frame_batch: (a: number) => void;
    readonly wasmwgpurenderkernel_abort_in_flight_readbacks: (a: number) => void;
    readonly wasmwgpurenderkernel_begin_frame: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_begin_frame_batch: (a: number) => void;
    readonly wasmwgpurenderkernel_begin_hzb_read_cull_counters: (a: number) => [number, number, number];
    readonly wasmwgpurenderkernel_begin_hzb_read_prev_mip: (a: number, b: number) => [number, number, number];
    readonly wasmwgpurenderkernel_begin_read_buffer: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmwgpurenderkernel_begin_readback_ticket: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_begin_submitted_work_done: (a: number) => number;
    readonly wasmwgpurenderkernel_cmd_buffer_capacity: (a: number) => number;
    readonly wasmwgpurenderkernel_commit_scene_delta_len: (a: number, b: number) => [number, number, number];
    readonly wasmwgpurenderkernel_completed_work_serial: (a: number) => number;
    readonly wasmwgpurenderkernel_copy_external_image_to_texture: (a: number, b: number, c: any, d: number, e: number, f: number, g: number) => [number, number];
    readonly wasmwgpurenderkernel_create_buffer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly wasmwgpurenderkernel_create_dynamic_texture: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmwgpurenderkernel_create_material: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly wasmwgpurenderkernel_create_mesh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number];
    readonly wasmwgpurenderkernel_create_sampler: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => [number, number, number];
    readonly wasmwgpurenderkernel_create_texture: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number, number];
    readonly wasmwgpurenderkernel_cull: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly wasmwgpurenderkernel_cull_lights_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_cull_summary_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_cull_vp_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_delta_buffer_capacity: (a: number) => number;
    readonly wasmwgpurenderkernel_destroy_buffer: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_dynamic_texture: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_material: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_mesh: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_sampler: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_shader_program: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_destroy_texture: (a: number, b: number) => [number, number];
    readonly wasmwgpurenderkernel_device_limits: (a: number) => [number, number];
    readonly wasmwgpurenderkernel_discard_readback_ticket: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_enable_pass_timing: (a: number, b: number, c: number) => number;
    readonly wasmwgpurenderkernel_end_frame_batch: (a: number) => void;
    readonly wasmwgpurenderkernel_ensure_cmd_buffer: (a: number, b: number) => number;
    readonly wasmwgpurenderkernel_ensure_delta_buffer: (a: number, b: number) => number;
    readonly wasmwgpurenderkernel_float16_storage_load_mask: (a: number) => number;
    readonly wasmwgpurenderkernel_gpu_memory_bytes: (a: number) => number;
    readonly wasmwgpurenderkernel_hdr_color_targets: (a: number) => number;
    readonly wasmwgpurenderkernel_hzb_is_history_valid: (a: number) => number;
    readonly wasmwgpurenderkernel_hzb_prev_info: (a: number) => [number, number];
    readonly wasmwgpurenderkernel_hzb_pyramid_memory_bytes: (a: number) => number;
    readonly wasmwgpurenderkernel_import_gpu_texture: (a: number, b: number, c: any) => [number, number];
    readonly wasmwgpurenderkernel_native_buffer: (a: number, b: number) => any;
    readonly wasmwgpurenderkernel_native_device: (a: number) => any;
    readonly wasmwgpurenderkernel_object_count: (a: number) => number;
    readonly wasmwgpurenderkernel_peak_mesh_retiring_bytes: (a: number) => number;
    readonly wasmwgpurenderkernel_poll_pass_timing: (a: number, b: number) => [number, number, number, number];
    readonly wasmwgpurenderkernel_poll_read_buffer: (a: number, b: number) => [number, number, number];
    readonly wasmwgpurenderkernel_poll_readback_ticket: (a: number, b: number) => [number, number, number];
    readonly wasmwgpurenderkernel_prewarm_surface_pipelines: (a: number, b: number, c: number) => number;
    readonly wasmwgpurenderkernel_receipt_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_register_shader_program: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number) => [number, number, number];
    readonly wasmwgpurenderkernel_release_pass_timing: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_remove_object_world_origin_f64: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_reset_visible_surface_hzb: (a: number) => void;
    readonly wasmwgpurenderkernel_resize_surface: (a: number, b: number, c: number) => [number, number];
    readonly wasmwgpurenderkernel_resolved_cmds_len: (a: number) => number;
    readonly wasmwgpurenderkernel_resolved_cmds_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_scene_bounds_bytes: (a: number) => number;
    readonly wasmwgpurenderkernel_scene_occlusion_draws_bytes: (a: number) => number;
    readonly wasmwgpurenderkernel_scene_row_to_object_id_len: (a: number) => number;
    readonly wasmwgpurenderkernel_scene_row_to_object_id_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_set_capture_resolved: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_external_texture: (a: number, b: number, c: any) => [number, number];
    readonly wasmwgpurenderkernel_set_forward_screen_prefilter: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_forward_screen_sky_sh: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_forward_screen_skylight: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_host_surface_texture: (a: number, b: any) => [number, number];
    readonly wasmwgpurenderkernel_set_mesh_external_vertex_buffer: (a: number, b: number, c: number) => [number, number];
    readonly wasmwgpurenderkernel_set_mesh_submeshes: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_set_mesh_vertex_streams: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_set_object_world_origin_f64: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmwgpurenderkernel_set_pass_labels: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_pre_view_translation: (a: number, b: number, c: number, d: number) => void;
    readonly wasmwgpurenderkernel_set_reflection_probes: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_scene_bounds_enabled: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_scene_cloud_shadow: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_scene_light_function_atlas: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_scene_light_modifiers: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmwgpurenderkernel_set_scene_ltc_textures: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_scene_occlusion_draws_enabled: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_scene_planar_reflection: (a: number, b: number, c: number) => void;
    readonly wasmwgpurenderkernel_set_scene_shadow_arrays: (a: number, b: number, c: number, d: number) => void;
    readonly wasmwgpurenderkernel_set_scene_shadow_map: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_set_skin_joints: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_set_surface_display_p3: (a: number, b: number) => [number, number, number];
    readonly wasmwgpurenderkernel_set_visible_surface_two_phase: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly wasmwgpurenderkernel_submit_frame_words: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmwgpurenderkernel_submitted_bitmap_len: (a: number) => number;
    readonly wasmwgpurenderkernel_submitted_bitmap_ptr: (a: number) => number;
    readonly wasmwgpurenderkernel_submitted_scene_draw_count: (a: number) => number;
    readonly wasmwgpurenderkernel_submitted_triangle_count: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_compute: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_cube_array_depth: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_depth32float_stencil8: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_extended_lighting: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_float16_filterable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_forward_extras: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_hzb_occlusion: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_indirect_first_instance: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_occlusion_draws: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_primitive_index: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_r16float_renderable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_rg11b10ufloat_renderable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_rg16float_renderable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_rgba16float_renderable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_rgba32float_renderable: (a: number) => number;
    readonly wasmwgpurenderkernel_supports_scene_4bgl: (a: number) => number;
    readonly wasmwgpurenderkernel_surface_format: (a: number) => [number, number];
    readonly wasmwgpurenderkernel_take_device_error: (a: number) => [number, number];
    readonly wasmwgpurenderkernel_take_pass_timing_ticket: (a: number) => number;
    readonly wasmwgpurenderkernel_timestamp_period_ns: (a: number) => number;
    readonly wasmwgpurenderkernel_trim_pool_textures: (a: number) => number;
    readonly wasmwgpurenderkernel_unregister_borrowed_texture: (a: number, b: number) => void;
    readonly wasmwgpurenderkernel_update_material_params: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_update_mesh_indices: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly wasmwgpurenderkernel_update_mesh_vertices: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmwgpurenderkernel_upload_dynamic_texture: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly wasmwgpurenderkernel_upload_occlusion_culling_data: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
    readonly wasmwgpurenderkernel_upload_visible_surface_data: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly wasmwgpurenderkernel_write_buffer: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly wasmwgpurenderkernel_write_texture_layer: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly wasmwgpurenderkernel_write_texture_region: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number];
    readonly Servo_NumericType_MatchesAngle: (a: number) => number;
    readonly Servo_NumericType_MatchesLength: (a: number) => number;
    readonly Servo_NumericType_MatchesLengthPercentage: (a: number) => number;
    readonly Servo_NumericType_MatchesNumber: (a: number) => number;
    readonly Servo_NumericType_MatchesPercentage: (a: number) => number;
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___js_sys_355acd568762d170___Function_fn_wasm_bindgen_dac8079edfc1d8c6___JsValue_____wasm_bindgen_dac8079edfc1d8c6___sys__Undefined___js_sys_355acd568762d170___Function_fn_wasm_bindgen_dac8079edfc1d8c6___JsValue_____wasm_bindgen_dac8079edfc1d8c6___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wasm_bindgen_dac8079edfc1d8c6___sys__JsNullable_wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuAdapter__GpuAdapter___core_608f92abc48d28da___result__Result_____wasm_bindgen_dac8079edfc1d8c6___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wasm_bindgen_dac8079edfc1d8c6___sys__JsNullable_wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuAdapter__GpuAdapter___core_608f92abc48d28da___result__Result_____wasm_bindgen_dac8079edfc1d8c6___JsError___true__243: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wasm_bindgen_dac8079edfc1d8c6___sys__JsNullable_wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuAdapter__GpuAdapter___core_608f92abc48d28da___result__Result_____wasm_bindgen_dac8079edfc1d8c6___JsError___true__246: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wasm_bindgen_dac8079edfc1d8c6___sys__JsNullable_wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuAdapter__GpuAdapter___core_608f92abc48d28da___result__Result_____wasm_bindgen_dac8079edfc1d8c6___JsError___true__247: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuDeviceLostInfo__GpuDeviceLostInfo______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_dac8079edfc1d8c6___convert__closures_____invoke___wgpu_5333099fd26f49b1___backend__webgpu__webgpu_sys__gen_GpuDeviceLostInfo__GpuDeviceLostInfo______true__245: (a: number, b: number, c: any) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

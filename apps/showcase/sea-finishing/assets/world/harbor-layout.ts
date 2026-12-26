/**
 * 港湾场景布局配表（harbor_scene_layout）的类型视图。
 * 运行时由 sea-scene.pack / fp-rig.pack 读取 GameConfig.harborLayout 后按此结构使用。
 */
export type HarborLayout = {
  readonly island: {
    readonly center: readonly [number, number, number];
    readonly radius_m: number;
    readonly peak_m: number;
  };
  readonly shore: {
    readonly wall_below_m: number;
    readonly wall_above_m: number;
    readonly walkway_y: number;
    readonly walkway_depth_m: number;
  };
  readonly pier: {
    readonly root_z: number;
    readonly main_length_m: number;
    readonly main_width_m: number;
    readonly deck_y: number;
    readonly cross_length_m: number;
    readonly cross_width_m: number;
    readonly cross_side: number;
    readonly deck_thickness_m: number;
    readonly deck_surface_offset_m: number;
    readonly deck_uv_scale: number;
  };
  readonly camera: {
    readonly stand_z: number;
    readonly stand_x_offset_m: number;
    readonly height_m: number;
    readonly look_at: [number, number, number];
  };
  readonly docked_boat: {
    readonly offset_along_m: number;
    readonly offset_side_m: number;
    readonly boarding_inset_m: number;
    readonly boarding_half_span_m: number;
    readonly boarding_radius_m: number;
    readonly yaw_deg: number;
    readonly scale?: number;
    readonly draft_m?: number;
    readonly hull_material: string;
    readonly navy_material?: string;
    readonly bottom_material?: string;
    readonly deck_material?: string;
    readonly trim_material: string;
    readonly rub_rail_material?: string;
    readonly cushion_material?: string;
    readonly console_dark_material?: string;
    readonly stainless_material?: string;
    readonly windshield_material?: string;
    readonly motor_material: string;
    readonly motor_accent_material?: string;
  };
  readonly hotspots: readonly {
    readonly id: string;
    readonly along_m: number;
    readonly side_m: number;
    readonly facing: string;
  }[];
};

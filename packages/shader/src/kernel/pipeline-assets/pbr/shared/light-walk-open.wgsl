  var KERNEL_WALK_NEXT: u32 = 0u;
  for (var KERNEL_WALK_AT: u32 = 0u; KERNEL_WALK_AT != 0xffffffffu; KERNEL_WALK_AT = KERNEL_WALK_NEXT) {
    let KERNEL_WALK_NODE = s_light_tree[KERNEL_WALK_AT];
    let KERNEL_WALK_IN = all(KERNEL_WALK_POSITION >= KERNEL_WALK_NODE.box_min) && all(KERNEL_WALK_POSITION <= KERNEL_WALK_NODE.box_max);
    KERNEL_WALK_NEXT = select(KERNEL_WALK_NODE.skip, KERNEL_WALK_AT + 1u, KERNEL_WALK_IN && KERNEL_WALK_NODE.light == 0xffffffffu);
    if (KERNEL_WALK_NEXT <= KERNEL_WALK_AT) {
      KERNEL_WALK_NEXT = 0xffffffffu;
    }
    if (!KERNEL_WALK_IN || KERNEL_WALK_NODE.light == 0xffffffffu) {
      continue;
    }
    let KERNEL_WALK_INDEX = KERNEL_WALK_NODE.light;
    let KERNEL_WALK_LIGHT = s_lights[KERNEL_WALK_INDEX];
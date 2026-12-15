// Joint groups: named joint subtrees a game can stop sampling (fingers, face, helper
// bones on a distant character). A disabled group holds its last pose; procedural
// stages still apply. Groups are declared, not inferred: a joint that carries no skin
// weight can still drive a prop attached at run time.

/** A named group: every rig joint in the subtree of each root. */
export interface RigGroupDefinition {
  readonly name: string;
  readonly roots: readonly string[];
  /**
   * `AnimationLod` tier (1 to 3) from which the group is held, as if disabled; for
   * face and finger joints on a distant character. Omitted: tiers never hold it.
   */
  readonly heldFromTier?: number;
}

export interface CompiledGroup {
  readonly name: string;
  /** Member joint indices; empty when a root is outside the rig. */
  readonly joints: Int32Array;
  /** First tier that holds the group; Infinity when tiers never do. */
  readonly heldFromTier: number;
}

/** Definition problems, or undefined. */
export function groupsProblem(groups: readonly RigGroupDefinition[]): string | undefined {
  const names = new Set<string>();
  for (const group of groups) {
    if (typeof group?.name !== 'string' || group.name.length === 0)
      return 'each group needs a non-empty name';
    if (names.has(group.name)) return `group '${group.name}' is declared twice`;
    names.add(group.name);
    if (
      !Array.isArray(group.roots) ||
      group.roots.length === 0 ||
      !group.roots.every((root) => typeof root === 'string')
    )
      return `group '${group.name}' needs root target IDs`;
    const tier = group.heldFromTier;
    if (tier !== undefined && !(tier === 1 || tier === 2 || tier === 3))
      return `group '${group.name}' heldFromTier must be 1, 2 or 3`;
  }
  return undefined;
}

/** Resolve each group's subtrees over parent-first joints. */
export function compileGroups(
  groups: readonly RigGroupDefinition[],
  parents: Int32Array,
  jointIndex: (targetId: string) => number,
): CompiledGroup[] {
  return groups.map((group) => {
    const heldFromTier = group.heldFromTier ?? Number.POSITIVE_INFINITY;
    const member = new Uint8Array(parents.length);
    for (const root of group.roots) {
      const index = jointIndex(root);
      if (index < 0) return { name: group.name, joints: new Int32Array(0), heldFromTier };
      member[index] = 1;
    }
    // Parents precede children, so one forward pass closes each subtree.
    for (let joint = 0; joint < parents.length; joint++) {
      const parent = parents[joint] as number;
      if (parent >= 0 && member[parent] === 1) member[joint] = 1;
    }
    const joints: number[] = [];
    member.forEach((flag, joint) => {
      if (flag === 1) joints.push(joint);
    });
    return { name: group.name, joints: Int32Array.from(joints), heldFromTier };
  });
}

/** Joint state: not in any group. */
export const JOINT_UNGROUPED = 0;
/** Joint state: in a disabled group; not sampled, replays its recorded pose. */
export const JOINT_HELD = 1;
/** Joint state: in enabled groups only; sampled, and its pose is recorded. */
export const JOINT_RECORDED = 2;

/**
 * Write each joint's group state into `held`; returns how many are held. A joint in
 * any disabled group, or in a group the LOD `tier` holds, is held.
 */
export function markHeld(
  groups: readonly CompiledGroup[],
  disabled: ReadonlySet<string>,
  held: Uint8Array,
  tier: number,
): number {
  held.fill(JOINT_UNGROUPED);
  for (const group of groups) {
    const off = disabled.has(group.name) || tier >= group.heldFromTier;
    const state = off ? JOINT_HELD : JOINT_RECORDED;
    for (const joint of group.joints) if (held[joint] !== JOINT_HELD) held[joint] = state;
  }
  let count = 0;
  for (let joint = 0; joint < held.length; joint++) if (held[joint] === JOINT_HELD) count++;
  return count;
}

**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文是供人阅读的中文版本；工具入口仍为 `SKILL.md`。

# forgeax-engine-navigation

ForgeAX 构建期 Recast NavMesh 烘焙与运行时走廊寻路。适用于在 Pack 中烘焙静态地面净空、加载 `navigation-mesh` 资产，或在运行时调用 `project`、`ground` 与 `findPath` 查询路线。

| 需求 | 入口 |
|:--|:--|
| 构建期静态地面 NavMesh 烘焙 | 在 `.pack.ts` 的 `build()` 中调用 `@forgeax/engine/import/navigation-bake` 的 `bakeNavigationMesh({ geometry, settings })`，将 `NavigationMeshAsset` POD 作为普通 Pack 输出返回（`kind: 'navigation-mesh'`）。 |
| 注册运行时解码器与加载资产 | 从 `@forgeax/engine/geometry/navmesh` 导入 `navigationMeshContribution`，调用 `assets.installDecoder(navigationMeshContribution.kind, navigationMeshContribution.decoder)`，再通过 `await assets.load(guid, navigationMeshContribution.kind)` 加载。 |
| 运行时投影与走廊寻路 | 将 `assets.read(handle).unwrap()` 传入 `createNavigationMesh(asset)`（可先用 `validateNavigationMesh` 校验），再调用 `navMesh.project(pos, maxDist)`、`navMesh.ground(pos, maxDist)` 或 `navMesh.findPath(start, goal, { maxProjection, maxVisited })`。 |
| 角色移动与碰撞解算 | `NavigationMesh` 是纯查询结构（不自动转向、避障或写入 World）。将返回的 `points`（`Float32Array` 三元组）喂给业务移动系统或运动学 `CharacterController`（`PhysicsWorld.moveAndSlide`）。 |
| 运行时 NavMesh 更新 | 通过 `assets.update` / `assets.replace` 提交新的 `NavigationMeshAsset`，随后从 `assets.read(handle)` 重建 `NavigationMesh` 查询实例并取消/重算当前路径。 |

路线仅提供移动意图。请按角色真实碰撞体占地与转向净空设置 `settings.radius`、`settings.height`、`settings.maxStep` 和 `settings.maxSlopeDeg`。几何修改需通过各自所属模块同步更新碰撞几何与导航内容；仅更新渲染网格不会同步更新两者。`bakeNavigationMesh` 运行于构建期（Node / Pack 构建），浏览器运行时通过 `@forgeax/engine/geometry/navmesh` 消费烘焙产物。

烘焙导航网格布局、校验上限与查询错误码（`navigation-invalid-input`、`navigation-projection-miss`、`navigation-unreachable`、`navigation-budget-exceeded`）见 [Geometry NavMesh 契约](../../packages/geometry/README.md)。无效、不可达或预算耗尽的结果不能视为到达。

运行包测试并在真实浏览器/运行时中验证角色沿走廊的实际位移。可见输出异常且原因不明时，修改着色器或材质之前先用 RHI Debug 捕获真实帧。

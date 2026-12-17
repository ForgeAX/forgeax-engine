**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-debug-draw

ForgeAX 即时模式调试几何。适用于不创建 ECS 实体就可视化位置、碰撞体、视锥、坐标轴或半径。

> debug-draw 可视化玩法事实：`app.debugDraw.line(a, b, RED)` 在最终帧绘制线框几何，不需要 ECS 实体、组件或系统。GPU 录制和帧分析使用 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.zh-CN.md)。

## 理解模型

- 形状调用 `line` / `sphere` / `aabb` / `frustum` / `arrow` / `axes` 在只使用 CPU 的 `DebugDrawSource` 中暂存顶点。
- 渲染器每帧取走一次暂存批次，在色调映射之后绘制到场景之上；下一帧开始时暂存区为空。
- 不持久保留任何形状：下一帧不再调用，该形状就不再出现。
- 模块已收敛并入 `packages/render/src/debug-draw`（通过 `@forgeax/engine/render/debug-draw` 与 `@forgeax/engine-render` 暴露）：`DebugDrawSource` 仅依赖 `@forgeax/engine/math` 在 CPU 侧暂存顶点，所有 GPU 对象归渲染器所有；没有设备级入口，也不需要手动 flush。

## 用法

`createApp` 会自动挂载 `app.debugDraw`。在任意 Update 系统中使用 `@forgeax/engine/math` 的 `vec3.create(...)` / `Mat4` 与 `[r, g, b, a]` 颜色调用 `line`、`sphere`、`aabb`、`frustum`、`arrow` 或 `axes` 即可，无需手动 flush。`app.debugDraw` 归 App 所有，`app.dispose()` 负责销毁。完整可编译示例见 [`debug-draw.ts`](../../packages/engine/examples/debug-draw.ts)。

## 速查

| API | 顶点数 |
|:--|:--|
| `line(a, b, color)` | 2 |
| `sphere(center, radius, color, segments?)` | $3 \times 2 \times \text{segments}$（默认 16：96） |
| `aabb(min, max, color)` | 24 |
| `frustum(viewProj, color)` | 24 |
| `arrow(start, end, color, tipLength?)` | 10 |
| `axes(worldMat, length)` | 30 |

`ColorLike` 接受 `[r, g, b, a?]` 元组、`Float32Array` 或带品牌的 `Color`。

- **深度**：绘制时场景深度只读，比较方式为 `less-equal`，前方的不透明几何会遮挡线条。
- **容量**：暂存区从 1024 个顶点开始，按倍数增长，上限 1,000,000。超过上限的帧保留能容纳的部分、丢弃其余并警告一次；下一帧不受影响。

## 常见陷阱

- **为调试线创建网格实体**：实体会存活到下一帧并留下过期几何。请暂存形状。
- **只暂存一次**：即时模式要求每个可见帧都重新暂存形状。
- **以为销毁后会报错**：形状调用不再暂存任何内容，只警告一次。
- **混淆 debug-draw 与 rhi-debug**：前者绘制玩法覆盖层，后者记录 GPU 调用。
- **过大的 `segments`**：10,000 段即每个球 60,000 个顶点；暂存区会增长，但帧仍会完成。

## 延伸阅读

- 契约与所有权：[`packages/render/src/debug-draw/README.md`](../../packages/render/src/debug-draw/README.md)。

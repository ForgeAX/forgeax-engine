---
name: forgeax-engine-3a
description: >-
  在 ForgeAX 上做出 3A 级效果：先保证帧率，再追求渲染质量和丰富的程序化内容。
  当游戏需要达到高端作品的画面与性能，或画面显得平、空、拉伸、噪或慢时使用。
---

# forgeax-engine-3a

[English](SKILL.md)

一帧高端画面由四件事按顺序决定：实测过的帧率、能塑造场景的光、在任何距离都站得住的
表面、足够多的内容使画面没有空白。本技能给出工作顺序、每一步需要的证据，以及最耗时间
的陷阱。它适用于任何类型的游戏；示例提到室外场景，只是因为这些规则最先在那里得到验证。

API 细节交给各自的技能：`forgeax-engine-render-pipeline`（相机、光、后处理）、
`forgeax-engine-material` 与 `forgeax-engine-shader`（表面）、`forgeax-engine-modeling`
（主角级网格）、`forgeax-engine-assets`（Pack）、`forgeax-engine-performance` 与
`forgeax-engine-rhi-debug`（深入诊断）。

## 从一张图开始

做任何资产之前，先确定完成后的画面是什么样。没有目标图，每个功能都只会被单独调好，各部分
拼不成一个地方，也无从判断离目标还有多远。用本技能做的前两个切片是一个湖、一片森林、云，
外加一个毫不相干的大厅，里面放着模板自带的机器人：每一部分都渲染正确，整体却说不通。

1. **一个设定。** 一个地方、一个主角、一种情绪，用一段话写清。每个资产都必须有出现在那里的
   理由。
2. **两到三个关键镜头的概念图。** 会话里有图像生成工具就直接生成；没有就写好提示词，请用户
   提供图片。图片和简报放在游戏旁边，不放进 Engine。
3. **对齐相机。** 每个关键镜头一个固定的捕获相机，构图与概念图一致。
4. **先对比，再列清单。** 每次迭代后把捕获和概念图并排打开，写下最大的五处差异，从大到小：
   先轮廓和构图，再光和明暗，再材质，最后细节。清单的第一项就是下一个任务。
5. **砍掉画面里没有的东西。** 渲染得再好、但概念图里没有的功能，删掉而不是继续打磨。

本节记录的是评审之后采纳的流程；尚未用生成的概念图完整跑过一遍。

## 工作顺序

按顺序做。每一步以一次查看结束；从第 2 步起还要有一次测量。

1. **对照组与预算。** 在游戏旁边放一份未改动的模板副本，用同样的方式测量两者。写下目标：
   分辨率、帧率、设备。
2. **世界尺度与唯一权威。** 以米为单位确定可玩空间，并写出定义它的函数（见
   [唯一权威](#唯一权威)）。
3. **光。** 一盏角度经过考虑、投射阴影的主光，加上天空和曝光。灰色材质下读不出来的
   场景，贴图也救不回来。
4. **表面。** 先做地面和大面积表面：它们占据画面的大部分。
5. **填充。** 按规则批量散布，使用实例化和 LOD。
6. **纵深与镜头。** 大气、雾、抗锯齿、Bloom、调色。
7. **主角级内容。** 只在相机停留的对象上投入建模精力。

每一步之后只改一件事，从同一组固定相机查看，再重新测量。一次改多处会掩盖是哪一处弄坏
了画面：第一次会话里，一次编辑同时打开了阴影、TAA 和 Bloom，地形变黑；逐项修改本可以
省掉随后的二分排查。

## 证据

### 像素

- 整个项目固定三台相机，每次查看都用它们：**hero**（预期镜头）、**close**（距地面或
  道具一两米）、**far**（最长视线）。大多数缺陷只在其中一个里出现：拉伸的贴图在近景，
  锯齿和空旷的地平线在远景。

  ```bash
  pnpm exec forgeax dev start --headless true
  pnpm exec forgeax dev look --hide-ui true --viewports 1280x720 --json \
    --cameras '[{"name":"hero","position":[x,y,z],"target":[x,y,z]},{"name":"close",...}]'
  ```

- `--viewports` 和 `--cameras` 需要无头 owner。由 `look` 按需启动的 owner 是有头的，会以
  `live-look-viewport-unavailable` 拒绝它们：先运行 `dev start --headless true`，每次
  `dev stop` 之后也要重新运行。
- 再加一个**高处**视角（从 50 米以上向下看）和一个**掠射**视角（水面或平地上方一米），
  都放在远离玩家出生点的地方。细节层次、可见性和雾都与视角有关：通过游戏相机看正确的场景，
  在 150 米外可能是错的，而游戏相机要等玩家走到那里才会暴露。
- 打开每一张 PNG。look 成功只表示截到了一帧；天空正确而地形全黑的画面同样是一次成功的 look。
- 先回答 `forgeax-engine-authoring` 里的视觉自查，再回答下面的[质量标准](#质量标准)。

### 帧率

- **不要引用无头模式的帧率。** 无头浏览器自己控制节奏：同一台机器上，未改动的模板无头
  为 20 FPS，有头为 80 FPS。
- 用 [`scripts/frame-intervals.mjs`](scripts/frame-intervals.mjs) 在有头模式、声明的
  分辨率下测量：它记录静止和持续运动时的完成帧间隔，报告 FPS、p50、p95 和最大值。
- 同一次会话里用同一脚本测量对照项目。没有对照的数字无法区分场景与机器。
- 完成的帧落在显示器的刷新间隔上。在 120 Hz 显示器上中位数接近 17 毫秒、p95 接近 33 毫秒，
  说明多数帧错过一个间隔、少数错过三个：平均值（"52 FPS"）掩盖了真正的任务是让每一帧都落在
  同一个边界之内。
- 看 p95 和最大值，不只看平均。中位数 14 ms 而 p95 为 86 ms 是周期性卡顿，平均只有
  24 FPS。

### 时间花在哪

先归因再优化。沿着下表往下走，得到答案就停。

拿不到 GPU 逐 pass 计时时就做消融：每次去掉一组内容（树、地被、水、云、抗锯齿模式），各自与
同一个基线比较。然后直接检验怀疑的原因。如果让某个网格提早很多切到低级 LOD 却毫无变化，说明
它的开销是按像素算的（过度绘制、alpha 测试、阴影 pass），而不是按三角形算的，再加 LOD 也没用。

| 步骤 | 命令 | 告诉你 |
|:--|:--|:--|
| 阶段 | `dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}'`，然后 `profile capture --frameLimit 120` 和 `profile summary --artifact <path>` | Engine 与 Render 各阶段的 CPU。开启 Worker 时只能采到 Engine 阶段 |
| 函数 | [`scripts/cpu-profile.mjs`](scripts/cpu-profile.mjs) | 慢阶段内最热的函数及其调用者 |
| Pass 与绘制 | `dev start --rhi-capture true`、`rhi capture`、`rhi summary --artifact <tape> --passes true` | 每个 pass 的绘制数和管线 |

如果每帧 CPU 很小而帧仍然慢，开销在 GPU 或呈现上：先检查对照、分辨率和 pass 列表，
再看场景。函数剖析里 `(idle)` 占比很大说明同一件事：主线程在等待，优化 JavaScript 不会
提高帧率。

`rhi timing --artifact <tape>` 给出每个 pass 的 GPU 时间，但只在 GPU 空闲时有效。先停掉
dev owner，并在看任何数字之前先读 `valid` 和 `invalidReasons`。如果每个 pass 报告的时间
几乎相同，说明有别的进程在共用 GPU（一张动态壁纸就够了），这些数字是时间片而不是开销。
在这种负载下对照比较仍然成立，逐 pass 计时不成立。

### 像素不对

改着色器之前先捕获出错的那一帧。`rhi summary --passes` 显示哪个 pass 绘制了该对象；
`rhi inspect --workIndex <n> --fields '["pipeline"]'` 显示它的深度、混合和入口点。把
出错的绘制与**同一 pass 里**正常的绘制对比：差别通常只有一个字段。

另外两种对比不需要回放设备，能解决大多数情况：

- **跨 pass 比绑定。** 对出错的绘制和主 pass 的一个绘制分别运行
  `rhi inspect --work-index <n> --fields '["bindings"]'`，再用 `rhi summary --label <regex>`
  查出资源名。某个槽位在一个 pass 里是 `fallback-*` 或 `*-neutral-*` 贴图，在另一个 pass 里
  是真实的表，说明出错的 pass 根本没有拿到这个输入。
- **跨 pass 比同一个对象。** 如果颜色 pass 绘制某对象时关闭了深度写入，那么更早的 pass 必须
  画过完全相同的几何。比较两个 pass 里该对象的绘制类型和数量：一个是直接绘制、另一个是
  间接绘制，可能意味着两套不同的细节层次选择。

读着色器代码之前先在场景里做消融：关掉一个组件，或把材质的一项设为零，然后再看一次。
三次观察就把一个水面缺陷定位到雾项上，随后的捕获显示了是哪个输入错了。

要读懂"洞"的颜色。地平线以上是天空色、以下接近黑色，并且被一条直线横穿互不相关的物体，
这是天空背景透过被拒绝或根本没画的片元露了出来，不是光照或材质的问题。

## 唯一权威

把世界写成位置和种子的纯函数，放在一个模块里，其余一切由它推导：

```ts
export function heightAt(x: number, z: number): number { /* 米 */ }
export function surfaceAt(x: number, z: number): { height; slope; /* 各层权重 */ }
```

- 地形 Pack 用它采样高度和图层权重。
- 散布用它决定什么长在哪里、长在什么高度。
- 玩法用它确定出生点和查询。

这样道具与它站立的地面一致，地貌的修改会带着所有东西一起移动。函数里不要有
`Math.random`、时钟和 I/O：Pack 构建每次运行都必须返回相同的字节。

## 程序化内容

### 噪声

引擎提供可平铺的 value 噪声和分形噪声用于贴图（`@forgeax/engine/modeling` 中的
`valueNoise`、`fractalNoise`），math 中有一维 Perlin。世界空间的场，每个项目写一次
带 `period` 参数的梯度、脊状和细胞噪声纯函数，同一份代码既能用于无缝贴图（设置
period），也能用于开放地形（period 为 0）。

形状比倍频数量更重要：

- 用距离或低频场遮罩大尺度特征，使可玩空间可用，地平线不会是平的。
- 用低频偏移扭曲脊状噪声的输入；未扭曲的山脊从上方看是规则图案。
- 对有设计意图的位置（出生点、道路、水盆地）向目标高度混合来整平。带浅滩的盆地会得到
  可信的岸线。

### 贴图

- 每种表面都从一张可平铺的**高度**场出发：反照率是高度和纹素的函数，法线贴图是它的梯度
  （`normalFromHeight`）。这样颜色和着色的细节是对齐的。
- `textureFrom` 接收线性颜色并自行编码 sRGB；数据贴图保持线性。
- 使用能整除贴图的格点周期，使每个倍频都精确平铺。
- 反照率要暗、饱和度要低。日照下的草在线性 0.05 到 0.15 附近看起来是草；0.4 看起来是
  塑料。

### 网格

- 有机道具：在网格上采样参数曲面 `p(u, v)`，法线取自它自身的偏导。一个辅助函数就能做
  巨石、树干、树冠裙摆和草叶。
- 把顶点色当作廉价的遮蔽：底面、内核和根部更暗，尖端更亮。Standard 材质会把基础色乘上
  它。
- 在 Pack 构建里用 `generatePackMeshLods` 生成 LOD（每个请求需要 `[0, 1]` 内的
  `maxError`，以及一到七个带 `triangleRatio` 和 `screenSize` 的 `levels`）。
- 薄的双面几何（草叶、叶片）需要在材质上设置 `renderState: { cullMode: 'none' }`。
- 硬表面和主角级资产使用建模内核（`forgeax-engine-modeling`）；它的高模到低模烘焙能
  给出手写网格做不到的细节。

### 填充

在构建期按规则放置，把结果作为场景里的 `Instances` 保存：

```ts
Instances: { transforms /* Float32Array，每个实例 16 个，列主序 */ }
```

每个网格变体一个实体，`Transform` 保持单位，位置写在实例矩阵里。可以推广的规则：

- **抖动网格：** 每个格子一个候选、加哈希偏移，覆盖均匀而没有成行感；用格子哈希使每个
  决定都可复现。
- **问表面：** 用坡度、高度和图层权重来接受或拒绝，也就是绘制地面所用的同一批事实。
- **成簇与空地：** 把接受概率乘上一个低频噪声。
- **小的多、大的少：** 把均匀随机数取幂得到缩放。
- **下沉与倾斜：** 把道具略微压入地面，并改变偏航和倾角。
- **密度随距离：** 密集的小型覆盖物只放在玩家可能到达的范围内。

### 植被

用光滑曲面（层叠的锥形裙边、团块）做的树冠在任何距离都像玩具。把枝条做成带生成枝条贴图的
alpha 遮罩**面片**：

- **贴图：** 一张竖长的 RGBA 贴图里画一根枝条：木质主轴、向梢部倾斜的侧枝、沿每根侧枝排开的
  针叶或小叶梳齿，整体在一个渐尖的轮廓内。把 `alphaCutoff` 同时传给 `textureFrom` 和材质，
  这样每一级 mip 保持相同的覆盖比例，远处的树冠不会变稀。
- **材质：** `Materials.standard({ baseColorTexture, alphaCutoff, alphaMode: 'opaque',
  roughness: 0.9, specular: 0.25, renderState: { cullMode: 'none' } })`。不写
  `alphaMode: 'opaque'` 时，贴图的 alpha 会保留在输出里，画布在这些位置变成半透明，后面的页面
  透出来：在白色页面上枝叶就是白的，而 `dev look --samples` 报告的 HDR 颜色仍然正确。用默认高光时，掠射角
  看到的枝叶会镜面反射天空，森林发蓝灰。
- **面片：** 每根枝条一条先上扬再下垂的带子，两到三段；再加一条绕枝条轴线滚转的带子，让枝条
  从侧面看有体积。沿渐细的树干一轮一轮排布，底部最长、最下垂。
- **法线：** 每个面片顶点的法线都指向远离树冠轴线的方向并略微朝上。这样整棵树像一个柔和的
  体积那样受光，而不是几百个各自受光的平面。
- **LOD 要自己写。** 简化器会删掉整张面片，只剩一根杆。用同一个生成器给 Mesh 写自己的链
  （`lods: [{ mesh, screenSize }]`；`screenSize` 即 Unreal 的 ScreenSize，包围球直径与视图高度之比，大网格可大于 1，按距离编写时用 `lodScreenSize({ radius, distance, fovY })` 换算）：更少的轮数和枝条、**更宽**的面片。某一级每根枝条只留
  一张面片时，让平放和滚转的面片交替：单张面片从侧棱方向看会消失。

要预算的是重叠，而不是三角形。在 2,800 棵树的森林里，每根枝条两张面片比一张多花 4 到 7 FPS，
而改变 LOD 距离没有任何影响：每一张重叠的面片都要在预深度和每一级阴影级联里再做一次 alpha
测试。每根枝条一张面片、平放与滚转交替，树冠依然饱满。

**阴影替身。** alpha 测试的树冠是阴影贴图里最贵的东西。给每种树再做一个不透明的低面数锥体
（24 个三角形），作为第二个 `Instances` 实体并使用相同的变换，放在
`MeshRenderer.renderLayers: 2`，同时设置 `Camera.cullMask: 1`。阴影贴图不看相机图层，所以锥体
会投影，却不会被画进颜色。树冠加 `ShadowParticipation: { cast: false }`。

锥体要**比树冠窄**，略小于树冠半径的一半。和树冠一样宽的锥体会让整个树冠落在自己的阴影里；
窄的锥体只遮住内侧背光的部分，枝梢保持受光，看起来有纵深，树冠也仍然接收地形、云和邻树的
阴影。这找回了 6 FPS；每棵树在地面上的影子比树冠窄。

全细节约 1,000 个三角形，较低两级约 300 和 100，在各个距离都有饱满的树冠。这比锥体前进了
一大步，但还不是照片级：近看枝条仍像蕨叶。风、漫透射和更精细的针叶贴图尚未测试。

约 37,000 个静态实例（树、巨石、草丛）在 Apple M6 上以 1280x720、TAA、Bloom 和四级
软阴影保持 60 FPS。静态实例在时域预通道里没有逐实例的 CPU 开销；如果
`record-schedule` 随实例数增长，先做分析，再考虑减少内容。

### 每个 Pack 先在 Node 里试跑

开发服务器里的 Pack 失败会被包在启动错误里。先直接导入 Pack 并调用 `build`：

```js
const pack = (await import(process.cwd() + '/assets/env/terrain.pack.ts')).default;
const result = await pack.build({ packageId: pack.packageId });
console.log(result.ok ? Object.keys(result.value).length : result.error);
```

用 Node 24 在游戏根目录运行，这样 TypeScript 会被剥离，`@forgeax/engine` 也能解析。
它还能在启动浏览器之前给出构建时间（预算是 15 秒）和输出数量。

## 渲染配方

按顺序添加，每加一项就查看一次。字段名在 `@forgeax/engine/render` 的组件上。

| 步骤 | 设置 | 原因 |
|:--|:--|:--|
| 主光 | `DirectionalLight { direction, color, intensity, castShadow: true }`，仰角 20 到 40 度 | 低角度的光带来长阴影和体积感；`castShadow` 默认为 false，`intensity` 默认为 1 |
| 阴影 | `cascadeCount: 4`，`shadowDistance` 接近可玩空间的远端，`shadowFilter: DirectionalShadowFilterValue.pcssMedium`，`contactShadowLength: 0.3` | 距离决定分辨率的分布；接触阴影让小道具落地 |
| 阴影投射者 | 地被（草、碎石）加 `ShadowParticipation: { cast: false }`；除非第四级可见，否则用三级级联 | 每一级级联都会重画所有投射者。实验场景里太阳阴影约占 5 毫秒；去掉 32,000 簇草和一级级联找回 5 到 9 FPS，接触阴影仍能让草贴地 |
| 天空 | `Atmosphere {}` 加一个不带资产的 `Skylight {}` | 环境光跟随太阳 |
| 相机 | `tonemap: TONEMAP_ACES_FILMIC`，`antialias: ANTIALIAS_TAA`，`far` 超过地平线 | 细小几何和高光需要时域抗锯齿 |
| Bloom | `bloom: BLOOM_ENABLED, bloomThreshold: 1, bloomIntensity: 0.2 到 0.3` | 默认阈值会让整个画面泛光 |
| 地面 | 带 `period`（米，5 到 15）的地形图层 | 见下文 |

### 阳光与阴影

没有漫反射 GI 时，没有任何东西把阳光反弹进阴影，天空补光是那里唯一的光，背阴的地面看起来
是黑的。用测量代替目测：

```bash
pnpm exec forgeax dev look --samples '[[<px>,<py>],[<px>,<py>]]' --json   # views[].samples[].hdr.luminance，色调映射之前
```

在阳光下和阴影里各取同一种材质。日光照片的比值大约在 1:6 到 1:8。超过 1:12 阴影就会
死黑；提高 `Skylight.intensity`（它代替缺失的反弹光）直到比值落入范围，再确认背阴的植被
没有发蓝。如果提高它对一种材质的影响远小于另一种，先比较两者的反照率，再怀疑渲染器。

### 地形

- `TerrainLayer` 接受 `period`：贴图重复的米数。不设置时一层在每个子分段只重复一次，
  宽达几十米，近看是糊的。细节小的图层（草、土）用 4 到 8 米，岩石用 10 到 20 米。
- `columns - 1` 和 `rows - 1` 必须是 `subsectionVertices - 1` 的倍数。
- 图层材质是普通 Standard，贴图用裸 GUID；坐标变换、采样器和自定义表面会被拒绝。
- 给实体一个静态 `RigidBody` 用于碰撞，`Transform` 只能平移。
- 地形准入错误带有 `detail.reason`，指出失败的阶段。

### 水

湖面或海面是一个材质：`surface: { model: 'single-layer-medium', module }`，pass 为
`forgeax::single-layer-medium`。模块返回法线、粗糙度以及每米的吸收和散射；光学计算由
渲染器完成。目前还没有一行代码的工厂函数。

吸收和散射按每米、按通道给出。水先吸收红光：吸收约 `[0.4, 0.1, 0.06]`、散射约
`[0.003, 0.011, 0.012]` 时，岸边能看清水底，几米深之内变成青绿再变暗。在地形高度函数里
塑造水底，让深度以及颜色有变化。

法线方面，三四个正弦波相加从上方看是平行条纹。用八个以上：方向围绕风向按黄金角展开，
波长按几何级数缩短、振幅随波长缩放，用一个慢波扭曲采样位置让波峰不保持笔直，并把小于
一个像素的波（世界坐标的 `fwidth`）淡化为额外的粗糙度，而不是任其产生锯齿。

水面要从高处视角和掠射视角检查，雾开和关各看一次。基本路径（深度着色、天空反射、太阳
闪光、高度雾）已验证；屏幕空间反射和平面反射、泡沫、岸线效果尚未验证。

### 室内与局部光源

室外的配方不能照搬；室内没有太阳、天空和雾可以依靠。

- **没有天空就不要写 `Skylight {}`。** 没有 `Atmosphere` 时，无资产的 Skylight 是一个满强度的
  均匀白色环境：所有表面发灰发白，看不到任何光斑。用
  `Skylight: { intensity: 0, ambientIrradiance: [r, g, b] }`，取 0.05 左右作为微弱补光，让灯来
  完成照明。
- **布局只有一个权威。** 把房间尺寸和开间间距放在一个模块里；网格、碰撞体和灯位都读它。
- **真实尺寸的网格，三平面材质。** 每面墙、每根柱和梁按真实尺寸建模
  （`createBoxGeometry(w, h, d)`），用 `triplanar: { space: 'object', scale: 1 / tileMetres }`
  贴图。用 `Transform` 缩放单位盒子会把贴图一起拉伸。
- **有来源的灯光。** 每盏灯都有可见的光源：一个自发光灯具（`emissiveIntensity` 15 到 30，
  足以产生泛光），正下方放一个 `SpotLight`。以米为单位，强度约 90、range 16、外锥角 78 度的
  聚光灯能照亮 7 米高的开间；260 会把整个房间冲白。从低开始往上加。
- **暖色主光，冷色点缀。** 在墙边和门边放低强度、相反色相的 `PointLight`，把主光照不到的面
  区分开。
- **阴影预算。** 先给间隔的灯具开 `castShadow`，只有在看得出缺阴影的地方再加。
- **反光的地面。** 粗糙度约 0.2，加一个覆盖整个房间的盒体投影 `ReflectionProbe`，每盏灯都会
  在地面上拉出一道光带，这是房间里最便宜的"质感"来源。

- **看得见的光锥。** 在想突出的开间上放一个 `VolumetricFog` 盒体，灯光就变成了体积：
  `{ light, spotLight, boundsMin, boundsMax, extinction, albedo, emission, anisotropy: 0.4,
  sampling: VolumetricFogSamplingValue.uniform }`。消光约每米 0.014 时能看见光锥，远处的墙仍然
  清楚；0.035 会把墙淹没。`light` 必须是 `PointLight` 或 `DirectionalLight`；聚光灯写在
  `spotLight` 里，并在同一位置配一个点光源。在场景资产里两者都写实体的 key。

一个 48 米长的大厅，六盏聚光灯（三盏投影）、五盏点光源、TAA 和泛光，帧率与对照持平
（1280x720 下 93 到 100 FPS，测量于加入雾体积之前）。漫反射 GI、贴花和主角级道具尚未测试。

### 云

没有云的天空是显得"没做完"的最省事的方式。`VolumetricCloudLayer` 使用一个 `cloud-material`，
其 WGSL 函数 `evaluateCloudMedium` 返回某一点每米的消光；从
`packages/render/examples/volumetric-clouds` 起步，把 Pack 和它的 `.wgsl` 放在一起。场景里该层
只需要 `material`、`bottomMeters`、`thicknessMeters`，要地面上移动的云影再加 `shadowMode: 1`
和 `castCloudShadows: true`。

看起来像积云的密度函数有三部分：

- **天气：** 低频二维噪声取阈值，分成彼此分离的云团。值噪声 fBm 紧密聚集在均值附近（四个
  倍频约 0.47），所以 40% 云量的阈值接近 0.5；随手取 0.3 会得到一整片阴天云层。
- **剖面：** 云底之上陡升，顶部圆滑回落，回落高度跟随天气值，强的云团高耸，弱的保持扁平。
- **侵蚀：** 减去三维噪声，越靠顶部减得越多，并通过一个**窄**的过渡带。过渡带宽了就是软团块。

消光约每米 0.01 时云顶明亮、云底发灰。参数单位只能是 `'m'`、`'m/s'`、`'m^-1'` 和
`'unitless'`。实验场景里该层在 1280x720 下花费 3 到 7 FPS。风、云质量预设和夜晚尚未测试。

## 陷阱

| 现象 | 原因 | 做法 |
|:--|:--|:--|
| `import ... is not a pure generation dependency` | 带 `apply` 参数的 Pack 在导入白名单下运行，白名单只覆盖渲染词汇的一小部分 | 使用 Terrain、阴影滤波或后处理组件的 Pack 不要带实时 `apply` 参数 |
| 删除模板参数后场景几乎全黑 | 模板通过这些参数设置太阳的颜色和强度 | 在光源上写明 `color` 和 `intensity` |
| 源码检出里 `project new` 报 `sdk-context-missing` | 只有打包的 SDK 才能发现模板 | 复制 `templates/game-3d`，把 `@forgeax/engine` 链接到 `packages/engine`，然后 `project engine use-local <engine>` |
| 帧率看起来被限制在 20 左右 | 无头模式的节奏 | 有头测量，并带对照 |
| 开雾时水面是纯白或雾色 | 在 Engine 提交 "Bind the frame atmosphere to the single-layer medium colour pass" 之前，水面 pass 用白色的后备天空计算雾 | 更新 Engine；要确认，把该 pass 的大气绑定与主 pass 对比 |
| 带 LOD 的实例化网格在 TAA 下、远离出生点处出现天空色或黑色的洞 | 在 Engine 提交 "Draw cooked Standard materials in the GPU depth-and-velocity prepass" 之前，预深度画的是 LOD0，而颜色 pass 画的是所选层级 | 更新 Engine |
| `rhi timing` 对每个 pass 都报告相同的几毫秒 | 有别的进程在使用 GPU | 用对照比较；只有 `valid` 为 true 时才给 pass 计时 |
| alpha 测试的面片渲染成白色，而 `dev look --samples` 报告的 HDR 颜色正常 | 材质在输出里保留贴图 alpha（默认行为，与 Three.js 一致），画布因此半透明，页面透了出来 | 材质上写 `alphaMode: 'opaque'` |
| 远处的树只剩杆子和几片枝叶 | 生成的 LOD 删掉了整张面片，或遮罩在 mip 里丢了覆盖率 | 自己写 LOD 链；把 `alphaCutoff` 传给 `textureFrom` |
| 室内整体发白、发平 | 没有 `Atmosphere` 的 `Skylight {}` 是白色环境 | `Skylight: { intensity: 0, ambientIrradiance }` |
| `triplanar` 材质在盒体上被拉伸，或在生成的网格上是纯色 | 在 Engine 提交 "Honour triplanar and object-space normals in cooked Standard materials" 之前，Pack 里烘焙的 Standard 材质按网格 UV 采样 | 更新 Engine；生成网格时不要写入恒定的 UV |
| 投影聚光灯下每面墙上都有细条纹 | 垂直向下的光掠过竖直面 | 聚光灯上设 `normalBias: 0.25, depthBias: 0.0006`、`mapSize: 2048` |
| 磨损、苔藓或云的遮罩要么全有要么全无 | 阈值离噪声均值太远：值噪声 fBm 集中在 0.47 附近，离散度很小 | 阈值从 0.5 开始，每次移动 0.03 |
| 整个室内被一层雾罩住 | 雾体积和房间一样宽，并沿视线叠在一起 | 每盏灯一个体积，只包住光锥周围几米；60 米视距时约每米 0.001 |
| 在绑定的游戏下重新构建了某个 Engine 包 | 运行中的 owner 仍持有旧构建 | `dev reload`，或 `dev stop` 后 `dev start --headless true` |

## 质量标准

每一张主镜头画面都按这些判断。先修第一个“否”，再添加内容。

1. **轮廓：** 去掉颜色，天际线或外轮廓还有意思吗？
2. **三层纵深：** 近、中、远都有可读的细节吗？
3. **近景：** 一米之外表面是否清晰，没有比它所表现的特征更宽的贴图？
4. **重复：** 能一眼找到平铺单元或重复的道具吗？
5. **光照范围：** 是否有受光、阴影和反弹光区域，并且各自都有细节？纯黑的阴影意味着缺少
   环境光或反弹光。
6. **材质范围：** 粗糙、光滑、潮湿和金属表面看起来不同吗？
7. **大气：** 距离是否改变了颜色和对比度？
8. **密度：** 画面里有没有哪十分之一是空的，而这并非有意为之？
9. **尺度：** 道具与角色的比例正确吗？
10. **运动：** 相机移动时是否稳定，没有闪烁、跳变或卡顿？

## 当引擎成为障碍

真实使用会暴露引擎缺陷。把它们当作任务的一部分，而不是需要绕开的限制。

1. 把失败缩减到最小的事实：第一条失败的命令、那一帧，或者分析结果里的那一行。
2. 如果错误什么都没指出，先让它指出失败的阶段。这个修复很小、是永久的，而且通常会揭示
   原因。
3. 在 Engine 工作树里修复所属子系统，并带一个修复前失败的测试。游戏侧的绕过只会把缺陷
   留给下一个使用者。
4. 在游戏里、在真实浏览器中验证，并对照对照组重新测量。
5. 把摩擦点和测量结果记录到游戏的 `docs/feedback.md`；同一次会话里没有修完的，按
   `forgeax-engine-evolve` 处理。

## 本技能尚未验证

以下能力引擎里已经提供，但还没有在这里走完一次完整迭代。在这份清单缩短之前，以所属技能
里的说明为唯一依据：水面反射与泡沫、云的风和质量预设、体积雾、漫反射 GI、屏幕空间反射、景深、自动曝光、镜头效果、
GPU VFX、硬表面主角资产，以及发布构建。

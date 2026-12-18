**语言**：[English](SKILL.md) · **简体中文**

> 本文供人阅读；工具入口为英文 `SKILL.md`。

# ForgeAX 体积云纹理制作

## 选择路径

无需自制贴图或手写 WGSL 时，直接使用引擎内置的 `EngineContent.clouds` 母材质（对齐 UE `M_SimpleVolumetricCloud`）与预设（`cumulus`、`stratocumulus`、`overcast`、`wispy`），见 [Render Pipeline：体积云](../forgeax-engine-render-pipeline/SKILL.zh-CN.md#volumetric-clouds)。

仅在需要通过四贴图采样云程序精确匹配天空参考图时使用本指南。若未修改纹理组在相同控制下复现缺陷，先用 [RHI Debug](../forgeax-engine-rhi-debug/SKILL.zh-CN.md) 抓取实际失败帧。

烘焙前确认当前 Engine 版本、纹理 Pack、采样式云程序和对照纹理组。此流程需要云
布局、区域遮罩、高度剖面、3D 云体噪声四个兼容的纹理参数。Render 的可复制示例用来
验证云层和实例生效，本身没有声明这四个槽位。独立项目应使用自己的兼容 Pack 和采样
程序；缺少其中任一项时，明确报告缺少的输入。VC 源码使用
[VC 输入与绑定](references/vc-reference.md)。用户提供的图片是视觉目标，兼容的参考纹理
和实际采样内核用于校准烘焙。

## 制作和验证

1. 记录参考朝向、云型、露出天空的比例，以及以米为单位的云底和云顶。核对真实的
   通道顺序、采样坐标、世界平铺尺度，以及剖面、遮罩和云体的相对强度。制作前读
   [纹理配方](references/recipes.md)。
2. 先做天气布局和遮罩，按天气强度拟合平滑的高度剖面，再对照轮廓调节未模糊的云体
   体积。构建时用固定种子在硬件 GPU 上计算全部正式纹素和体素。无硬件适配器时报告
   烘焙受阻。导出通道顺序正确的预览，包括 XY 和 XZ 中间切片。
3. 为四项输出使用稳定 GUID 并执行 Cook。通过采样式基础材质支持的覆盖机制绑定；
   只换纹理时，使用 Cook 后的 `cloud-material-instance`。保持基础程序、运行尺度、
   运行时密度控制和选中的预设不变。源文件和 Cook 的职责见
   [体积云资产](../forgeax-engine-assets/SKILL.zh-CN.md#volumetric-cloud-assets)。
4. 按 [Cook 和渲染检查](references/preview-and-triage.md) 核对 GPU 回读和 Cook 纹素的
   哈希，确认槽位实际生效，再检查完成的硬件渲染帧。对比参考朝向、地平线、近处仰视和
   用户指定的其他朝向；程序有相关控制时，检查两个细节变体和晴空遮罩。VC 纹理条纹
   用 [固定步进对比](references/fixed-step-textures.md)。保持相机、时钟、风、太阳、曝光、
   采样预算和材质控制不变；用户要求调灯光或采样时单独对比。最后每次改纹理或测试后，
   都重新出图检查。
5. 交付四个纹理文件、用途和格式说明、种子和配方、烘焙适配器和回读哈希、预览设置、
   通道图和实际硬件截图。注明测试构建、视角、可见差异，以及相关的实测采样成本。
   如交付预览地址，在新会话打开同一地址，验证能渲染并切换纹理组。用户要求先看
   资产和截图时，在候选方案已经渲染后交给用户评审。

[高山山谷云](references/alpine-valley-case.md)用于校准圆润积云；
[日出薄层云](references/sunrise-thin-sheet-case.md)展示固定采样下的纤细云边。
案例数值只适用于各自的程序和构建。

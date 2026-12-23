# `@forgeax/engine-import`

[English](README.md) · **简体中文**

统一离线/构建期资产导入管线，将 glTF/GLB、FBX、纹理、音频、字体、导航网格、物理碰撞与 LOD 烘焙为 ForgeAX Pack 资产。

## 特性文档与契约

- 包级门面与导入边界：[The import/load split](README.md#the-importload-split)、[Optional mesh distance field cooking](README.md#optional-mesh-distance-field-cooking)
- 相关特性：[glTF & FBX Scene Import](../gltf/features/gltf-import.md)、[Scriptable Packs & GUID Asset Loading](../pack/features/pack-pipeline.md)
- 消费者指南：[Assets Skill](../pack/features/pack-pipeline.md)

## 多材质簇导入

相邻表面共享材质边界时，保留同一网格中的多个子网格。构建器简化时保护这些边界，按簇输出带槽号的索引范围。若拓扑不受支持，应保留普通网格。[多材质测试](src/__tests__/cluster-lod-multimaterial.unit.test.ts)用于比较接缝并检查编码后的材质段。

[簇选级与几何流送](../render/features/cluster-lod.md)

## 开放扫描件与孤立三角形

默认扫描入口要求表面连通。若一个连通主体附有孤立三角形，可将
`buildScanClusterLod` 的第三个参数设为 `'keep-isolated'`，或在离线命令中使用
`--allow-open --keep-isolated`。通过半边与顶点扇检查后，只有三条位置边均无邻面的
三角形才会作为孤立面常驻根层。各层保留原绕序和顶点行，最粗层也承担这些面的内存与绘制成本。
纯孤立面和含第二个多面连通体的输入仍会被拒绝。此选项不检测分离面之间的空间相交。

在输入路径前加 `--raster-bounds` 可由 Pack 按最终索引与顶点生成[静态光栅包围表](../pack/README.md#static-raster-bounds)，
每簇 28 字节。摘要增加 `rasterBoundsBytes`。也可在 `buildScanClusterLod` 第四参数、
`buildClosedScanClusterLod` 第三参数或 `buildClusterLod` 选项中传入 `{ rasterBounds: true }`。
启用时构建摘要改变，省略时保留原字节。该选项不改变选簇，也不启动软件光栅化。

### 扫描件的端点折叠

离线建簇使用 meshoptimizer WASM 划分网格簇。简化器保留原顶点行，把保留端点投影到相邻三角形，
按相连属性行比较该处的法线与 UV。分裂位置和组边界不能移动。折叠前检查目标位置全部属性行的
共邻点，防止几何翻面、非零 UV 面积归零或反向，以及四面体压成重合面。

简化器按三角形尺寸用二次幂换算坐标，累积面积加权的平面与属性残差，并以受影响属性片区的
面积限制局部平方代价。顶点度数惩罚只影响排序。组误差取本地已接受折叠的最大误差和所有子误差
的较大值，按网格单位发布。该外观指标不能保证逐点距离上界。重烘扫描件即可采用新的构建摘要，
原二进制读取与普通网格导入契约保持不变。

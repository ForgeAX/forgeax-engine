# `@forgeax/engine-pack`

[English](README.md) · **简体中文**

声明式 `*.pack.ts` 资产烘焙、稳定 GUID 分配、`PackIndexEntry` 清单生成与材质程序传输契约。

## 特性文档与契约

- 特性说明：[Scriptable Packs & GUID Asset Loading](features/pack-pipeline.md)（`assets.pack`）
- 包级门面与核心契约：[ScriptablePack in 30 seconds](README.md#scriptablepack-in-30-seconds)、[MaterialAsset cook contract](README.md#materialasset-cook-contract)、[Shared material program transport](README.md#shared-material-program-transport)
- 消费者指南：[Assets Skill](features/pack-pipeline.md)

## 簇几何分包

[二进制契约](src/cluster-lod-contract.ts)兼容单材质 v1 和带逐簇材质段的 v2。材质槽由实例绑定，只有当前选级中存在的段才参与绘制。[流送打包器](src/cluster-lod-streaming-pack.ts)将粗模型与目录放入 FXCR，细节页各自封装为可校验的 FXCP。一个替换组可依赖多页，单页到达不能触发局部替换。

[簇选级与几何流送](../render/features/cluster-lod.md)

# 对话协议组件

两个插件沿用 @dsh-ai-providers 的 OpenAI 兼容对话协议。该项目由 Firefox2100 维护，采用 GPL-3.0-only 许可。分发的组件使用相同许可，完整条款见本包的 LICENSE。组件包含 `@dsh-ai-providers/openai-compatible` 和 `@dsh-ai-providers/core` 0.7.0 中的对话服务、流式解析、消息和工具序列化及相关错误处理。

DSH 提供模型、凭据、Cordis 和 Schemastery，插件必须与宿主共享这些模块的实例。旧版提供方软件包的整体依赖范围包含 DSH 0.2 分支，新的 0.10.0 分支只声明支持 0.3 系列。当前插件仅在构建阶段取用已验证的对话部分。生成文件 `lib/openai-transport.js` 仅从宿主导入 `credentialRef`。没有打包其余语音、画图、WebSocket 或 DSH 运行时，也不需要用户在 profile 里单独安装提供方。

## 复现和核对

检出本插件对应标签，在仓库根目录执行以下命令。项目的 `scripts/transport` 是独立的构建目录，其依赖和完整性由单独的锁文件固定。

```sh
npm ci --prefix scripts/transport --ignore-scripts --legacy-peer-deps --no-audit --no-fund
npm run check:transport
```

构建脚本使用 esbuild 将 TypeScript 对话入口与核心模块中用到的实现编译为未压缩的 ES 模块。`check:transport` 逐字节核对已提交的组件并检查导出、导入和输入文件。重新生成时执行 `node scripts/transport/build.mjs --write`，审阅变动后重新运行协议和宿主测试。

上游仓库为 [Firefox2100/dsh-ai-providers](https://github.com/Firefox2100/dsh-ai-providers)。完整构建输入锁定在 `scripts/transport/package-lock.json`。对话入口源码在上游 openai-compatible 0.7.0 归档的 `src/` 下，核心 TypeScript 源码也保留在 core 0.7.0 的 `lib/index.js.map` 的 `sourcesContent` 字段。对应版本的 GitHub Release 提供协议源码和构建说明。

### English

This plugin redistributes a readable, tree-shaken build of Firefox2100's GPL-3.0-only chat transport. The inputs are @dsh-ai-providers/openai-compatible and @dsh-ai-providers/core 0.7.0. See LICENSE for the full terms and the matching GitHub release for the corresponding sources. Use the tagged repository and the commands above to reproduce and verify the build. DSH provides the runtime interfaces in its own module graph. No user-installed copy of DSH or the upstream transport is needed in the profile.

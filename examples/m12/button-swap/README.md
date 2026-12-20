# 单按钮局部替换示例（`example-author-a.button-swap`）

样例作者 A（虚构占位身份，仅用于 R47 示例，不冒充实人或已发布作者）。

本工程演示“只换默认播放页里的一个按钮，其余区域保持默认”。布局文档以
`builtin/player@1` 为基底，只包含一条 `replace` 调整：把 `player.mode`
区域替换为公开宿主控件 `host/controls/expand`。没有复制内置播放页，也没有
新增专用宿主接口；未修改的区域继续跟随宿主内置布局升级。

## 文件

- `src/layouts/player.ts`：作者侧 TypeScript 布局源，经 SDK 的
  `defineLayout` 声明派生布局。
- `src/presets/player.ts`：引用本工程布局的预设，安装后可在搭配编辑器里选择。
- `layouts/player.json`、`presets/player.json`：Vite 触发器和 CLI 读取的生成 JSON。
- `manifest.json`：清单 `minAppVersion: "0.6.3"`、`hostApiVersion: 2`，声明虚构
  样例作者 ID 与一个 `player` 布局、一个 `player` 预设。

## 未发布的本地 SDK

`@bilimusic/plugin-sdk` 与 `@bilimusic/plugin-tools` 目前尚未发布到 npm，本工程的
`package.json` 通过本地包路径引用仓库内工作区：

```json
"@bilimusic/plugin-sdk": "file:../../../packages/plugin-sdk",
"@bilimusic/plugin-tools": "file:../../../packages/plugin-tools"
```

这不是根依赖或工作区成员声明，不修改根 `package.json`、`pnpm-workspace.yaml`
或锁文件。示例目录本身不在 pnpm 工作区中，可独立安装、构建。使用前先在宿主
仓库根构建本地包（`pnpm run build:plugin-sdk`、`pnpm run build:plugin-tools`），
或在示例目录改用本地 tarball：

```sh
npm install --ignore-scripts \
  file:<本地 tarball 目录>/bilimusic-plugin-sdk-<version>.tgz \
  file:<本地 tarball 目录>/bilimusic-plugin-tools-<version>.tgz
```

## 构建、校验与预览

在示例目录执行：

```sh
npm install --ignore-scripts
npm run generate
npm run validate
npm run preview
npm run build
```

- `generate`（`vite build`）运行 `@bilimusic/plugin-tools/vite` 的
  `visualAuthoring()`，重新生成并校验 `layouts/player.json` 与
  `presets/player.json`。
- `validate` 调用 `@bilimusic/plugin-tools` 的真实 CLI 校验清单、派生布局展开与
  包归档。
- `preview` 只绑定 `127.0.0.1` 并启动本地预览；按 Ctrl+C 结束。
- `build` 生成 `.bilimusic/build/example-author-a.button-swap-1.0.0.bmplugin`。
  可在干净或已有用户搭配的宿主中通过本地安装流程导入并选择预设
  “换按钮 · 派生播放页”验证；本示例不发布到市场或 npm。

版本要求：派生内置布局引用属于 R40/R47 新能力，宿主最低版本为 `0.6.3`；旧
完整布局插件与未使用内置引用的作者无需迁移。

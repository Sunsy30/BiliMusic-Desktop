# 完整自定义布局示例（`example-author-c.custom-layout`）

样例作者 C（虚构占位身份，仅用于 R47 示例，不冒充实人或已发布作者）。

本工程演示“完全自定义播放页结构，同时复用宿主进度条”。布局文档是完整外部
布局（不声明 `base`/`adjustments`，也没有复制内置播放页文档），自行组织头部、
封面/歌词舞台、底部播控和音量区域。其中 `player.progress` 区域使用公开区域
语义 `accept: "progress"`，由宿主提供真实宿主进度条控件（拖动预览、取消、
会话校验和提交都留在宿主），插件不绘制第二份进度条，也不取得播放器对象或
私有状态。

## 文件

- `src/layouts/player.ts`：完整自定义布局源，包含返回、曲目信息、喜欢、
  可选封面、歌词、宿主进度条、播放模式、播控、歌词切换、队列和音量区域。
- `src/presets/player.ts`：引用本工程布局的预设，应用后按完整外部布局装配；
  外部布局使用通用宿主控件，宿主仍保留原有安全控条与恢复能力。
- `layouts/player.json`、`presets/player.json`：Vite 触发器生成并校验的包内 JSON。
- `manifest.json`：清单 `minAppVersion: "0.6.3"`、`hostApiVersion: 2`，权限为空，
  仅声明一个 `player` 布局与预设。

## 未发布的本地 SDK

`@bilimusic/plugin-sdk` 与 `@bilimusic/plugin-tools` 尚未发布到 npm，本工程的
`package.json` 使用仓库本地包路径：

```json
"@bilimusic/plugin-sdk": "file:../../../packages/plugin-sdk",
"@bilimusic/plugin-tools": "file:../../../packages/plugin-tools"
```

不修改根 `package.json`、`pnpm-workspace.yaml` 或锁文件。先在仓库根构建本地包
（`pnpm run build:plugin-sdk`、`pnpm run build:plugin-tools`），或在示例目录
改用本地 tarball：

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

`build` 生成 `.bilimusic/build/example-author-c.custom-layout-1.0.0.bmplugin`。
本地安装后选择预设“居中舞台 · 自定义布局”，可看到新布局及复用宿主进度条；
预览服务器只绑定 `127.0.0.1`，按 Ctrl+C 结束。本示例不发布到 npm 或市场。

版本要求：R47 新示例统一声明宿主最低版本 `0.6.3`；旧完整布局与未使用内置
引用的作者保持兼容，无需迁移。

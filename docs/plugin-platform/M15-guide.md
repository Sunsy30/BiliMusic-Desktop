# M15 作者指南（R56–R59）

本指南汇总 M15 阶段为视觉与播放页布局插件提供的作者工具链、目录查询、编译时片段、局部替换派生以及隔离开发宿主验证流程。

## 常用 CLI 命令

```bash
# 查看帮助
bilimusic-plugin --help

# 查询组件目录（支持关键词、surface 过滤与 JSON 输出）
bilimusic-plugin components
bilimusic-plugin components playPause --surface player
bilimusic-plugin components --surface player --json

# 初始化播放页派生布局独立包（默认使用 builtin/player@1 支持的平台，不含 car；minAppVersion >= 0.6.4）
bilimusic-plugin init my-player-layout --id author.my-player-layout --template player-layout

# 初始化手机紧凑播放页派生布局独立包（默认使用 builtin/compact-player@1 支持的 ios,android,harmony；minAppVersion >= 0.6.4）
bilimusic-plugin init my-compact-player-layout --id author.my-compact-player-layout --template compact-player-layout

# 校验、构建与本地预览
bilimusic-plugin validate my-player-layout
bilimusic-plugin build my-player-layout
bilimusic-plugin preview my-player-layout

# 启动隔离开发宿主所需的回环服务与环境变量
bilimusic-plugin dev my-player-layout
```

## R56：组件目录

组件目录由 [scripts/plugins/generate-component-catalog.mjs](../../scripts/plugins/generate-component-catalog.mjs) 自动生成，产物为 [packages/plugin-tools/src/component-catalog.mts](../../packages/plugin-tools/src/component-catalog.mts)。

- 运行 `bilimusic-plugin components [text] [--surface surface] [--json]` 直接查询该目录。
- 默认人类可读输出区分：
  - `[控件 / 可引用]`：提供 `host/controls/<id>` 引用、输入/主题状态、主题部件、布局部件及降级说明。
  - `[仅区域 / 宿主受控]`：无 `host/controls` 引用，属于 `host-trusted` 区域槽位，不接受插件参数或替代内容。
- 查询未命中时会报错并带上定位信息（`text` / `surface`）及相近引用或可用 `surface` 建议。
- 校验、构建与预览遇到无效 `host/...` 引用（如将 `bindings["player.primary"]` 误写为 `host/controls/playPaus`）时，仍保留原始错误码（`invalid_argument`）与 `field` 并拒绝输入（不会自动改写文件），同时在错误消息中附上出错文件、字段路径、安全的原始引用以及相近候选。排查步骤：
  1. 根据报错中的 `file=` 与 `field=` 定位出错文件与字段（例如 `presets/player.json` 的 `presets.bindings.player.primary` 或布局节点的 `layouts.root.children[0].ref`）。
  2. 参考 `Did you mean:` 列出的候选，或运行 `bilimusic-plugin components <关键词> --surface <surface>` 确认控件是否可引用（`[控件 / 可引用]`）以及准确引用名；`[仅区域 / 宿主受控]` 槽位不能作为 `host/controls/...` 引用。
  3. 手动修正后重新运行 `bilimusic-plugin validate`、`build` 或预览确认。
- 校验目录是否过期：

```bash
node scripts/plugins/generate-component-catalog.mjs --check
```

## R57：编译时片段

`visual-vite` 模板与 `@bilimusic/plugin-tools/vite`（`visualAuthoring` / `compileVisualSources`）支持在构建期将 `src/` 下带类型的视觉源码编译为符合契约的 JSON 产物，并直接执行宿主契约校验（包含选项绑定校验）。

- `npm run generate` / `vite build`：生成 `effects/*.json`、`layouts/*.json`、`presets/*.json` 等产物。
- `bilimusic-plugin validate .` / `bilimusic-plugin build .`：复用同一套 SDK 契约验证，避免运行期才暴露参数或绑定错误。

## R58：局部替换（派生布局）

`--template player-layout` 生成的 `layouts/player.json` 采用只派生形态：

```json
{
  "schema": 1,
  "surface": "player",
  "base": "builtin/player@1",
  "adjustments": [],
  "platforms": ["macos", "windows", "linux", "ios", "android", "harmony"],
  "capabilities": ["visual.layout"]
}
```

在 `adjustments` 中按 SDK 契约执行局部替换与编排（支持的 `op`：`replace`、`hide`、`remove`、`move`）：

- `replace`：需要 `op`、`region`、`node`
- `hide` / `remove`：需要 `op`、`region`
- `move`：需要 `op`、`region`，可选 `before` 或 `after`

`presets/player.json` 默认通过 `options` 绑定 `layout:player` 根 `player.page` 的 `playPause` `background` 颜色，`layout` 与 `contributionRef` 均由初始化时传入的插件 `id` 动态生成。

### 紧凑播放页派生（`compact-player-layout`）

真实手机默认渲染的是紧凑播放页（`surface: "compact-player"`），**不会**采用完整页（`surface: "player"`）的派生 layout。使用 `--template compact-player-layout` 可生成面向手机紧凑页的独立包：

- 保持插件 `id`、`layouts/player.json` / `presets/player.json` 文件名与 manifest 贡献 ID（`player`）不变。
- `layouts/player.json` 使用 `"surface": "compact-player"`、`"base": "builtin/compact-player@1"`，平台默认为 `["ios", "android", "harmony"]`。
- `presets/player.json` 的选项绑定 `"target": "layout:compact-player"`，`"instancePath": "player.page"` 保持不变。

如果希望在**同一个插件包**内同时适配完整页与手机紧凑页，可在包中创建两套独立的派生布局与预设文件（例如 `layouts/player.json` + `presets/player.json` 与 `layouts/compact-player.json` + `presets/compact-player.json`），在 `manifest.json` 的 `contributes.layouts` 与 `contributes.presets` 中分别以不同 ID 声明：

- 完整页那套使用 `surface: "player"`、`base: "builtin/player@1"`、`target: "layout:player"`，平台取 `builtin/player@1` 的支持集合。
- 紧凑页那套使用 `surface: "compact-player"`、`base: "builtin/compact-player@1"`、`target: "layout:compact-player"`，平台限定为 `["ios", "android", "harmony"]`。

两套预设各自引用对应的 layout（如 `<id>/layouts/player` 与 `<id>/layouts/compact-player`），设备运行时会按当前播放页实际 `surface` 与平台选用对应的派生预设。

## 升级与降级

- **最低宿主版本**：
  - 布局派生（`base: "builtin/player@1"` / `"builtin/compact-player@1"`）要求 `minAppVersion >= 0.6.3`。
  - 预设 `options` 要求 `minAppVersion >= 0.6.4`（因此 `player-layout` 与 `compact-player-layout` 模板默认 `0.6.4` 并拒绝低于该版本）。
- **平台边界**：
  - `player-layout` 模板按 `contract.getVisualBuiltinLayout('player', 1).platforms` 校验（当前不含 `car`）。
  - `compact-player-layout` 模板按 `contract.getVisualBuiltinLayout('compact-player', 1).platforms` 校验（`ios`、`android`、`harmony`）。
- **降级兜底**：无曲目、未授权或空间不足时，宿主安全栏与受控区域负责兜底，插件不应假设可替代受控区域内部 DOM。
- **升级已有包**：若将旧布局包迁移到派生模式，保留 `manifest.format: "bmplugin/1"`、`hostApiVersion: 2`，补齐 `minAppVersion: "0.6.4"` 与 `platforms` 交集，再逐步用 `adjustments` 替代整页复制。

## 在隔离开发宿主载入

使用 `bilimusic-plugin dev` 启动本地回环目录并获取隔离开发应用标识（`app.resonance.plugin-dev-<session>`）与启动命令，禁止在开发验证阶段直接发布：

```bash
bilimusic-plugin dev my-player-layout
```

按终端输出的环境变量命令在 BiliMusic 宿主仓库根目录的新终端启动桌面开发宿主（例如 `BILIMUSIC_PLUGIN_DEV_SESSION=... pnpm run tauri dev`）。隔离实例不会覆盖正式安装或用户配置。

> **注意**：`bilimusic-plugin publish` 仅用于正式提审与发布流程；本指南与作者本地调试流程禁止执行发布操作。

# R34 冻结演练与作者样本

[返回插件平台文档](README.md) · [作者工具](AUTHORING.md) · [SDK 接口契约](SDK.md)

本页记录 R34 的冻结演练、外部作者工程、八个效果样本包、六套 R33 预设复用、生产接线与输入回放。演练不修改协议、SDK 契约或校验器，宿主源码不新增效果名、插件 ID、主题名特判；独立作者换包与锁屏真机留给人工复核。

## 作者工程与样本包

仓库内外部作者工程位于 [`plugins/visual-r34/authors`](../../plugins/visual-r34/authors)，产物位于 [`plugins/visual-r34/packages`](../../plugins/visual-r34/packages)：

| 作者工程 | 效果 | 对应区域与驱动 |
| --- | --- | --- |
| `aurora.light` | `arc-word` 弧形逐字 | `region:lyrics.path`，`lyrics.word` + 路径轨道 |
| `aurora.light` | `bilingual-stagger` 双语错峰 | `region:lyrics.bilingual`，`lyrics.word` + 翻译轨道错峰 |
| `aurora.light` | `vinyl-stage` 黑胶舞台 | `region:lyrics.vinyl`，`player.progress` + Canvas 2D 图层 |
| `tide.flight` | `bands-backdrop` 频段背景 | `region:lyrics.background`，`audio.bands` + 频段条/粒子 |
| `tide.flight` | `cover-arc` 封面弧线飞行 | `region:artwork.back`，`navigation.progress` + 通用 `path.arc` |
| `tide.flight` | `download-gleam` 下载掠光 | `region:task.download`，`task.progress` + 通用 `path.sweep` |
| `ridge.nav` | `page-depth` 页面景深 | `region:navigation.stack.back`，`navigation.progress` |
| `ridge.nav` | `back-scrub` 返回回拖 | `region:navigation.stack.back`，`navigation.progress` |

六个设计预设 `silver.classic`、`eclipse.glow`、`amber.glass`、`vinyl.retro`、`stardust.flow`、`clear.dream` 以及依赖包 `luna.type`、`river.motion` 和 `studio.split` 均直接以 `plugins/visual` 的 R33 目录作为工程输入构建；演练脚本逐字节比较归档中的预设/布局/小组件/效果 JSON 与 R33 源文件，不使用第二份预设或布局数据。

构建使用真实 CLI：

```sh
node packages/plugin-tools/dist/cli.mjs validate plugins/visual-r34/authors/aurora.light
node packages/plugin-tools/dist/cli.mjs build plugins/visual-r34/authors/aurora.light \
  --output plugins/visual-r34/packages/aurora.light-1.0.0.bmplugin
```

## 生产接线（通用角色绑定与路径驱动）

- **封面弧线飞行**：`src/features/motion/sharedElements.ts` 为共享元素飞行提供按角色和路径驱动的通用绑定（`artwork`、`source.artwork`、`destination.artwork` 与 `path.<id>`），把效果轨道写入代理层并把路径偏移换算为视口位移；`src/features/motion/navigationRuntime.ts` 在共享飞行建立后按当前导航意图解析 `region:artwork.<intent>` 效果并同步进度。代理层保持原 FLIP 矩形/圆角与 1 CSS px 精度，新增效果层单独承载变换与透明度，释放时恢复原元素并归还写锁。
- **下载掠光**：新增 `src/features/visual/taskProgress.ts` 与 `VisualTaskProgress.tsx`，使用宿主真实 presenter/executor 在 `region:task.download` 上执行效果，按通用轨道生成 `progress`、`indicator`、`background`、`self.*` 与 `path.*` 调试/业务目标，复用 `sampleCompiledTrack` 与 `sampleCompiledPath`；`DownloadsView` 仅在存在下载效果时叠加装饰层，保留原生 `<progress>` 的无障碍语义，缺少 `totalBytes` 时切换为宿主时钟循环的不定进度回放。没有按效果 ID、插件 ID 或主题名判断。
- **歌词舞台**：弧形逐字、双语错峰、黑胶舞台、频段背景沿用 R30/R31 的歌词舞台、路径排字、绘制适配器和音频时间回退；无音频分析或 GPU 时仍由基础歌词和时间驱动显示。
- **导航与返回回拖**：页面景深、返回回拖沿用 R28/R29 的导航进度、单执行者和手势仲裁；滑动返回到一半取消提交 0 次、确认提交 1 次，旧句柄和租约释放。

## 输入回放

[`plugins/visual-r34/replay/turntable-input.json`](../../plugins/visual-r34/replay/turntable-input.json) 是确定性输入回放样本，覆盖：

- 359° → 1° → 359° 的角度回绕与反向增量（+2° / -2°）；
- 中心死区不跳值，音量上下限钳制不回绕；
- 轻点只触发 1 次 `display.next`，拖动松手或取消不补发点击；
- 系统返回抢占和撤权/卸载后旧输入提交 0 次；
- 转盘与横向滑杆绑定等价音量动作，键盘步进与读屏可操作。

`scripts/plugins/freeze34.mjs` 把该样本直接喂给生产 `visualVolumeModel`（绑定真实 `studio.split/widgets/dial` 契约），逐项断言预览值、增量、死区、动作派发与取消结果。

## 冻结摘要与可复跑脚本

脚本先通过真实 CLI 构建工具链。以下命令默认把重建的 `.bmplugin`、JSON 报告和截图写入 `--out-dir` 指定目录；未指定时在系统临时目录新建目录，不改写工作树中的样本或预览文件：

```sh
pnpm run build:plugin-tools
node scripts/plugins/freeze34.mjs --out-dir /tmp/bilimusic-freeze34
node scripts/plugins/freeze34.mjs --out-dir /tmp/bilimusic-freeze34 --skip-chrome
node scripts/plugins/freeze34.mjs --market ../BiliMusic-Plugins --out-dir /tmp/bilimusic-freeze34
```

Chrome 渲染脚本也可单独运行，默认读取 `plugins/visual-r34/packages` 中的样本包，并把报告与截图写到 `--out-dir`：

```sh
node scripts/plugins/freeze34-chrome.mjs --out-dir /tmp/bilimusic-freeze34
node scripts/plugins/freeze34-chrome.mjs --packages /tmp/bilimusic-freeze34/packages --out-dir /tmp/bilimusic-freeze34
```

脚本在执行换包演练前记录并复核：

- 宿主源码摘要（`src`、`src-tauri/src`、`scripts/plugins`、锁文件和协议样本）；
- SDK 摘要与版本（`@bilimusic/plugin-sdk@1.14.0`）；
- CLI 摘要与版本（`@bilimusic/plugin-tools@1.12.0`）；
- 市场实际规则与投稿约定摘要（`--market` 指定只读的 `BiliMusic-Plugins` 检出；记录提交、规则文件与文档摘要、包与运行时限额、L0/L1/L2 及视觉贡献 L1 人工复核约定、允许投稿路径和版本记录规则）；
- `docs/plugin-platform/m5-compat-lock.json` 与 `m5-compat-matrix.mjs --check` 结果。

随后脚本用真实 CLI 校验、预算检查、两次确定性构建全部 12 个包，逐字节比对重建包与 `plugins/visual-r34/packages` 中已提交样本的摘要（可用 `--samples-dir` 指向另一份样本目录做只读比对）；指定 `--market` 时还会逐包调用市场 `scripts/plugins/lib/archive.mjs` 的 `readPluginArchive`，与主仓 `packages/plugin-tools/dist/archive.js` 读取的清单及全部文件内容逐项核对。样本缺失或与真实重建不一致时脚本失败并提示显式更新命令；只有显式运行下面命令才会把确定性重建结果写回样本目录（可加 `--skip-chrome` 只更新样本）：

```sh
node scripts/plugins/freeze34.mjs --update-samples --out-dir /tmp/bilimusic-freeze34
```

构建完成后，脚本读取 `.bmplugin` 归档并交给生产宿主解析/采样，执行三作者混搭、换歌词保持布局与按钮、停用一个小部件、缺依赖导入、返回回拖取消/确认、输入回放以及生产 `usePlayerStore`/`entryPlayer` 的开场场景。升级失败回退分为相互独立的两段证据：

- **CLI 拒绝**：把 `aurora.light` 副本升到 1.0.2 并写入非法视觉文档 schema，真实 CLI `validate` 非零退出；记录错误文本，不把 CLI 拒绝当作宿主回退。
- **宿主回退**：脚本用真实 CLI 构建通过校验的 `clear.dream` 1.0.1，并在隔离目录启动生产 Rust `PluginRegistry`，通过签名目录和本机 HTTP 源实际安装并启用 `luna.type`、`river.motion`、`studio.split`、`clear.dream` 1.0.0、`aurora.light`。随后让 1.0.1 在宿主升级写入包文件时失败（`PluginError::Storage`），核对失败版本已进入宿主的下载校验阶段、活动状态未变；重新创建宿主实例并刷新资料库后，核对 `clear.dream` 仍为 1.0.0 摘要、启用状态、`player.control` 授权以及基于宿主活动扩展解析的预设/布局/歌词/小组件搭配，其他四个包保持原摘要、启用状态和授权；移除写入阻塞后再次执行同一升级，核对摘要切到 1.0.1、`previousVersion` 为 1.0.0 且授权保留，证明测试确实走过版本切换。
- **独立作者换包**：仍为人工复核项，报告单独标记 `pending-manual`，不与自动 CLI 拒绝或宿主回退证据混记。

全部完成后再次计算冻结摘要，若原始摘要发生变化则失败。

报告输出在 `--out-dir`（未指定时为系统临时目录）下：`freeze34.json`，其中 `evidence.cliUpgradeRejection`、`evidence.hostUpgradeRollback` 与 `evidence.independentAuthorPackageSwap` 分开记录，`failures.upgradeFailureRollback` 保留同一组明细；Chrome 脚本输出同目录的 `freeze34-chrome.json` 与 `freeze34-*.png`（八个效果、六套预设、三作者混搭、浅色大字体、减少动态效果、平板与车机/桌面宽度、插件主题）。宿主回退检查通过 `cargo test --lib r34_freeze_host_upgrade_drill` 执行生产宿主用例，冻结前后宿主源码摘要仍由脚本复核。Chrome 预览夹具在临时目录生成并在结束后清理，不写入工作树。路径参数均可用环境变量 `BILIMUSIC_REPO`、`BILIMUSIC_MARKET_REPO` 提供。

## 回退与待验

- 回退先关闭视觉选择（清除预设/区域覆盖或恢复内置搭配）即可回到内置播放页、歌词和控台；再逆序停用/卸载外部包。市场目录单独回退，保留原始 `.bmplugin` 包不删除；R33 布局与 MiniPlayer/独立窗未在本轮改动。
- 仍待人工复核：另一位独立作者在不改宿主/SDK/CLI 的情况下只替换外部包完成换包签收；真实 macOS/Windows/Linux 锁屏切歌、系统媒体控制、移动端/车机安全区与旧 WebView 真机行为。自动化报告把这些明确标为 `pending`，不以 Chrome 或模拟结论替代。

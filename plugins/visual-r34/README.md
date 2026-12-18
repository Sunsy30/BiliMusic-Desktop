# R34 外部作者冻结演练样本

本目录是 R34 冻结演练使用的外部作者工程、输入回放样本与真实 `.bmplugin` 产物。作者工程不引用宿主源码或私有模块，只包含清单与宿主已支持的视觉 JSON 文档。

- `authors/aurora.light`：弧形逐字、双语错峰、黑胶舞台
- `authors/tide.flight`：频段背景、封面弧线飞行、下载掠光
- `authors/ridge.nav`：页面景深、返回回拖
- `replay/turntable-input.json`：359° → 1° → 359°、中心死区、上下限、轻点、拖动取消、返回接管和键盘/滑杆等价输入回放
- `packages/`：由 `packages/plugin-tools/dist/cli.mjs build` 生成的可安装包。六个设计包和 `luna.type`、`river.motion`、`studio.split` 直接读取 `plugins/visual` 的 R33 数据构建，不复制另一份预设或布局。

可复跑脚本为 `scripts/plugins/freeze34.mjs` 与 `scripts/plugins/freeze34-chrome.mjs`。先运行 `pnpm run build:plugin-tools`，再以 `--out-dir <目录>` 运行（未指定时使用系统临时目录）。脚本记录宿主、SDK、CLI、市场规则和兼容锁摘要，用真实 CLI 校验并两次构建全部包到输出目录，与 `packages/` 中既有样本比对摘要；`--market <市场仓库路径>` 只读冻结市场规则及投稿约定并逐包调用市场 `readPluginArchive` 核对归档。随后把重建归档交给生产解析、选择和渲染链路执行，写出 `freeze34.json`、`freeze34-chrome.json` 与截图。默认不覆盖本目录样本；需要显式重建样本时运行 `node scripts/plugins/freeze34.mjs --update-samples --out-dir <目录>`。宿主源码不包含这些效果名、插件 ID 或主题名的分支。

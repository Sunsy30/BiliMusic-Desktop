# tide.flight

独立视觉作者工程，提供三个声明式效果：

- `bands-backdrop`：频段背景，使用既有音频频段驱动与 Canvas 2D 绘制层；
- `cover-arc`：封面弧线飞行，使用共享封面角色与路径轨道；
- `download-gleam`：下载掠光，使用既有任务进度驱动和路径目标。

目录仅含 `manifest.json` 与 `effects/*.json`，不含入口脚本或宿主路径依赖。构建命令见根目录 `plugins/visual-r34/README.md`。

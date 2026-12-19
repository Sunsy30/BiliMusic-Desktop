# aurora.light

独立视觉作者工程，提供三个声明式效果：

- `arc-word`：弧形逐字，使用既有路径与文字轨道；
- `bilingual-stagger`：双语错峰，使用既有文字轨道错峰；
- `vinyl-stage`：黑胶舞台，使用既有 Canvas 2D 绘制层和进度轨道。

目录仅含 `manifest.json` 与 `effects/*.json`，不含入口脚本或宿主路径依赖。使用宿主 CLI 校验、预算检查并构建：

```sh
node packages/plugin-tools/dist/cli.mjs validate plugins/visual-r34/authors/aurora.light
node packages/plugin-tools/dist/cli.mjs build plugins/visual-r34/authors/aurora.light --output plugins/visual-r34/packages/aurora.light-1.0.0.bmplugin
```

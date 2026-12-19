# 视觉掠光示例

纯 JSON 视觉插件示例：清单不声明代码入口，只提供 R26 视觉效果文档。

在仓库根目录构建工具后：

```sh
node packages/plugin-tools/dist/cli.mjs validate packages/plugin-tools/examples/visual-reveal
node packages/plugin-tools/dist/cli.mjs budget packages/plugin-tools/examples/visual-reveal
node packages/plugin-tools/dist/cli.mjs preview packages/plugin-tools/examples/visual-reveal
node packages/plugin-tools/dist/cli.mjs build packages/plugin-tools/examples/visual-reveal
```

曲线与图集转换、Vite 模板和三种仓库外构建见[视觉作者工具](../../../docs/plugin-platform/AUTHORING.md)。

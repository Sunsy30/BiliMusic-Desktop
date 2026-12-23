# M15 布局片段（Layout Fragments）

本文档说明 `@bilimusic/plugin-tools` 内置的作者侧布局片段展开能力（R57）。该能力完全在打包、Vite 编译与预览工具链中执行，不修改宿主、SDK 或市场协议。

## 语法

在 `layouts/*.json`（或 Vite 编译的 `src/layouts/*.ts`）顶层声明 `fragments`：

```json
{
  "schema": 1,
  "surface": "player",
  "platforms": ["macos"],
  "capabilities": ["visual.layout"],
  "fragments": {
    "tile": {
      "params": { "gap": 12, "pad": 16 },
      "root": {
        "type": "column",
        "id": "frame",
        "gap": { "$param": "gap" },
        "padding": { "$param": "pad" },
        "children": [
          { "type": "slot", "name": "body" },
          { "type": "space", "id": "inner", "grow": 1 }
        ]
      }
    }
  },
  "root": {
    "type": "row",
    "children": [
      {
        "type": "fragment",
        "use": "tile",
        "id": "left",
        "params": { "gap": 8 },
        "slots": {
          "body": { "type": "region", "id": "player.title", "accept": "title" }
        },
        "overrides": {
          "inner": { "grow": 2 }
        }
      }
    ]
  }
}
```

仅支持内联 JSON，不读取外部文件。

## 展开规则

1. **旧文档零改动**：没有顶层 `fragments` 字段的布局文档原样返回对象引用和原始字节。
2. **去除作者字段**：展开完成后移除顶层 `fragments` 及片段/插槽语法节点，再交给原有的 `contract.validateVisualDocument` 与归档全量校验。
3. **显式实例 ID 与稳定前缀**：每个 `type: "fragment"` 必须提供显式安全 `id`，内部非 `region` 节点 ID 按 `<instanceId>__<localId>` 生成前缀（嵌套实例为 `<outer>__<inner>__<localId>`），不依赖数组序号，节点重排后身份稳定。
4. **官方 `region` 语义保护**：`type: "region"` 不允许直接写在片段内部，必须通过 `slots` 从调用方传入或在根布局中独立声明，避免被静默重命名导致失效。
5. **参数与插槽作用域**：
   - `{$param: "name"}` 仅支持标量（有限数值、字符串、布尔值）替换，禁止用于 `type`、`id`、`ref`、`requiredAction` 等结构字段。
   - 支持嵌套片段通过 `params` 转发外层 `{$param: "..."}`。
   - `{type: "slot", name, fallback?}` 传入的节点在调用方作用域内展开；未传入时使用 `fallback`（在片段自身作用域展开），无 `fallback` 则报错。
6. **安全覆盖白名单**：`overrides` 按局部 `localId` 匹配片段自身节点，仅允许安全布局字段（`grow`、`width`、`height`、`minWidth`、`maxWidth`、`minHeight`、`maxHeight`、`safeArea`、`clip`、`gap`、`padding`、`align`、`justify`、`wrap`、`columns`、`minColumnWidth`、`anchor`、`optional`、`hidden`），禁止修改 `type`、`id`、`ref`、`requiredAction` 或任何动作字段。
7. **校验与限额**：
   - 遍历过程中实时检查循环引用、`contract.VISUAL.limits.depth`（12）、`contract.VISUAL.limits.layoutNodes`（256）以及展开后 `contract.VISUAL.limits.documentBytes`（65536）。
   - 派生布局的 `adjustments[].node` 与 `root`、`breakpoints[].root` 复用同一套展开、交互引用检查和整份文档预算，错误路径保留为 `adjustments[i].node...`。
   - 拒绝未知参数、未知插槽、未知覆盖目标/字段、危险键（`__proto__`、`constructor`、`prototype`）及超深/超长任意值结构，错误消息与 `field` 均保留定位路径。

## 工具链集成

- `src/visual-documents.mts`：共享 manifest 贡献枚举、路径安全读取与 `validateResolvedVisualDocument` 校验入口。
- `src/project.mts`：`buildProject` 仅对 manifest 声明的 `layouts` JSON 入口调用 `expandLayoutJsonBytes`，并按 manifest 贡献 ID 解析引用。
- `src/vite.mts`：`compileVisualSources` 按最终相对输出路径匹配 manifest 的 `entry` 与贡献 ID，在校验前合并编译产物与磁盘上的静态 JSON（包括静态布局 + 动态组件反向组合），所有检查通过后才写入文件；无 `manifest.json` 时保留旧行为。
- `src/preview.mts`：复用共享贡献清单、安全读取与校验逻辑，仅对展开后的 `layouts` 执行片段交互检查。

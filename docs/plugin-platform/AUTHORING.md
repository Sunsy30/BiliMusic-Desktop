# 视觉作者工具

[返回插件平台文档](README.md) · [开发者指南](DEVELOPER.md) · [SDK 接口契约](SDK.md)

本页说明视觉贡献（效果、小组件、布局、预设）的作者工具链：SDK 子路径、Vite 模板、曲线与图集转换、预算提示和本地预览。工具只生成并校验宿主视觉契约已经支持的 JSON 文档，不要求宿主加载第三方图形引擎或代码。R40 在 R26 完整布局之外增加了公开基底派生布局、版本化内置布局目录和整窗迷你窗/常驻播放栏表面。

## SDK 子路径

纯主题、图标和视觉 JSON 作者可以只引入需要的能力，不必加载图形引擎。

| 子路径                                                                    | 适用场景                            | 主要内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@bilimusic/plugin-sdk/visual`                                            | 纯视觉数据、TS 模板                 | `defineEffect`、`defineWidget`、`defineLayout`、`definePreset`、`defineTrack`、`defineParam`、`defineNode`、`definePath`、`defineMask`、`defineGesture`、`defineStates` 与对应文档类型；`VisualLayoutDerivedDocument` 等派生类型；同时重导出宿主 `VISUAL` 元数据及 `VISUAL_BUILTIN_LAYOUTS`、`getVisualBuiltinLayout`、`listVisualBuiltinLayouts`、`parseVisualBuiltinLayoutReference`、`visualBuiltinLayoutReference`、`resolveVisualBuiltinLayout`、`expandVisualLayoutDocument`、`isVisualDerivedLayoutDocument` |
| `@bilimusic/plugin-sdk/authoring`                                         | 构建工具、CLI、预览器               | `convertCurve`、`cubicBezier`、`evaluateCurveKeys`、`analyzeVisualBudget`、`previewScenario` 和相关类型                                                                                                                                                                                                                                                                                                                                                                                                             |
| 原有 `./`、`./view`、`./contract`、`./theme`、`./permissions`、`./limits` | 业务逻辑、自定义页面、目录/主题数据 | 保持原接口与行为不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

`define*` 是带类型的恒等辅助函数：TS 源码负责作者侧提示，序列化后的 JSON 仍由宿主契约完整校验。`VISUAL` 是 SDK 与宿主共用的冻结元数据，工具不定义第二份角色、属性、驱动或上限表。

## 基于内置布局的局部派生（R40）

作者可以只替换内置布局中的公开区域，而不必复制完整播放页。内置布局按界面与版本登记，使用规范引用 `builtin/<surface>@<version>`：

- `builtin/player@1`：完整播放页；
- `builtin/compact-player@1`：手机/平板/鸿蒙紧凑页（移动平台）；
- `builtin/lyrics@1`、`builtin/immersive@1`：歌词与沉浸页；
- `builtin/mini-player@1`：旧迷你窗音量附件目标（仅桌面平台，不占用整窗）；
- `builtin/mini-player-window@1`：独立整窗迷你播放器（仅桌面平台）；
- `builtin/player-bar@1`：应用内常驻播放栏；
- `builtin/floating-lyrics@1`：独立悬浮歌词窗（桌面与 Android）；
- `builtin/large-screen@1`：大屏/车机播放页（车机平台）。

R42 起 `builtin/player@1`、`builtin/lyrics@1` 与 `builtin/compact-player@1` 公开完整页面的真实可替换区域：顶部返回/操作 `player.back`、`player.actions`，专辑区封面与视频舞台 `player.cover`、曲目信息 `player.title`，歌词内容 `player.lyrics`，歌词舞台装饰 `player.overlay`，以及播放栏的 `player.collapse`、`player.favorite`、`player.mode`、`player.transport`（紧凑页为 `player.previous`/`player.primary`/`player.next`）、`player.lyrics_toggle`、`player.queue`、`player.progress`、`player.accessory`、`player.toolbar`、`player.volume`、`player.commands`；紧凑页曲目信息旁另提供 `player.meta_actions`。作者可以只替换其中一个区域（例如只替换 `player.lyrics` 或封面），其余宿主区域、样式与播放会话保持不变；歌词内容区域只承载歌词呈现，不会递归创建播放页。`player.overlay` 只承载可替换或移除的舞台装饰，评论、编辑、章节与提示等宿主交互面板由宿主在布局面之外的宿主交互层独立挂载，不依赖 `player.view` 位置；移除或替换该区域不会隐藏这些面板。隐藏区域在角色扫描中跳过，但声明仍计入回退判断，不会在封面模式自动补回隐藏的标题或封面。

R44 起上述 `player`、`lyrics` 与 `compact-player` 内置及派生模板中的 `player.volume` 是显式绑定区域：默认布局、预览、无效或撤权回退不渲染隐式音量，也不由安全控条补位；显式绑定 `host/controls/volume` 或音量小组件（含转盘）后仍按授权渲染并可操作，撤权后回到无音量默认。常驻栏、迷你窗、大屏与独立悬浮歌词的音量与补位行为保持不变。

插件提供的 `player`、`compact-player` 和 `lyrics` 整页布局（包括派生布局）在正常播放和预览时只显示布局声明的控件。请自行安排返回、播放、进度等入口，宿主不会在底部补上缺少的控件或追加编辑、重置按钮。用户仍可从「我的 → 播放搭配」更换布局。加载失败或授权失效时仍由宿主提供恢复路径。

R43 起 `builtin/player-bar@1` 公开应用内常驻栏的曲目轨道（`player.title`、`player.favorite`）、宽屏收起过渡（`player.collapse`）、播放模式/播控/歌词切换/队列（`player.mode`、`player.transport`、`player.lyrics_toggle`、`player.queue`）、进度（`player.progress`）与工具/音量/命令（`player.toolbar`、`player.volume`、`player.commands`）；`builtin/mini-player-window@1` 公开窗口操作（`player.collapse`、`player.back`）、封面（`player.cover`）、曲目信息（`player.title`）、喜欢/播控/队列/歌词/音量（`player.favorite`、`player.transport`、`player.queue`、`player.lyrics_toggle`、`player.volume`）与进度（`player.progress`），不再包含 `player.accessory`。旧 `builtin/mini-player@1` 仍只保留音量附件区域与旧挂载语义。

R44 起 `builtin/large-screen@1` 按旧大屏页拆分为真实可替换区域：顶部返回/标题/工具（`player.back`、`player.heading`、`player.toolbar`、`player.queue`、`player.replace_video`、`player.lyrics_toggle`）、封面与视频舞台（`player.cover`）、曲目信息（`player.title`）、进度与播控（`player.progress`、`player.transport`）、错误提示（`player.error`）、歌词内容（`player.lyrics`），以及底部进度/喜欢/播放模式/选集/歌词队列/歌词章节/操作/音量和歌词模式播控与工具（`player.lyrics_progress`、`player.favorite`、`player.mode`、`player.collection`、`player.lyrics_queue`、`player.lyrics_chapter`、`player.actions`、`player.volume`、`player.lyrics_transport`、`player.lyrics_tools`、`player.lyrics_error`）。内置与经真实契约验证基底的派生布局保留方向焦点、视频容器、`data-focus`、章节、睡眠、播放设置和播放会话；完整外部布局使用通用宿主控件与安全控条，不能读取宿主专属插槽。大屏不依赖手机组合样式或普通应用模块，无插件冷启动仍解析该内置布局。

`builtin/large-screen-dock@1` 公开大屏常驻播放栏的曲目（`player.title`）、播控（`player.transport`）、操作（`player.actions`）与队列（`player.queue`）区域；大屏外壳保留导航与底部栏容器，布局替换不再经过旧的并行控件路径。内置大屏不要求宿主音量能力，`player.volume` 在宿主侧显式省略时不登记为已挂载能力，也不会补出安全音量控件。布局解析失败或不授权会回退受信内置文档；单个区域组件异常或撤权只降级该区域；整树渲染异常由宿主树外最小控条提供播放/暂停、返回与恢复内置，正常可用布局不出现重复控制。

派生文档只允许字段 `schema`、`surface`、`base`、`adjustments`、`platforms`、`capabilities`，其中 `base` 可写规范对象或引用字符串。`adjustments` 按顺序支持：

| `op`      | 必填字段                             | 含义                                                                                                    |
| --------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `replace` | `region`, `node`                     | 用完整布局节点子树替换目标区域                                                                          |
| `hide`    | `region`                             | 在展开结果中给区域标记 `hidden: true`，真正隐藏内容并保留原声明、绑定与后续调整定位；撤销该调整即可恢复 |
| `remove`  | `region`                             | 从基底树移除目标区域                                                                                    |
| `move`    | `region`, `before` 或 `after` 二选一 | 将目标区域移到已公开锚点之前或之后                                                                      |

示例：

```ts
import {defineLayout} from '@bilimusic/plugin-sdk/visual'

export default defineLayout({
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {
      op: 'replace',
      region: 'player.accessory',
      node: {
        type: 'region',
        id: 'player.accessory',
        accept: 'widget',
        optional: true,
        children: [{type: 'component', ref: 'author.dial/widgets/dial'}]
      }
    },
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  capabilities: ['visual.layout']
})
```

约束：只支持基于公开内置目录的单层派生；区域和锚点必须已公开，带 `requiredAction` 的受保护安全区域不可隐藏、删除或去掉动作，节点也不能同时声明 `hidden: true` 与 `requiredAction`；`optional` 仍只表示内容为空时允许折叠，`hide` 不会把它改成 `optional`。`replace` 节点按旧布局节点规则校验类型、几何、参数、深度与数量；替换子树可保留目标区域、替换为组件或增加不同名合法区域（如独立歌词窗在 `lyrics.content` 子树内增加标题、翻译等区域），但不得占用基底其他已登记区域 ID（即使该区域此前已 `hide` 或 `remove`），展开结果中的节点/区域 ID 必须唯一。`platforms` 必须在插件清单平台内：声明时与基底平台取交集，省略时继承清单平台与基底平台的交集，交集为空则拒绝。跨包组件引用继续遵循清单 `dependencies` 与宿主授权检查，未授权引用会在打包/校验阶段或宿主加载/选择阶段被拒绝；不会提升插件权限。展开后的完整布局随记录提供给现有渲染、预览与解析路径（共享渲染与预览都会跳过 `hidden` 区域，节点仍留在文档中以保留绑定并供后续调整定位），`base` 元数据保留在记录上供编辑器与后续版本迁移使用。

## Vite 模板

在空目录创建纯视觉或带标准页的 TypeScript 工程时使用 `--template visual-vite`：

```sh
bilimusic-plugin init my-visual --id author.focus --template visual-vite
cd my-visual
npm install
npm run generate   # Vite 构建并把 src/**/*.ts 编译为 effects/*.json
npm run validate
npm run preview    # 打开真实母版编译与采样预览
npm run build      # 生成 .bmplugin
```

模板结构：

- `src/effects/`、`src/widgets/`、`src/layouts/`、`src/presets/` 存放作者源码，可用 `@bilimusic/plugin-sdk/visual` 与 `/authoring`。
- `@bilimusic/plugin-tools/vite` 的 `visualAuthoring()` 插件在 Vite dev 启动、文件变化和 `vite build` 时，把源码编译为包内对应目录的 `.json`。它使用宿主契约校验生成的文档并输出预算提示；校验失败会阻断 Vite 构建。
- `src/` 不是插件包资源目录，只有生成的 `effects/` 等 JSON 会进入 `.bmplugin`。清单需要引用生成的 `.json` 路径（默认模板已填写 `effects/focus.json`）。
- `init` 会把配套 SDK 与工具复制到 `vendor/`，依赖写为 `file:` 路径；Vite 与 esbuild 使用已有公开版本。因此离线或未发布新 npm 版本时也能在仓库外真实构建。作者也可以按[开发者指南](DEVELOPER.md)自行安装 npm 上的已发布工具。

视觉源码示例（默认模板）：

```ts
import {defineEffect} from '@bilimusic/plugin-sdk/visual'
import {convertCurve} from '@bilimusic/plugin-sdk/authoring'

const rise = convertCurve({type: 'cubic-bezier', x1: 0.22, y1: 1, x2: 0.36, y2: 1}, {property: 'translateY', from: 18, to: 0})
const fade = convertCurve('ease-out', {property: 'opacity', from: 0.35, to: 1})

export default defineEffect({
  schema: 1,
  match: {role: 'text.line', intent: 'progress'},
  driver: 'lyrics.line',
  capabilities: ['visual.keyframes', 'text.measure'],
  tracks: [
    {target: 'text.line', property: 'opacity', keys: fade.track.keys, easing: fade.track.easing},
    {target: 'text.line', property: 'translateY', keys: rise.track.keys, easing: rise.track.easing}
  ],
  fallback: 'host'
})
```

## CLI：曲线与图集转换

### `curve`

把作者侧曲线或缓动转换成宿主轨道片段，输出 `{track, report}`。`track` 可直接放入效果的 `tracks`：

```sh
bilimusic-plugin curve --cubic-bezier 0.22,1,0.36,1 --property opacity
bilimusic-plugin curve curve.json --property translateY --from 24 --to 0 --max-keyframes 48
bilimusic-plugin curve --easing cubic-out --property opacity
```

支持输入：

- `--easing <name>` 或 `{"type":"easing","name":"cubic-out"}`，直接使用宿主已支持缓动，无损。
- `--cubic-bezier x1,y1,x2,y2` 或 `{"type":"cubic-bezier",...}`。与宿主内置缓动（`ease`、`ease-in`、`ease-out`、`ease-in-out`、`cubic-out`、`cubic-in-out`）一致时保持原缓动；否则在 `maxKeyframes`（默认 64，最大 128）内展开为线性关键帧，并在 `report.lossy`、`report.maxError`、`report.warnings` 明确提示近似误差。
- `{"type":"spring", stiffness, damping, mass, initial, velocity, durationMs}` 按解析解采样弹簧并压缩关键帧；无法用宿主有限缓动名称无损表示，`lossy` 为 `true` 并给出最大误差。
- `{"type":"points","keys":[[time,value],...]}` 校验时间在 0–1 且不递减，超过关键帧上限时降采样并警告。
- 指定 `--property` 时按宿主 `VISUAL.properties` 的最小/最大值裁剪并警告（曲线只接受数值属性）；未知属性、颜色属性、非法坐标或时间倒退会失败退出。

### `atlas`

把图集转换为宿主可读的数据，并明确标注任何不能无损表达的内容：

```sh
bilimusic-plugin atlas sprites.svg --output atlas.json
bilimusic-plugin atlas sheet.json --image sheet.png --output atlas.json
```

- **SVG 矢量图集**：读取 `<symbol>` 或顶层 `<g id>` 作为帧，支持 `path`、`circle`、`ellipse`、`rect`、`line`、`polygon`、`polyline` 及祖先 `transform`。每条几何展开为宿主 `polyline` 路径，闭合路径保持首尾点；超过宿主每路径 64 点上限时按弧长重采样并提示近似；路径 ID 清理为宿主 `localId` 合法格式。不支持的文本、图片、渐变/滤镜、外部引用会被跳过并逐项写入 `warnings`，`lossless` 相应为 `false`。输出中的 `paths` 可直接用于效果文档（受单文档 64 条路径上限约束，超出会提示拆分）。
- **栅格图集 JSON**：读取 TexturePacker/Aseprite 风格 `frames`、`meta.image`、`meta.size`，可从 PNG 头读取尺寸，校验帧坐标不越界与帧 ID 不重复，输出归一化帧表和解码纹理成本。R26 视觉文档没有栅格纹理引用，因此输出固定 `lossless: false` 并提示只能用于包内资源/后续绘制层；大小超过手机 32 MiB 或桌面 64 MiB 初始绘制预算时给出提示。

### `budget`

```sh
bilimusic-plugin budget my-plugin
bilimusic-plugin budget my-plugin --json
```

`budget` 使用宿主真实限额（包体积/解压量/文件数/清单/入口源码，以及每个视觉文档的字节数、轨道、关键帧、节点深度、路径、遮罩、状态、手势、绑定等）输出当前用量、剩余额度和提示。使用率 ≥80% 产生 `warning`，超过上限产生 `error`。`validate`、`build` 和 `preview` 在 stderr 或界面中复用同一份提示；`build` 的 stdout 仍只有 `{path, sha256}`，不破坏原工具链的机器读取。预算提示不替代校验器，也不会放宽任何限额。

## 本地预览

```sh
bilimusic-plugin preview my-plugin --port 0
```

预览服务器只绑定 `127.0.0.1`，打印实际地址。页面提供：

- **真实宿主实现**：`packages/plugin-tools/dist/preview-engine.mjs` 在构建时由 `src/features/visual/{compiler,sampler,motion,executor}.ts` 打包；预览没有第二套编译或采样算法。页面提交文档后按宿主 `compileVisualEffect`/`compileVisualWidget` 编译，再用宿主执行器 `seek`/`play` 应用到示例 DOM；被拒绝的文档显示 `code`、`field` 和原因，而不是静默空白。
- **回放控制**：固定时钟（默认每帧 16.7 ms，确定性地推进）、播放/暂停、逐帧、回到 0、拖动进度条（支持指针与方向键）。`回拖并取消` 回放 `0 → 0.25 → 0.7 → 0.25 → 0`，`回拖并确认` 回放 `0 → 0.25 → 0.7 → 0.25 → 0 → 1`，并记录每步采样值与提交结果。
- **降级样本**：无封面（舞台隐藏封面并记录回退）、无频段（预览不连接音频分析，不伪造频谱；缺少的 `audio.*` 输入按宿主时间/零值回退）、无 GPU（切换基础渲染模式，不加载高级绘制，保留基础目标变换）、减少动态效果、长文本、明暗主题与手机/平板/车机/桌面宽度。实际选中的回退和运行模式显示在页面中。
- **诊断**：显示当前贡献引用、匹配角色/驱动/能力、入口、宿主编译摘要或拒绝原因、预算条与提示、当前采样的轨道值/节点/状态，以及事件记录。普通播放页不显示这些开发诊断。

## 三种仓库外真实构建

| 方式                    | 产物                                             | 真实构建入口                                                                  |
| ----------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------- |
| 纯 JSON                 | 清单 + `effects/*.json`                          | `bilimusic-plugin validate/build/budget`                                      |
| TypeScript（Vite 模板） | `vite build` 生成 JSON 后打包                    | `bilimusic-plugin init --template visual-vite` + Vite + CLI                   |
| 标准 UI                 | 清单 `renderer: "standard"` + `uiEntry` TSX 编译 | `bilimusic-plugin validate/build`（esbuild 编译标准页，宿主提供 preact 核心） |

纯 JSON、TypeScript 与标准 UI 三种仓库外工程都通过 `@bilimusic/plugin-tools` 的同一条 `validate`/`build` 入口真实构建；`packages/plugin-tools` 的测试覆盖工程初始化、模板、产物摘要、文件清单和可复现性，示例见 `packages/plugin-tools/examples/visual-reveal`。冻结演练脚本 `scripts/plugins/freeze34.mjs` 在独立输出目录使用真实 CLI 重建全部样本包并比对既有样本摘要。

## 冻结演练样本

[冻结演练与作者样本](FREEZE_DRILL.md) 记录 R34 交付的外部作者工程、八个真实可安装效果包、复用 R33 `plugins/visual` 数据的六套预设包、通用角色/路径生产接线（封面弧线飞行与下载掠光）、输入回放样本和可复跑的冻结验收脚本。独立作者换包与锁屏真机明确留人工复核。

## 预设可调选项（R49）

预设（`VisualPresetDocument`）可选声明 `options` 数组，向 R50 统一解析与 R51 既有编辑器草稿微调提供作者挑选的用户选项；组件/特效自身的技术 `params` 在声明 `options` 的预设中默认不展示，无 `options` 的旧预设仍保留既有技术参数编辑。出现 `options` 时清单 `minAppVersion` 须不低于 `0.6.4`（当前已发布客户端为 `0.6.3`，本批未发布 0.6.4）；无 `options` 的预设保持 `0.6.0` 兼容。每项复用数字/布尔/颜色/枚举/文本参数类型，并支持 `label`、`group`、`order`、`advanced`、`unit`、`valueLabels`、`platforms`、`when`（`{option, equals}` 简单条件）与 `bindings`。数字选项以 `min ?? 0` 为步长起点并按共享容差校验默认值、条件比较值和目标参数格点；目标数字参数有界时选项必须声明对应边界（可更窄但不得超出），目标有步长时选项必须声明与目标格点对齐的起点和步长。绑定类型为 `component`、`effect`、`style`、`region`，通过 `target`、`instancePath`、`contributionRef` 和具体参数/受控部件属性/区域定位；`style` 的 `surface` 只能绑定布局根节点且仅允许 `background`/`color`，M13 选项的枚举样式属性只接受 `VISUAL.options.styleEnumRules` 中逐属性声明的有限 `values` 白名单（不提供 token、grid-line、track-list 或 function-list 解析器；`transform`/`filter`/`mask-image`/`grid-template-columns` 仅 `none`，`grid-column`/`grid-row` 仅 `auto`，`overflow` 仅单个合法关键字；`align-items`/`place-items` 等只接受白名单列出的完整关键字与修饰组合；`row`、`safe`、`scale(.87)`、`scale(row)`、`linear-gradient(row)`、`2fr 1fr`、`1fr none`、`hidden auto` 等无效选项取值会被拒绝）。白名单仅用于选项 `style` 绑定；旧版布局 `presentation.set` 保持原有受限安全值语法，不受影响。工具和宿主会实际读取同包布局、组件与特效文档做跨文件类型、范围、步长格点、枚举值、条件环、重复写冲突和可选区校验。完整契约与示例见 [M13 参数与设置契约](M13.md#6-r49-预设可调选项) 和 [协议表](PROTOCOLS.md#预设可调选项r49)；共享正负样本在 `tests/fixtures/m13-parity.json`。

## 负例与边界

- 工具输出仍需通过宿主 `validateVisualDocument`、派生展开与包归档校验；R40 的目录/派生规则由同一份生成契约驱动 SDK、工具与 Rust 安装器。
- 旧 `mini-player` 目标仅挂载为音量附件，整窗布局必须使用 `mini-player-window`；常驻播放栏使用 `player-bar`，不要以旧完整布局冒充这些新目标。
- 曲线超过关键帧上限、图集点/路径超限、栅格纹理超预算都会在 `warnings` 或 `report` 中明确标出，不把有损结果标成无损。
- 预览与 Vite 插件只在本地运行，不访问账号凭据、网络资源或宿主私有数据；预览 API 只读当前工程清单与视觉文档。
- 六套预设与八种效果的样本包、生产接线和冻结报告见 [冻结演练与作者样本](FREEZE_DRILL.md)。

### 歌词逐字错峰

整句计时的歌词使用 `text.word` 轨道时，非零 `stagger` 表示从首字到末字的总相位偏移。比如 `-0.3` 让末字比首字晚整句时长的 30% 开始，中间按字素均分。逐词时间戳优先使用各词自己的进度。横排超过 48 个字素或开启减少动态效果时不拆分单个合成词。具体节奏、颜色和关键帧由插件声明。

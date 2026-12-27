# 主题部件与受控样式

主题通过公开的**组件部件（parts）**和一组受限样式，为按钮、卡片、封面、下拉、菜单与选项设置几何、颜色、阴影与按压反馈。它不开放任意 CSS：主题里写的是一套很小的选择器 DSL 和限定的声明，插件工具在打包时把它编译成结构化的规则数组，宿主只接收并校验数组，再生成带作用域和可信区守卫的样式表。

这套能力与[主题材质](THEME_MATERIALS.md)正交：`material` 负责区域材质与背景，`styles` 负责具体组件的形状、描边、排版和状态。旧主题不需要迁移，未声明 `styles` 时表现不变。

## 部件与变体

只有下表列出的 `data-theme-part` 和变体是公开契约。宿主可能调整内部 class 或 DOM 结构，但会保持这些部件名、变体名和状态语义（随 SDK 版本演进）。

| 部件 | 变体 | 覆盖的宿主内容 |
| --- | --- | --- |
| `button` | `primary`、`secondary`、`ghost`、`danger`、`plain`、`playback`、`icon`、`tab`、`toolbar` | 主操作按钮、次级按钮、文本/图标按钮、危险操作按钮、操作菜单的触发按钮、主播放按钮（首页底栏、迷你播放器与大屏播放器的主播放键）、独立图标按钮、页签按钮以及列表/工具栏操作按钮；`playback` 是主播放键的独立视觉角色，可单独设置形状、阴影与按压反馈，不再继承 `plain` 或 `ghost` 的按钮样式，旧主题保留原有基础样式；`toolbar` 用于列表与工具栏中的操作按钮，包括纯图标、图标加文字、纯文字按钮以及排序、更多等工具栏菜单触发按钮（收藏库、关注页、下载页与播放队列等）；`icon` 保留给不在列表工具栏中的独立图标按钮；`plain` 继续用于通用文本/图标按钮与不在列表工具栏中的操作菜单触发按钮；`tab` 是 `tabs` 容器内的页签按钮，通过 `selected` 状态表示当前页签，不再复用 `plain` |
| `card` | `featured`、`group`、`item`、`plain`、`collection` | 首页主卡片（hero）、设置分组容器、列表卡片条目等；`collection` 是收藏库与关注页中的歌单/作者目录卡片（侧栏中的同行条目使用 `track-row`，不再重复标记卡片） |
| `cover` | `artwork`、`avatar`、`thumbnail` | 本地或资源封面/图片、头像、缩略图；只作用于图片本身，封面外框请使用独立部件 `cover-frame` |
| `cover-frame` | `dock` | 封面外层容器（首页大封面、迷你播放器封面、底栏播放器封面、播放页/视觉布局/歌词页封面模式等）；负责外框、圆角、描边与阴影并裁切内部图片，内部图片继续保留自己的 `cover[artwork]` 或 `cover[thumbnail]`，旧主题只命中内层图片时仍只有一层装饰；`cover-frame[dock]` 表示底栏播放器封面，可单独覆盖底栏外框与阴影 |
| `select` | — | 普通下拉选择器的触发按钮 |
| `menu` | `select`、`actions`、`sheet` | 下拉选择弹层、操作菜单弹层、对话框与底部面板 |
| `option` | — | 下拉与菜单中的选项按钮 |
| `track-row` | — | 列表行根元素（首页最近播放、歌单与收藏列表、关联文件夹、视频分 P、播放队列、大屏列表和媒体行）；背景、圆角、描边与阴影作用于整行根，行内按钮、封面与菜单继续由各自的部件与宿主控制；行的列表分隔线属于宿主分隔层，不是 `track-row` 的边框 |
| `tabs` | `segmented`、`line` | 页签容器：收藏库与关注页的桌面下划线页签、移动端与平板的胶囊页签，以及听歌统计的周期页签；内部页签按钮使用 `button[tab]` 并通过 `selected` 状态表示当前页签，滑动指示条由宿主控制 |
| `sidebar` | `rail`、`library`、`queue` | 左侧主导航栏、收藏库导航面板与播放队列抽屉；内部按钮、列表行和菜单继续使用各自公开部件 |
| `titlebar` | `desktop` | 桌面窗口标题栏（含拖动区域）；窗口控制按钮（最小化、最大化、关闭）保持宿主控制，不开放给主题；大屏播放页顶栏不属于桌面标题栏，不在此契约内 |

没有列出的组件（顶栏文字、播放页 M12 区域、标准页内部控件等）不在已开放范围内；它们继续由现有配色令牌、材质或各自的公开贡献契约控制。

## 状态

可给规则附加一个或多个状态（多个状态同时满足时生效）。作者在 CSS 中写 `:状态名`，宿主编译为真实的伪类或 ARIA 属性选择器，并保留宿主可访问性语义：

| 状态 | 触发条件 |
| --- | --- |
| `hover` | `:hover` |
| `active` | `:active` |
| `focus-visible` | `:focus-visible`（键盘焦点） |
| `disabled` | `:disabled` 或 `[aria-disabled="true"]` |
| `selected` | `:is([aria-selected="true"], [data-selected="true"])`（已有的 ARIA 选中语义，以及宿主多选列表中真正被选中的行或卡片；进入多选模式但未选中的行不带 `data-selected`） |
| `pressed` | `[aria-pressed="true"]` |
| `expanded` | `[aria-expanded="true"]` |
| `current` | `[data-current-row]`（宿主在当前播放或当前选中的行根元素上带有该属性；暂停时仍保留，表示“当前曲目/当前行”而不是“正在播放”，避免状态切换时高亮闪烁） |

`hover` 状态生成的规则会被包在 `@media (hover: hover) and (pointer: fine)` 内：只有支持悬停的输入环境才应用悬停样式，触屏点按后不会残留悬停效果。触屏按压反馈请使用 `active`，键盘焦点请使用 `focus-visible`，这些状态不受悬停媒体约束。宿主自身的 `:hover` 样式同样只在支持悬停的输入环境生效。

当前批次不开放 `focus` 的轮廓颜色/宽度、可见性、显隐或布局尺寸，焦点可见性、禁用语义、对比度保护和系统减少动效始终由宿主保证。

`current` 与 `selected` 是相互独立的语义，可以同时出现在同一行：`current` 表示播放/定位意义上的当前行，`selected` 表示多选或选择列表中实际选中的项。进入多选模式不会把整页行标成 `selected`；没有多选或选择语义的行（如播放队列、最近播放）不会硬加 `data-selected` 或 ARIA 状态。

带状态的规则不能改动布局或可能挤压相邻操作的内外距、间距、最小尺寸、边框宽度/线型、字重、字距、行高和大小写；状态变化只改变颜色、圆角、阴影、文字装饰、受限位移/缩放/旋转与过渡。这样悬停、按下或键盘聚焦时不会推移、遮挡相邻按钮，也不会改变点击目标。状态规则里的 `transform` 同样有更紧的限制（见下表）。

## 颜色令牌

声明里的颜色只允许以下 `--theme-*` 变量或对应上下文允许的关键字；它们随当前明暗模式和主题配色自动解析。文字 `color` 不允许 `transparent`，背景 `background`/`background-color` 不允许 `currentColor`；边框与阴影允许 `transparent` 和 `currentColor`。

### 可读性保护

- 文字颜色不能透明；同一规则内 `color` 与生效的背景颜色不能是同一个令牌或值。
- 跨规则检查有效配色：按部件/变体合并基础规则后，前景与背景不能相同；状态规则自身的颜色或继承的基础配色合并后也不能相同。例如基础背景为 `var(--theme-brand)` 时，`hover` 把文字改成 `var(--theme-brand)` 会被拒绝；`focus-visible` 同样不能把文字与背景设成同一颜色。
- 焦点环始终由宿主绘制，主题不能声明 `outline`，也不能用透明/同色文字隐藏焦点状态下的标签；高对比（强制颜色）模式与 `prefers-reduced-motion` 仍由宿主接管。
- 背景 `transparent`、边框 `currentColor`、透明阴影等普通部件创作方式保持可用；规则仅阻止会让内容不可读或让状态改变布局的组合。

| 令牌 | 对应语义 |
| --- | --- |
| `var(--theme-background)` | 页面底色 |
| `var(--theme-surface)` | 面板/表面 |
| `var(--theme-surface-raised)` | 抬升表面 |
| `var(--theme-text)` | 主文字 |
| `var(--theme-text-muted)` | 次文字 |
| `var(--theme-border)` | 描边/分割线 |
| `var(--theme-accent)` | 强调色（经宿主对比度保护） |
| `var(--theme-on-accent)` | 强调色上的文字 |
| `var(--theme-brand)` | 品牌填充色（主题原色，不做 `legible()` 修正） |
| `var(--theme-on-brand)` | 品牌填充上的文字（对比度不足时自动回退白/黑） |
| `var(--theme-shadow)` | 硬阴影/投影颜色 |
| `var(--theme-danger)`、`var(--theme-warning)`、`var(--theme-success)` | 语义色 |
| `var(--theme-focus)`、`var(--theme-selection)` | 焦点与选区 |

### 新增配色令牌

主题 JSON 的 `light` / `dark` 除原 13 个语义色（`background`、`surface`、`surfaceRaised`、`textPrimary`、`textMuted`、`border`、`accent`、`accentForeground`、`selection`、`focus`、`danger`、`warning`、`success`）外，新增三个可选键，均为六位十六进制颜色：

- `brand`：填充用的品牌色，默认等于经保护的 `accent`；与 `accent` 不同，作者给出的 `brand` 保持原色，用于需要精确填充色的品牌块、印刷感按钮和硬阴影搭配。
- `brandForeground`：放在 `brand` 上的文字色；只有与 `brand` 对比度不低于 4.5 时才采用，否则回退为白或黑。
- `shadow`：`--theme-shadow` 的来源；亮色默认取最终 `textPrimary`，暗色默认 `#000000`。

原来的 `accent` / `accentForeground` 保护逻辑不变。需要在不改变全局 `accent` 的前提下为局部块保留精确填充色时，使用 `brand`。

## 作者语法

在主题 JSON 源码中，`styles` 可以是一段受控 CSS 字符串：

```json
{
  "light": { "accent": "#D8202A", "brand": "#D8202A", "brandForeground": "#FFFFFF", "shadow": "#1B150D" },
  "dark": { "accent": "#FF8A8A", "brand": "#D8202A", "brandForeground": "#FFFFFF", "shadow": "#000000" },
  "styles": "button[primary] { background-color: var(--theme-brand); border-radius: 0px; } button[primary]:hover { transform: translateY(2px); }"
}
```

`styles` 的选择器只能是 `part`、`part[variant]`，后接零个或多个状态，例如：

```css
button[primary] {
  background-color: var(--theme-brand);
  color: var(--theme-on-brand);
  border: 2px solid var(--theme-border);
  border-radius: 0px;
  box-shadow: 4px 4px 0 0 var(--theme-shadow);
  text-transform: uppercase;
  transition: transform 140ms ease, box-shadow 140ms ease;
}
button[primary]:hover { transform: translateY(2px); }
button[primary]:active { transform: translateY(4px); box-shadow: 0 0 0 0 transparent; }
card[featured] { border: 2px solid var(--theme-border); box-shadow: 6px 6px 0 0 var(--theme-shadow); }
cover[artwork] { border-radius: 0px; border: 2px solid var(--theme-border); }
cover-frame { border: 2px solid var(--theme-border); border-radius: 20px; box-shadow: 6px 6px 0 0 var(--theme-shadow); }
cover-frame[dock] { box-shadow: 2px 2px 0 0 var(--theme-shadow); }
select { border-radius: 0px; border: 2px solid var(--theme-border); }
menu[select] { background-color: var(--theme-surface-raised); border-radius: 0px; }
option { border-radius: 0px; }
option:selected { background-color: var(--theme-accent); color: var(--theme-on-accent); }
track-row { background-color: var(--theme-surface); border-radius: 0px; }
track-row:current { background-color: var(--theme-accent); border-color: var(--theme-border); box-shadow: 2px 2px 0 0 var(--theme-shadow); }
track-row:selected { background-color: var(--theme-surface-raised); border-color: var(--theme-border); box-shadow: 2px 2px 0 0 var(--theme-shadow); }
card[item]:selected { border: 2px solid var(--theme-border); box-shadow: 4px 4px 0 0 var(--theme-shadow); }
```

不支持 class、后代/子选择器、伪元素、属性选择器、逗号选择器列表、`@import`、`@media`、`@keyframes` 等任意 CSS。打包工具（`@bilimusic/plugin-tools` 构建命令）会把 `styles` 字符串编译为结构化数组写入 `.bmplugin` 的主题 JSON；宿主运行时不解析作者 CSS，只接受已编译的数组。JSON 里的 `styles` 写成上面那样的一行字符串即可，下面是展开的多行示例。

### 允许的属性与范围

| 属性 | 允许值与限制 |
| --- | --- |
| `color` | 颜色令牌或 `currentColor`（不允许 `transparent`） |
| `background-color`、`background` | 颜色令牌或 `transparent`（不允许 `currentColor`） |
| `border` 与 `border-top/right/bottom/left` | 三段简写：宽度 0–8px、固定线型（`none`/`solid`/`dashed`/`dotted`/`double`）、颜色令牌、`transparent` 或 `currentColor` |
| `border-color`、`border-style`、`border-width` | 1–4 个值，颜色/线型同上，宽度 0–8px |
| `border-radius` 与四角 | 1–4 个值，0–32px（单角 0–32px） |
| `box-shadow` | 最多 2 层；`inset` 可选；x/y 为 −32–32px，模糊 0–32px，扩散 −16–32px，颜色为令牌 |
| `padding`、四边 `padding-*`、`margin`、四边 `margin-*` | 0–48px（1–4 值） |
| `gap`、`row-gap`、`column-gap` | 0–48px（1–2 值） |
| `min-height`、`min-width` | 0–96px（单值） |
| `font-weight` | `normal`、`bold` 或 100–900 |
| `letter-spacing` | `normal`、−2–4px 或 −0.1–0.2em |
| `line-height` | `normal`、0.8–3（倍数）或 10–64px |
| `text-transform` | `none`、`uppercase`、`lowercase`、`capitalize` |
| `text-decoration` | `none`、`underline`、`overline`、`line-through` 的组合 |
| `transform` | `none` 或最多 4 个函数：基础规则 `translate`/`translateX`/`translateY`（每个轴 −24–24px）、`scale`（0.8–1.2）、`rotate`（−10–10deg）；带状态规则收紧为每轴 −8–8px、`scale`（0.98–1.02）、`rotate`（−2–2deg） |
| `transition` | 最多 3 项；属性限 `transform`、`box-shadow`、`background-color`、`color`、`border-color`；时长 ≤300ms（或已 ≤0.3s）；缓动限 `ease`/`linear`/`ease-in`/`ease-out`/`ease-in-out` |

**明确禁止**（即使写成合法 CSS 也会被拒绝）：`font-size`、`outline`、`opacity`、`visibility`、`display`、`position`、`z-index`、`pointer-events`、`content`、`width`/`height`、`filter`、任意 `@keyframes` / `animation`、`url()`、渐变、十六进制或 rgb 颜色字面量、未知 `var(--...)`、`!important`、`color: transparent`、背景 `currentColor`，以及让文字与背景同色的组合。这些限制保证主题不能隐藏关键操作、遮挡/截获点击、改变布局语义或引入外部资源。

带状态（`states` 非空）的规则还禁止：`padding` 及四边、`margin` 及四边、`gap`/`row-gap`/`column-gap`、`min-height`/`min-width`、`border` 及四边简写、`border-width`、`border-style`、`font-weight`、`letter-spacing`、`line-height`、`text-transform`。这些属性只允许写在基础规则中。

### 限制

- 单个主题最多 96 条规则、每条最多 24 个声明、合计最多 512 个声明，单个值最多 160 字符；`styles` 源文本与编译后的主题 JSON 都计入主题文档 16 KiB 上限。
- 同一规则里不允许重复属性、重复状态或未知字段；主题文件必须在 `light`/`dark` 颜色与资源之外只出现公开顶层字段。

## 宿主渲染、作用域与回退

- 编译后的规则是 `{part, variant?, states?, declarations}` 数组；宿主用固定选择器前缀拼接：`:root[data-extension-theme] [data-theme-part="..."][data-theme-variant="..."]`，再加上状态选择器和 `:not([data-host-trusted]):not([data-host-trusted] *)` 守卫。作者不能注入选择器文本。
- 样式写入 `document.head` 中的 `style[data-extension-theme-styles]`。切换主题、关闭主题、启用高对比/强制颜色、主题校验失败或插件停用时，宿主移除该样式表并清理相关属性；旧外观保留。
- 主题配置错误（包括非法样式、同色文字背景或状态布局属性）时本次应用整体拒绝，仍显示上一次生效的主题或宿主默认样式，不会部分生效。
- 登录、授权、安装确认、安全模式、主题切换/恢复等可信 UI 位于 `[data-host-trusted]` 内，即使内部组件带有部件标记也不会被主题选中。
- 宿主保留焦点可见性（`:focus-visible` 轮廓由宿主控制）以及减少动效：在 `prefers-reduced-motion: reduce` 下，主题的过渡时长被强制压到 0.01ms，不开放动画与关键帧，也不开放定位/层级/透明度/字号等可能遮挡或隐藏内容的属性；状态规则不能改动布局尺寸，状态 `transform` 的位移/缩放/旋转幅度也受限，避免遮挡相邻操作。
- 主题不得依赖宿主私有 class、DOM 层级、脚本、外部资源或网络；只使用本文件的公开部件、变体、状态和令牌。

## 列表行与分隔线

- 列表行（`track-row`）的列表分隔线由宿主独立分隔层绘制，不占用行元素的 `border`。因此主题给 `track-row` 设置的 `border`、`border-radius`、`box-shadow` 表示卡片或行轮廓，与列表分隔线互不覆盖。
- 用户在宿主设置中关闭列表分割线（`:root[data-list-divider="off"]`）时，只隐藏宿主自己的分隔层，不会清除或覆盖主题为 `track-row`、`card` 等绘制的边框与阴影；主题也不能重新打开宿主分隔线（编译不接受伪元素选择器）。
- 当前行及其相邻行的宿主分隔线仍由宿主按原有规则隐藏，行高不随当前/选中状态变化；主题不应依赖宿主分隔线作为自身描边。
- 旧材质主题把 `data-current-row` 作为选中行回落的既有行为保持不变。

## 窗口与侧栏

`titlebar` 和 `sidebar` 的基础规则、变体和状态只接受 `color`、`background`、`background-color`、`border-color`、`border-radius`（含四个单角属性）和 `box-shadow`。宿主负责标题栏高度、窗口按键热区、侧栏尺寸和抽屉拖动过渡。需要描边时可使用内阴影。

## 兼容与版本

- **0.6.4** 支持基础 `styles` 和 `brand`、`brandForeground`、`shadow`。原有部件、变体和状态保持原门槛，旧主题无需迁移。
- **0.6.5** 起支持 `cover-frame`（含 `dock`）、`track-row`、`:current`、`button[playback]`、`button[icon]`、`button[tab]`、`button[toolbar]`、`card[collection]`、`tabs`、`sidebar`、`titlebar` 及新增部件的全部变体。使用任一项时，清单的 `minAppVersion` 至少为 `0.6.5`。封面外框使用 `cover-frame`，封面图片仍使用 `cover[artwork]`。页签按钮使用 `button[tab]`，不再复用 `button[plain]`；列表与工具栏操作按钮使用 `button[toolbar]`，`button[icon]` 保留给不在列表工具栏中的独立图标按钮。
- 0.6.5 在宿主持有的 `data-selected="true"` 上也匹配 `:selected`。分 P 部分选中时，仅选中的子行使用该样式。展开后当前分 P 可见时高亮子行，否则高亮父行。
- 仅当 `button[tab]:selected` 独立声明非透明背景色时，主题接管选中态。旧主题、纯配色、仅修改文字或组合悬停态的主题仍保留宿主滑动指示条。
- `hover` 规则仅在 `(hover: hover) and (pointer: fine)` 下生效。布局的 `face` 和 `ink` 作用于面板和宿主默认控件，主题按钮由 `button` 及布局局部规则设置。

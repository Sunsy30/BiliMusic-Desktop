# M15：组件复用、主题接入与授权边界（R58）

本文说明在 BiliMusic 扩展视觉与主题能力时，如何按风险和复用程度选择 **主题换肤（skin）**、**受控重组（composition）** 或 **自绘控件（custom draw）**，以及宿主在实现 `data-theme-part` 与 `compilePartRules` 时的授权与隔离边界。

## 一、如何选择方案

| 场景 | 推荐方案 | 复用入口 | 禁止做法 |
| --- | --- | --- | --- |
| 仅调整颜色、圆角、背景、边框、文字与状态反馈 | **主题换肤（skin）** | `#315` `THEME_PARTS` / `THEME_STYLE_STATES`、`renderThemeStyles`、`data-theme-part` + `data-theme-variant` | 注入原始 CSS、绕过 `[data-host-trusted]` 排除、覆盖 `:focus-visible` 或减少动画规则 |
| 调整播放页/迷你窗/大屏的布局排列、显隐与受控局部样式 | **受控重组（composition）** | `VisualLayoutView`、`LayoutPresentationBoundary`、`compilePartRules`、`host/controls/*` | 匹配任意宿主 DOM、依赖 `.visual-host-control` 作为唯一选择器、伪造宿主插槽或协议字段 |
| 实现转盘、自定义拖拽比例等已有交互原语覆盖不了的视觉表现 | **自绘控件（custom draw）** | 复用 `RatioGestureControl`（`src/features/player/VolumeDialControl.tsx`）统一承载手势预览、提交、取消与授权 | 重建一套独立命令派发/授权逻辑、在插件中直连播放 store |

## 二、宿主控件部件接入（R58）

- **按钮部件标注**：`VisualHostControl` 的 `IconButton` 标记 `data-theme-part="button" data-theme-variant="ghost"`；`App.tsx` 的 `dockPlayButton`、`MiniPlayer.tsx` 的播放/暂停按钮、`large-screen/Player.tsx` 的 `LargeControls` 主播放按钮标记 `data-theme-part="button" data-theme-variant="playback"`。保留原有事件、键盘导航、媒体键、`disabled`、`aria-label` 与 `data-focus`。
- **统一局部作用域权重**：`LayoutPresentationBoundary` 在现有边界容器上输出真实宿主 ID `id={"visual-layout-" + id}`（`id` 为 `useId` 过滤后的字符），并保留 `data-presentation={id}`。`src/features/visual/layoutPartRules.ts` 已移除 `partTarget` 对 `playPause` 的单按钮特判，也不再重复 `:root` 堆权重，改为以 `#visual-layout-<scope>[data-presentation="<scope>"]` 作为统一 `baseRoot` 编译所有公开部件的局部选择器，不使用 `!important` 或逗号拼装选择器列表，兼容旧 WebView，且不影响 `background` 的 `::before` 伪元素与 `lyrics.text` 的 `[data-stage-word]` 阴影转发。
- **与 `#315` 全局主题及用户微调的层叠关系**：`baseRoot` 包含真实宿主边界 ID，权重高于 `#315` 通过 `renderThemeStyles` 输出的无 ID 全局主题默认规则以及预览坞覆写规则，保证全局主题提供默认值、布局局部规则覆盖默认值。用户微调 `overrideRoot` 在同一实际边界 ID 上限定两次（`#visual-layout-<scope>#visual-layout-<scope>[data-presentation="<scope>"]`），提升一个 ID 级别，确保在同一实例上跨不同部件稳定压过更具体的作者规则。实际最终计算样式需以真实 Chrome 验证为准。
- **作者显式 `face`/`ink` 布局配色（#331）**：`visualLayoutExplicitPalette(effectiveParams)` 复用 `tokenColor` 校验显式且合法的 `face`/`ink`，仅在 `surfaceActive` 时向 `.visual-layout-surface` 写入宿主私有属性 `data-layout-palette`（按需包含 `face` 与/或 `ink`）；未提供或非法时不写入，保持 `#315` 主题默认。`visual-composition.css` 中对应的色彩规则仅提升前景/背景（不使用 `!important`、不修改尺寸/焦点/禁用/安全回退控件），并同步提升 `.visual-host-play`、`:hover:not(:disabled)`、`.visual-host-active` 与 `.visual-host-liked` 原有色彩，保持整体优先级为 **主题默认 < 作者显式配色 < 部件局部规则（ID） < 用户覆盖（双 ID）**。
- **相邻布局隔离**：每个 `LayoutPresentationBoundary` 生成独立的 `id`（`visual-layout-<scope>`）与 `data-presentation` 作用域；即使相邻布局包含相同 `data-layout-id`，样式也不会互串，更不会作用于受控布局之外的宿主 DOM。

## 三、授权与安全边界

1. **预览不发命令**：预览态通过 `usePreviewVisualPlayback()` 提供只读上下文，点击主题化控件不得触发播放、切歌、音量或收藏等真实命令。
2. **可信对话框排除不变**：`#315` 对 `[data-host-trusted]` 及其后代的排除规则（含 `prefers-reduced-motion`）保持不变，插件主题与局部布局规则不得接管宿主安全/授权/确认界面。
3. **禁止外部资源与脚本**：`compilePartRules` 与 `isSafeVisualStyleValue` / `normalizeVisualStyleOverride` 拒绝 `url(...)`、选择器注入、`fixed`/`sticky`、注释及未知 CSS 函数；不接入外部 HTML、CSS 或 JS。
4. **可访问性与系统偏好**：局部覆盖仅输出声明白名单属性，保留焦点可见、高对比度与 `prefers-reduced-motion: reduce` 降级行为。
5. **不扩展协议**：本次复用与主题接入仅基于现有 `data-theme-part`、`data-visual-control` 与 `VISUAL.presentation.parts`，不新增协议字段或重复解析器。

Chrome 计算样式回归可在安装 Chrome 后运行 `CHROME_CHANNEL=chrome node scripts/ui/check-layout-cascade.mjs`，覆盖六种控件、两种按钮变体及相邻作用域。

# BiliMusic 宿主界面规范

以曲目、封面和歌词为视觉中心。普通列表靠留白和字重分组。只有需要独立滚动、遮挡下层或承载临时操作时才增加表面。先复用已有工具栏、Select、ActionMenu、弹窗和 .ui-btn。

## 文字与空间

| 用途 | CSS 变量 | 标准字号 |
|---|---|---|
| 标注、元信息 | --type-caption、--type-meta | 11、12 |
| 控件、正文 | --type-control、--type-body | 13、14 |
| 小标题、标题 | --type-subhead、--type-title | 16、18 |
| 分区、主标题 | --type-heading、--type-display | 22、28 |

字号单位为 CSS px。由 global.css 一次性处理用户缩放，组件不重复乘比例。旧 --text-* 是兼容入口。大屏远距文字、封面字样与装饰数字按其空间单独定标。长标题允许折行或省略，操作区不压缩。保持旧 WebView 自然换行，暂不为 text-wrap 放宽 CSS 检查。

间距采用 4 px 栅格。图文 4 或 8，行内 8 或 12，分组 16，页面 20 或 24。光学居中可微调 1–2。图标参加正常排版，热区可以大于图形，不覆盖相邻目标。

| 圆角变量 --radius- | detail | item | control | card | group | panel | sheet |
|---|---|---|---|---|---|---|---|
| CSS px | 4 | 8 | 9 | 12 | 16 | 18 | 24 |

公共表单维持 9 px 主题契约。内外圆角同心时外半径等于内半径加两边界间距，计入描边。例如 8 px 条目加 8 px 内边距用 16 px 菜单。圆形、胶囊和与原生窗体贴合的边角按几何形状处理。

## 表面与颜色

- 页面用 --base，相邻导航与内容共享画布。面板用 --panel，浮层用 --panel-raised。由最外层负责背景材质与裁切，内部列表保持透明。吸顶栏必须挡住滚动内容。
- 浮层复用 --overlay-shadow。浅色用近远两层阴影，深色靠抬高明度和细环分层。--line 用于分隔。浅色输入用 --control-inset。
- 主文、次文优先使用 --ink、--muted，不在容器整体叠透明度。品牌用 --theme-brand，强调底上的文字用 --theme-on-accent。删除和错误用 --theme-danger，警告用 --warning，完成用 --success，收藏用 --favorite。状态同时提供文字或图标。扩展主题保留原有覆盖入口。插画、二维码静区与视频底色独立检查。
- 实测明暗及玻璃主题在内容滚动、禁用、选中和无模糊时的可读性。普通文字目标对比度 4.5∶1，大字和功能图形 3∶1。

## 输入与动效

- 优先原生 button，显式 type。组合区域含交互子节点时避免嵌套按钮，保留键盘语义。Tab 可见，Escape 关闭并归还焦点，车机保留 data-focus 和方向导航。
- 悬停限定在 @media (hover: hover) and (pointer: fine)。键盘焦点、展开、选中和触摸按下独立生效。独立按钮可轻缩至 .97，整行以明度反馈。触屏优先预留 44 px，受限窗口和细长滑轨另测实际命中范围。
- 短反馈用 --ease-out，双向切换用 --ease-in-out，抽屉用 --ease-drawer。拖动直接跟手，越界阻尼，释放再过渡。弹层以触发位置为原点，退出期间停止接收操作，允许中途反转。减弱动效时去除位移和缩放。
- 验收时依次运行 pnpm typecheck、pnpm lint、pnpm check:css-compat、pnpm check:ui、pnpm check:car-engine 和 npm test。保留改前后同视口图片，核对手机、双向平板、桌面窄窗、小窗、托盘、车机。浏览器回放、旧引擎和真机分列记录。

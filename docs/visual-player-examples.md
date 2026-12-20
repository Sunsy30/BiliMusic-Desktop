# 0.6.3 播放搭配示例

在插件市场安装后，进入播放页的「自定义播放搭配」，选择预设并应用。恢复默认搭配不会卸载插件。

- [满船清梦](../plugins/desktop/bilimusic-examples.dream)使用当前行的时间轴驱动字色和缩放。歌词区域长按或滚动浏览时可以查看上下文。没有时间轴时保留全文。关闭动效后保留可读歌词。
- [银色随身听](../plugins/desktop/bilimusic-examples.pocket)支持 iOS、Android 和鸿蒙。中心键切换曲目与歌词，转动外环预览歌词，松手跳转。按 MENU 打开或退出当前播放队列，转动外环选择歌曲，按中心键确认，也可直接点选。左、右切歌，下方播放或暂停，右下角收藏。

两个示例均为声明式包。布局节点的以下可选 ID 用于复用宿主样式，不提供新权限。

|节点|用途|
|---|---|
|column · player.ambient|用 face、face_alt、ink、accent 设置舞台底色和月光，跟随播放时突出当前句。背景路径 fill-far、fill-mid、fill-near 提供三层景深，fill-accent-1 和 fill-accent-2 使用强调色，line- 前缀表示描线。|
|column · player.screen|以固定对比度显示曲目、歌词和进度。|
|stack · player.wheel|组合 player.accessory 的旋转进度组件、player.transport、player.queue 与 player.favorite。播放器仍负责鉴权和执行，转动预览只影响当前歌词页面。|

当根布局同时包含上述显示屏（含 player.lyrics）和转盘（含 player.queue）时，宿主在显示屏内呈现当前队列。队列内容不传给插件，预览只使用预览曲目。

通过插件 CLI 的 build 命令构建目录下的 manifest.json 及其引用文件。外部作者可替换曲线、配色、控件组合和时间轨道，发布前需使用自己的命名空间。

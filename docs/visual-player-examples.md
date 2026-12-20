# 0.6.3 播放搭配示例

在插件市场安装后，进入播放页的「自定义播放搭配」，选择预设并应用。恢复默认搭配不会卸载插件。

- [满船清梦](../plugins/desktop/bilimusic-examples.dream)使用当前行的时间轴驱动字色和缩放。歌词区域长按或滚动浏览时可以查看上下文。没有时间轴时保留全文。关闭动效后保留可读歌词。
- [银色随身听](../plugins/desktop/bilimusic-examples.pocket)支持 iOS、Android 和鸿蒙。中心键切换曲目与歌词，转动外环预览歌词，松手跳转。按 MENU 打开或退出当前播放队列，转动外环选择歌曲，按中心键确认，也可直接点选。左、右切歌，下方播放或暂停，右下角收藏。

## 在其他布局中复用

从 1.0.1 起，两个示例都在插件包内声明样式和交互。布局节点 ID 由作者命名。宿主不会根据名称选择外观。移除插件后，播放器恢复内置布局。

在完整布局文档中添加可选的 `presentation`。例如，给布局树中 ID 为 `display` 的容器添加圆角和渐变背景。

```json
{
  "presentation": {
    "rules": [
      {
        "node": "display",
        "part": "node",
        "set": {
          "border-radius": "9px",
          "background": "linear-gradient(140deg, #e5eef7, #fafcff)"
        }
      }
    ]
  }
}
```

规则可按节点或图形及其语义部件设置样式，使用 `minWidth` 和 `maxHeight` 适配视口。每个布局最多 96 条规则，每条最多 24 个属性。仅支持[契约](../scripts/plugins/contracts.mjs)列出的属性、函数和变量，不接受自定义选择器、脚本或远程资源。

[交互示例](../plugins/desktop/bilimusic-examples.pocket/layouts/player.json)中的 `presentation.navigation` 将显示槽位和输入区域关联起来。通过 `pages` 配置 track、lyrics、queue 的切换关系，`axis` 可选 rotate、horizontal、vertical。队列由宿主呈现，预览使用示例数据。确认播放需要 player.control 权限，插件拿不到队列内容。

使用包含本次布局契约的 CLI 运行 build，打包 manifest.json 及引用文件。发布自己的插件时请替换命名空间。

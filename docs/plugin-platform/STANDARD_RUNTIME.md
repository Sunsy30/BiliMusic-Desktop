# 标准页运行时

插件把逻辑入口与 UI 入口分别打包成单文件 ES 模块。逻辑入口仍使用 `@bilimusic/plugin-sdk`，UI 入口将 `@bilimusic/plugin-ui` 和所选框架打入同一文件。`uiEntry` 必须指向签名包内声明的 `code/*.js`。标准页由主窗口驱动，界面代码不会加载进主窗口。

```js
import {h} from 'preact'
import {preactView, components} from '@bilimusic/plugin-ui/preact'

const {Stack, Button, Text} = components
export default preactView(({state}) => h(Stack, {gap: 'small'},
  h(Text, {value: state.title}),
  h(Button, {label: '刷新', onPress: () => 'refresh'})
))
```

其他框架通过 `defineView((root, initial) => ({update, close}))` 挂载。`element('Text', {value: '标题'})` 创建节点，更新 `element.model` 修改数据。组合组件在插件侧展开，每次调用结束后只发送最终属性和结构变化。节点与事件定义由 `npm run plugins:contracts` 从组件表生成。

## 传输与回收

- 同一运行时的两个 QuickJS Context 共用 48 MiB 堆和执行时间限制。逻辑入口没有 DOM。只有 UI 包引入 Remote DOM polyfill，标准页没有 SDK 传输函数。
- 每个页面独立维护序号、基准修订和回调表。`open` 提交首棵树，`state` 推送业务数据，`event` 分发已校验的动作。每个分块携带 `batch`、`full`、`last`，最多 64 KiB。收到 `ack` 后再发下一块。单页最多 4,096 个节点，深度最多 32。
- 宿主在私有副本上验证结构、权限和动作归属，只有最后一块通过才提交给 `RemoteReceiver`。`resync` 使用宿主最后确认的序号重建，连续两次失败后允许手动重试。`close` 直接使订阅、动作和迟到的响应失效。
- `node --test tests/standard-tree.test.mjs` 回放单行更新、倒序、丢批、重试和回收。`npm run test:rust -- plugin_runtime::worker` 通过 esbuild 打包实际 Preact 入口，再交给 QuickJS 执行。

# R20 单次操作开发态时间线复跑说明

## 开发态控制台命令

仅在开发构建（`import.meta.env.DEV`）下由 `src/main.tsx` 动态导入 `src/services/operationTimelineConsole.ts`，正式版不会挂载任何界面或全局命令。默认关闭，关闭时不记录事件、不镜像原生调用。

在开发构建的控制台使用 `window.__bilimusicTimeline`：

```js
window.__bilimusicTimeline.help()
window.__bilimusicTimeline.enable()   // 显式开启采样
window.__bilimusicTimeline.enabled()
window.__bilimusicTimeline.local()    // 当前网页进程记录的时间线（最近 16 条）
window.__bilimusicTimeline.local(id)  // 按临时操作 ID 查看
await window.__bilimusicTimeline.snapshot(id) // 合并网页与原生事件，按事件 ID 去重后重算摘要
window.__bilimusicTimeline.clear()
window.__bilimusicTimeline.disable()  // 传 operation_timeline_set_enabled(false) 并清空
```

- 操作 ID 仅用于本地关联，不把歌曲 ID、账号 UID 等业务标识当会话。
- 关联只使用实际 `handle`、请求 ID、页面 `view`、`actionAt` 与原生会话标识；无法映射的边保留 `missing`/`missingEdges`，不猜测 `latest` 或 `active`。
- 网页与原生各自使用进程内时钟；跨进程只通过因果边连接，摘要分别给出 `clockDomains`，不相减不同时间原点。
- 字段白名单、有界内存、无上传；不记录正文、URL、路径、账号、凭据或原始错误。

## 定向 Node 测试

```bash
node --test tests/operation-timeline.test.mjs
node --test tests/operation-timeline-player.test.mjs
node --test tests/operation-timeline-pages.test.mjs
node --test tests/operation-timeline-storage.test.mjs
node --test tests/operation-timeline-samples.test.mjs
```

- `operation-timeline.test.mjs`：默认关闭、关闭零采样、`set_enabled(false)`、区间并集/父往返、显式关联、迟到事件、切号清空隔离、有界与隐私哨兵、原生快照合并去重重算、共享请求池与内容来源冷热路径。
- `operation-timeline-player.test.mjs`：桌面与移动播放进度必须通过已验证的请求/曲目/诊断/原生会话；同曲并发只记录胜出请求；切号清空隔离。
- `operation-timeline-pages.test.mjs`：标准页面与目录页必须实际渲染出内容和可交互控件后才记录；嵌入页面必须在揭示且视口有效后记录内容；页面销毁记录 `page-destroy`。
- `operation-timeline-storage.test.mjs`：真实 `ioHandlers` 存储/二进制路径的本地指标、超时/取消、无原始错误泄漏，以及网页本地事件与原生快照合并。
- `operation-timeline-samples.test.mjs`：通过生产入口生成页面/队列/存储各冷、热、负载九份固定响应样本，并写入被忽略的 `artifacts/operation-timeline-samples.json`。

## 九份样本

```bash
node --test tests/operation-timeline-samples.test.mjs
```

输出位置：`artifacts/operation-timeline-samples.json`（已被 `.gitignore` 忽略）。

- `fixedResponse`：Node 固定响应结果，分为 `page`、`queue`、`storage` 各 `cold`/`hot`/`load`。
- `device`：设备结果单独列出。当前交付环境无法运行已签名 Tauri 桌面/移动运行时，因此记录为 `not-run`，不与固定响应混写。
- 所有样本都经生产入口触发：`workspace views.open` + `StandardView`、`createContentRegistry` + `ContentDirectory.ensure`、`ioHandlers['storage.get']`，没有手写事件。

## 类型、格式与架构检查

```bash
pnpm exec tsc --noEmit -p tsconfig.json
pnpm run format:check
pnpm run lint
node --test tests/architecture-baseline.test.mjs tests/architecture-boundaries.test.mjs tests/architecture-guards.test.mjs
python3 scripts/release_changelog.py --check
```

## 已知残缺边与回退

- 标准页面打开路径的 `dispatch` 保留 `missing: "ipc-open-view"`：现有 IPC 没有独立的打开视图回包边，不能伪造为已有请求。
- 嵌入页面在主渲染进程只观测有效内容；原生侧由 `plugin_pages` 在用户发起页面请求时记录 `interactive`，两端的边按原生句柄关联。
- 网页与原生同义阶段（如 `page-visible`）可能各自生成不同事件 ID，摘要按事件保留，不合并为单一来源。
- 回退方式：删除本任务新增的 `src/services/operationTimeline.ts`、`src/services/operationTimelineConsole.ts` 及新增测试，还原 `src/main.tsx` 与其他 `src/` 改动即可回到 R19 行为；Rust 与 bindings 未由本任务修改。

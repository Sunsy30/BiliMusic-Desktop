# 自动检查和手动预览包

在 Actions 的 `desktop-build` 摘要里查看本次选中的测试和安装包。PR 按合并结果相对目标分支的变化判断。main 连续推送会取消上一轮自动检查，新一轮从最近一次成功的 main 推送开始比较，覆盖被取消的提交。不同 PR、夜间任务和手动任务互不取消。

## 自动检查

| 改动 | 默认检查 |
| --- | --- |
| Markdown 文档、变更条目 | 条目格式和路由回归 |
| 前端、样式、一般应用测试 | Linux 上的应用、插件、UI、标准版与大屏版构建和车机引擎检查 |
| 共享 Rust 逻辑 | 加跑 Linux 原生检查和车机 ARMv7 编译检查 |
| 插件工具和契约 | 加跑 Linux 原生检查和 Windows 应用测试 |
| Android、iOS 原生代码 | 加跑对应移动端预览包，Android Rust 和大屏配置变更还会检查 ARMv7 |
| macOS、Windows 专有 Rust 代码 | 加跑对应系统的原生检查，Windows 还跑应用测试 |
| 桌面专用打包配置 | 加跑目标平台检查和安装包 |
| 根依赖、共享构建配置、未知路径或无法取得差异 | 全量自动检查 |

同一批修改取并集。安全检查、插件校验、Swift 检查和发布脚本验证仍有各自的触发条件。变更条目在自动检查入口校验，单独修改条目不再启动发布脚本测试。需要查看待发布内容时可运行 `python3 scripts/release_changelog.py --pending`。

- 给 PR 添加 `ci:full` 会立即触发全量自动检查。保留标签时后续提交也跑全量，移除后从下一次提交恢复按需检查。
- 每天北京时间 02:23 调度夜间检查。与上次成功的夜间检查相比，main 提交未变时只运行范围判断。
- 全量自动检查覆盖原有自动任务，包括 macOS 原生测试、三端桌面安装包、Android 手机包与 iOS 自签包。涉及共享文件内的条件编译、平台桥接或签名前置改动时，建议合并前加标签验证。鸿蒙打包仍走原构建入口。

## 车机 ARMv7 检查

独立的 `armv7` 任务使用大屏配置，对宿主库执行 `cargo check --locked --lib --target armv7-linux-androideabi`，可发现 32 位类型和条件编译错误。该任务不启动 Gradle，也不打包 APK。链接和真机运行仍需通过大屏构建验证。

在 Linux x86_64 或 macOS 上安装 Android NDK 27.2.12479018、Clang 和 libclang 后，可在仓库根目录复现。

```sh
pnpm install --frozen-lockfile
rustup target add armv7-linux-androideabi
NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018" bash scripts/android-check-armv7.sh
```

## 手动构建

- `desktop-build` 的 `desktop_target` 默认 `all`，也可单选 `macos`、`windows`、`linux`。
- `android-build` 和 `ios-self-sign-build` 保留独立入口及原有构建号参数。Android 手动任务仍包含大屏双 ABI。
- 正式发布和手动发布工作流独立运行。自动检查不上传正式发布资产。

修改 [路由规则](../scripts/ci-build-scope.mjs) 时运行 `node --test tests/ci-build-scope.test.mjs`。对新增路径明确归类前，保留全量检查。

## 测试资源保护

应用测试使用 `pnpm test`。定位失败时先单独运行对应文件，例如：

```sh
pnpm run test:node tests/r33-window-layout-guard.test.mjs
pnpm run test:vitest tests/standard-dialog.test.ts
```

两个测试框架依次运行，各自最多并行 3 个测试文件。Node 测试入口的 V8 老生代上限为 768 MiB。独立监测线程每 50 ms 检查测试进程的常驻内存和运行时间，默认达到 1024 MiB 或 180 秒即终止该进程，输出文件名、进程号和原因。采样有延迟，RSS 不包含已换出内存和独立子进程，不能当作整机硬限制。Vitest 使用隔离的 fork 进程，关闭框架重试。

本地触发保护时，查看 `artifacts/test-guard/` 中的记录。同一测试文件未修改时，60 秒内再次启动会立即报错。修复测试后可以直接复验。普通断言失败不触发冷却。CI 不复用本地冷却记录。监测器回归测试通过单次子进程的 `BM_TEST_RSS_MB` 和 `BM_TEST_TIMEOUT_MS` 降低阈值，避免真实分配大量内存。

Node 断言失败时可能递归展开 React 节点。检查节点是否存在用 `assert.ok(root.querySelector(selector) !== null)`，比较焦点用 `assert.ok(document.activeElement === trigger)`。需要上下文时提供简短的字符串消息。运行 `node scripts/check-test-language.mjs` 检查常见节点查询、焦点属性和局部变量的直接比较。

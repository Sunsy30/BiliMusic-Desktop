# 平台默认值与回退演练

产品代码核对至 `37cfa355`，正式版放行仍按端判断。A 是桌面 HTML Audio，B 是同窗 Rust，B′ 是 Rust 与轻量主页面，C 是卸载实验。移动平台三种桌面实验均不适用。默认共用的列表、页面、图片、数据服务和消息优化在各端有相应入口时生效。桌面系统采集和原生输出不是其前提。真实设备没有新读数的端，不承诺节省多少 MiB。

|平台|默认、非默认与唯一所有者|已有证据和回退验证|逐端复测与放行前置|
|---|---|---|---|
|macOS|A 保留主窗，WK 托盘懒建、歌词和解锁按需。B 需 BILIMUSIC_RUST_AUDIO=1 且探测成功。B′ 另设 BILIMUSIC_TRAY_GRACE=30 或 120，仅关闭到托盘。C 不在正式入口|S2 产品测量，S6 强制 A/B 与 B′ 再显示、C 隔离重建。正常最小化、迷你、可见歌词不走卸载。短样不批准新默认|按 S0–S6 复跑主机、WebContent、GPU、Networking 足迹，Intel 和 Apple Silicon 分列。真睡眠、蓝牙、USB、Now Playing、独立续源与外接显示器待验|
|Windows|A，保留 HWND 和主页面。WebView2 默认无额外调整，BILIMUSIC_WEBVIEW2=visible 或 low 仅实验。B 需构建特性 `endpoint-lab` 和 `BILIMUSIC_RUST_AUDIO=1`|策略与接口片段检查，缺 LOW 能力只用可见性，唤回前 NORMAL。固定端点失联、网页在播拒绝改设为故障注入|x64 和 ARM64 用同一合成 WAV，WPR 取整组私有工作集、提交、硬缺页。OBS 与 OOPS 分别绑定进程，隐藏、恢复、二启和换端点后检查非零样本及绑定。另验 SMTC、睡眠与虚拟声卡|
|Linux|A，原生托盘，缺托盘最小化，支持时接 GIO 压力。BILIMUSIC_WEBKIT_CACHE 留空，viewer/browser 只对照。B 需构建特性 `endpoint-lab` 和 `BILIMUSIC_RUST_AUDIO=1`|仅契约。已持有的 ALSA 端点不二次打开探活。独占切源失败保位，可能短暂停顿。未验证实体设备|Mint/Ubuntu × deb/AppImage，分别记录 WebKitGTK、GStreamer 插件、Range、同源 WAV/AAC/分片 MP4 解码和实际输出。X11/Wayland 下测穿透、退出和无托盘，核实 PipeWire、PulseAudio 到 ALSA 的真实链路、拔出及 MPRIS，取 PSS|
|Android 手机、平板|ExoPlayer 与服务保留，Activity 按实例解绑，通知图和更新分块受限|JVM、契约与构建记录，不代表服务未被系统终止。保留通知和当前图，不杀共享渲染进程|分别在手机、平板实测 JS 挂起、最后可见 Activity 离开、旋转和多窗。比较压力前后 dumpsys meminfo 与渲染器 PSS，核对锁屏、焦点、通知、小组件、歌词和更新中断|
|车机、TV|同一 Android 服务。大屏限制预取，方向键和虚拟化在呈现层|Chromium 1280×720 与契约。内存提示不能代表物理限制。可退标准预取|独立包用 Android 9/WebView 66、10/74 及 ARMv7/ARM64，记录 dumpsys webviewupdate。万项末尾定位、全选、拖动取消、遥控焦点、断网、低空间下载和服务重建，不实际安装更新|
|iOS、iPadOS|原生音频会话继续，ImageIO 下采样，WK 文档按账号和代次接回|Swift 下采样、模拟器相对趋势及原生时钟推进。未测硬件。撤回激进回收仍只从最新快照恢复|两种尺寸各验锁屏、分屏、中断、AirPlay、内存告警、WK 内容进程退出和服务终止。分别记录模拟器宿主与真机物理足迹，手动暂停不得自启|
|HarmonyOS|原生播放器及 AVSession 持有播放。4 MiB 接收限制，一个在途加最后一个待发|契约和静态检查，不承诺 PSS。回退合并仍须释放 PixelMap|真机构建记录 API、PSS、后台长时任务和蓝牙。阻塞元数据写入后连发、失败重试、压力与歌词重开，旧回调不得复活|

## 回退顺序和边界

- 回收异常先关闭实验并恢复完整窗口。取消 TRAY_GRACE、WEBVIEW2、WEBKIT_CACHE 对应的 BILIMUSIC 环境变量。C 无线上开关。退出前保留用户暂停和定时意图，既有共享服务不重复写入。
- 固定端点缺失时先暂停保位，不自动外放。由用户确认切回跟随系统，于安全会话边界退出 B，清除 BILIMUSIC_RUST_AUDIO 或设 BILIMUSIC_HTML_AUDIO=1 后重新启动。Windows/Linux 正式构建不附加 endpoint-lab。不要把正在输出的同一会话从 A 直接叠到 B。
- 桌面 B 的取流、解码、伸缩与消费时钟归 Rust，设备回调不做锁等待、I/O 或 IPC。移动端保留系统后台和媒体键，三端共享队列、统计、确认及路由契约。界面只投影已确认事实。旧文档、旧会话、过期授权不能重新提交。无需新增插件能力。
- 除列出的配置和实验外，逐项回退指代码回退，不表示存在用户开关。优先按依赖逆序撤回候选，保留数据库和离线文件。升级降级只在合成副本上验证。已验证旧格式接收、重复提交、显式暂停和事务回滚，未验证每个旧安装包物理覆盖。
- 仅在旧对端退出支持且匿名兼容夹具完成迁移验证后，才清理旧版整包发送、旧进度版本解读和恢复桥。R63、R90、R98 样例可在保留复现脚本后归档。WebView2 和 WK 的系统差异、移动后台服务、网页回退、插件授权及源格式降级不能当过渡层删除。

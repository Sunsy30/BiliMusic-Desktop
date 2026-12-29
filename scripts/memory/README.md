# #394 可复现基线

在独立干净 worktree、独立系统测试用户中运行。关闭调试器和其他实验，接电并固定缩放、工作区、缓存和相同窗口位置。构建脚本临时插入受 stdin 控制的探针并还原源码，必须使用隔离标识，禁止签名分发。先保存不带探针的生产构建。A/B 各自重新构建，不传 --reuse。仅在相同前端重复编译时使用该选项。

```sh
out=$(mktemp -d)
sh scripts/memory/signal.sh "$out"
python3 scripts/memory/build.py "$out/A"
python3 scripts/memory/windows.py "$out/A" "$out/windows.jsonl" 50 155
python3 scripts/memory/daily.py "$out/A" "$out/day.jsonl" "$out/quiet.m4a"
python3 scripts/memory/workers.py "$out/A" "$(git rev-parse HEAD)" > "$out/workers.json"
pnpm run test:node tests/native-contract.test.mjs tests/ohos-queue.test.mjs tests/shuffle-native.test.mjs
```

windows 每轮面板两开、启用歌词、锁定、DOM 解锁、关闭。冷开延迟取每进程首轮。窗口字段为可见、穿透、句柄、物理尺寸、缩放和遮挡位。live 用 WK 弱引用序号，不以窗口表代替存活。leases 是账本条目和占用字节。每个 PID/启动时间记录角色、物理足迹字节和 CPU ticks，未归属进程、共享表面另查。daily 使用 HTML Audio 本地静音 AAC，记录媒体时钟与 waiting，不代表硬件欠载。workers 只算激活进程。

同一镜像分别跑两组原版和交错 AB/BA 五对以上，每 5 秒及操作点采样。稳定段先取中位数，逐对相减，至少 80% 同向且中位数超过 AA 绝对差中位数。操作至少 30 次。原始样本只保留在本机，分享时删除 PID、路径及设备标识。

共用 tests/fixtures。native-playback 的引擎、序列及来源版本由 TS 重放，Swift 验证字段。native-occurrences 重复媒体按 slot 前进，Swift 还验证倒退。shuffle 72 步由共享 TS、Swift 和 Android JVM 测试读取，鸿蒙通过 ETS 转译验证队列集成。编译和设备播放分开记录。

移动端在干净模拟器导入相同 quiet.m4a，前台确认进度，退后台 30 秒，恢复、暂停、重开，核对会话及队列推进。Android 用 adb shell dumpsys meminfo 包名 与 dumpsys webviewupdate，单独记录子进程 PSS。大屏使用独立包重复并核对方向键。iOS 用 xcrun simctl 与 Instruments 分开记录宿主、内容和 GPU 足迹。鸿蒙用 hidumper --mem，记录 AVSession 和在途任务。Windows 用进程树私有工作集与提交量，Linux 汇总对应 smaps_rollup 的 Pss。不得在用户数据目录运行导入或回放。

## 辅助入口

构建后运行 `node scripts/memory/roles.mjs dist "$out"`。用 dist-large-screen 单独测大屏。Playwright 拦截为本地产物，按文件去重，不含压缩和磁盘缓存收益。核对辅助页没有 App、playerStore、host 业务块，主题与账号失效监听保留。恢复模式优先于主业务，辅助页不装配主启动服务。主窗继续持有桌面音频。

## 资源所有者

标准页、私有图片只在装配插件宿主的主视图（普通或大屏）持有，各沿用 64 MiB。托盘、解锁、歌词和插件歌词由同一 Rust 构造入口标记，分配为零，不复制私有句柄。共享绘制仍由 drawing_budget_lease 按窗口聚合，桌面 64、其他端 32 MiB，代次来自构造器，不能用上代的首包或销毁回调抵消新租约。视图本地账本记录同一份绘制，不能再累加到宿主总额。弹幕和转场用主视图本地余量，逐帧不跨桥。引擎表面、音频缓冲和普通 URL 图片单列实测。销毁释放与隐藏不同，隐藏保留仍显示或有消费者的内容；压力事件逐出闲置资源图与弹幕精灵，保留在播、输入和页面历史。

## 最后一个内容窗口预检

Mac 生产前端构建后，在 src-tauri 执行 `cargo build --locked --release --features tauri/custom-protocol --example m17_shell`。回仓库根目录执行 `python3 scripts/memory/shell.py src-tauri/target/release/examples/m17_shell "$out/shell.jsonl"`。空壳使用独立标识、独立事件循环和只提供静态空白 HTML 的本地协议。每轮等待真实文档完成，避免 about:blank 未创建内容进程。只拦截无退出码的最后窗口关闭，不拦截显式退出。每轮创建两次请求应只新增一个窗口，销毁后弱引用计数归零。检查第 1、26、50 轮真实二次启动。Dock 与托盘菜单实点、Spaces 切换、锁屏、换屏及内存压力另验。正式主窗、退出拦截和 testbed 保持原样。

交错首开和热开分别运行 `python3 scripts/memory/latency.py "$out/A" "$out/B" "$out/latency"`。每次等主窗加载完成，留 1 秒初始化，再测到原生可见且页面至少有一个可点击操作。使用同一台机器重复 30 对，单独报告首次创建和已保留窗口的重新显示。

窗口销毁过程中，Tauri 可能仍列出已失去 AppKit 句柄的条目。探针在 retiring 标明本次无法取样的窗口，保留已登记的弱引用。不可将缺失读数算作释放。只在 retiring 为空、辅助窗口弱引用和租约都归零后判断回收。若系统已锁屏，单独记录遮挡位，不能将原生 show 返回时间当成可见恢复时间。

有在播快照时用 control.py A B quiet.m4a 新目录交错 30 对，到原生可见且有启用的暂停按钮为止。第 1 对另点暂停与继续，等待状态反映实际指令。mac.subscriptions 读取锁定版本 Tauri 的页面事件表，仅用于隔离构建。原生监听登记须另行核对，不能把消失的文档当作已解绑。

文档身份由 Rust 在页面加载完成时分配，原生窗口代次只描述容器。导航开始、文档根替换、非缓存退出及 Apple 内容进程终止都会归还旧租约。主窗和大屏使用相同回调。插件歌词先通过授权注册锁，再匹配文档。旧文档的首次申请、调整、清理均不能接管新文档。页面订阅只观察 document 的直接子节点，绘制不新增逐帧 IPC。

## R101 限制长列表定位和浏览时同时加载的行数。

关联收藏夹按 bvid、分 P 按曲目 id 派发 locate-row。双列搜索按视觉行测量，选中和展开仍由外层按内容标识持有。分页按钮位于最后一个占位符之后。可变宽封面目录另行处理，不能套单列行高。对照真实 LinkedFolderView，向现有 UI 夹具注入 2500 或 10000 条，分别在倒数第二首和首项检查目标可见性、行数和预览节点。生产样式用普通版与大屏版各自的 dist。


## R71 减少页面切换和侧滑返回时占用的资源。

历史项只存选择、搜索、滚动、展开和分区等状态以及只读画面描述。普通标签由 React Activity 断开效果和订阅，保留尚未提交的编辑状态。覆盖动画结束后暂停主内容区，不动媒体或队列。手势开始时才挂入 inert 容器，完成和取消均清空。预览不是业务恢复源。


## R72 整理曲目时按视口挂载，保留跨屏拖动和键盘操作

整理只改变逻辑顺序，草稿仍持有完整 expected，拖动借用原行和指针捕获，额外固定一个键，结束即释放。键盘移动由手柄处理。卡片按容器分行，行内仍可折行。回归需同时看首帧、移动到边缘、取消和保存后实际顺序。未提供手工排序的来源沿用选择与播放。


## R68 按需选择列表封面并限制大图解码峰值

Artwork 通过懒加载 sizes 和 srcSet 选择 160/320（QQ 150/300），使用已知格式且没有签名参数的地址。失败重试原图，编辑器持久化、通知和在播来源保持原值。标准插件图片按 Rust 的 512 / 640 上界先占 R100 解码额度，成功按 Blob 与实际 RGBA 调整。同一额度域内有解码尚未结算时，后到任务保留原工作位并计入 Blob，最多等待两秒，仅在结算或释放时重试预留，仍超限则拒绝。同键共用，闲置至多五秒。辅助文档不另开私有图片额度。Rust 本地图片沿用两路阻塞工作位，大图按源像素、原图和工作区估算，仅超过 32 MiB 的任务之间互斥。顺序 RGB JPEG 用缩放 IDCT，其余格式沿用 image 解码；先执行原有尺寸及字节限制。检查 local_music、artwork-queue、web-memory-budget 和 artwork-thumbnail。


Android 解码器随 cdylib 一起交付。两版最低 API 26，使用 [API 23 起支持的 Android packed relocations](https://android.googlesource.com/platform/bionic/+/master/android-changes-for-ndk-developers.md#relative-relocations-relr)，避免引入要求更高版本的 RELR。用 NDK llvm-readelf -d 核对 ANDROID_RELA 或 ANDROID_REL，复查工作流的 APK 库大小断言。需要回退时一并回退解码器依赖与链接参数。

## R69 补充高分屏歌词背景与特效图层的配对实验

在 R60 生产测量构建运行 python3 scripts/memory/surfaces.py "$out/B" "$out/layers.jsonl"。保持窗口可见，逐个比较背景层复用、全屏合成提示、画布像素、过渡面归还与遮挡停绘。每项先 AA 再 AB，各五对，交错顺序。脚本断言帧数、正文 CSS 尺寸、表面数、遮挡绘制及退出。输出物理足迹、实际位图尺寸、透明度、帧间隔与移除后 120 秒数据。合成表面只用于定位，不代表 GPU 实际分配；产品视觉、同步或整组收益尚未确认时保持原策略。

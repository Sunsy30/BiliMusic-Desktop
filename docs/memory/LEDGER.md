# #394 逐项验收表

原版 `baad2968`，产品代码审计截点 `37cfa355`。R97 以本次文档 PR 追溯，其他项列出各自主线合入点。每一项由对应能力维护方负责，回退栏为操作方案。只有另有试验记录时才算执行过回退。默认表示在适用端的原有入口可用，保护表示门禁生效，实验结果不计入默认收益。没有本端实现的项目不适用。实测、夹具与平台缺口见同目录放行说明。

按主决策互斥统计，46 项包括默认 24 项、默认与实验并存 1 项（R91）、实验 13 项、保护 2 项、工具 2 项、未采用 3 项（R98、R69、R95）和审计 1 项。未采用项仅保留实验或结论。合入数量不代表全端放行。

|阶段|候选|PR / 位置|决策|唯一归属和实施范围|验证及限制|回退|
|---|---|---|---|---|---|---|
|M17|R60|[#399](https://github.com/licpp/BiliMusic-Desktop/pull/399) 合入 `451c97ec`|工具|R60 测量入口，按端采整组或 PSS|Mac 空壳与窗口实测，旧引擎和长期矩阵未齐|仅测量构建，剔除探针|
|M17|R100|[#402](https://github.com/licpp/BiliMusic-Desktop/pull/402) 合入 `f4aa481b`|默认|Rust 资源预算，平台上传压力，文档代次隔离|非零绘制与旧首包注入，真机压力待验|保留硬上限，退压力策略|
|M17|R63|[#400](https://github.com/licpp/BiliMusic-Desktop/pull/400) 合入 `c0f0502e`|实验|进程内解码与消费原型，为 M20 选型|离线帧与缓冲，未替换引擎|独立样例可移除|
|M17|R64|[#401](https://github.com/licpp/BiliMusic-Desktop/pull/401) 合入 `f1b461fa`|默认|前端按窗口角色分入口|辅助入口文件 15→2，主入口请求增加需观察|还原入口映射|
|M17|R65|[#403](https://github.com/licpp/BiliMusic-Desktop/pull/403) 合入 `91d411f6`|默认|桌面托盘控制器懒建，代次重开|Mac 50 轮和销毁重开，首次操作变慢|恢复常驻托盘页|
|M17|R66|[#404](https://github.com/licpp/BiliMusic-Desktop/pull/404) 合入 `e02ef670`|默认|歌词窗按需创建解锁页，失联取消穿透|Mac 握手与故障回放，跨桌面待验|保留失效解锁，恢复常驻控件|
|M17|R98|[#405](https://github.com/licpp/BiliMusic-Desktop/pull/405) 合入 `c0a06b3f`|未采用|AppKit 原生控件实验|配对少 31.49 MiB，焦点、辅助功能及主题未达标|继续 R66|
|M17|R90|[#406](https://github.com/licpp/BiliMusic-Desktop/pull/406) 合入 `a75b9ca0`|实验|Mac 最后视图空壳|50 轮恢复，空壳不能证明正式播放可靠|移除样例，保留主窗|
|M18|R101|[#409](https://github.com/licpp/BiliMusic-Desktop/pull/409) 合入 `b99a966f`|默认|列表层按视口挂载和定位|万项目标 17 行，分 P 选择跨行与换号回放|恢复原挂载策略，保留选择隔离|
|M18|R71|[#410](https://github.com/licpp/BiliMusic-Desktop/pull/410) 合入 `7ee177c8`|默认|页面历史保留恢复数据，手势只复制可见区|十层三轮组件与 UP 返回，真实分屏反向手势待验|恢复旧保活，保留未存草稿保护|
|M18|R72|[#411](https://github.com/licpp/BiliMusic-Desktop/pull/411) 合入 `01b203f0`|默认|整理层完整顺序与可见行分开|万项拖动上界 28，间隙、首尾回放|恢复原整理，按稳定键保存|
|M18|R68|[#412](https://github.com/licpp/BiliMusic-Desktop/pull/412) 合入 `c4d0f995`|默认|Artwork 选源，Rust 解码前预留与回收|大 JPEG 峰值下降，PNG 耗时上升，300 图压力待验|恢复原缩放，保留授权和硬预算|
|M18|R69|[#413](https://github.com/licpp/BiliMusic-Desktop/pull/413) 合入 `b190d18f`|未采用|呈现端图层、视频和壁纸实验|单对噪声高，画质和帧预算未充分核验|保留原合成和物理像素|
|M19|R75|[#414](https://github.com/licpp/BiliMusic-Desktop/pull/414) 合入 `1984d838`|默认|队列仓储分离结构与进度版本|反向定位、冲突一次重放、断电事务夹具|配合 R78 恢复旧读写，保留数据库|
|M19|R76|[#415](https://github.com/licpp/BiliMusic-Desktop/pull/415) 合入 `b7a906ee`|默认|统计仓储按逻辑会话幂等入账|重复区间、显式拖动、倍速与跨日夹具|保留水位，禁止重放补报|
|M19|R77|[#416](https://github.com/licpp/BiliMusic-Desktop/pull/416) 合入 `23e149e0`|默认|媒体代理按确认所有者保活|暂停后临时路由、候选、撤权回放|停预热，先保当前路由|
|M19|R78|[#417](https://github.com/licpp/BiliMusic-Desktop/pull/417) 合入 `d64f8992`|默认|播放服务准备与确认分离|解析中暂停、失败牌组、迟到与续源回放|与 R75 同期回退，不双写|
|M19|R74|[#418](https://github.com/licpp/BiliMusic-Desktop/pull/418) 合入 `fa8910db`|默认|原生队列按版本分页，页面按序重建|两组 5000 条与断档，旧对端全量；设备 PSS 待测|恢复全量协议，保留空数组语义|
|M19|R73|[#419](https://github.com/licpp/BiliMusic-Desktop/pull/419) 合入 `c9961d31`|默认|歌词发布器分离内容与时钟|6000 行、暂停重连和样式竞态夹具|旧协议整包，停止新订阅|
|M20|R80|[#420](https://github.com/licpp/BiliMusic-Desktop/pull/420) 合入 `2442dcbe`|实验 B|Rust 持有解码、缓冲与消费时钟|Mac 真设备短样、阻塞取消；公网长稳未验|会话结束后回 A|
|M20|R81|[#421](https://github.com/licpp/BiliMusic-Desktop/pull/421) 合入 `5e0cb3ad`|实验 B|共享源交换、保调与分析|定位交换竞争、初始偏好；全格式待验|不支持的会话起播前选 A|
|M20|R83|[#422](https://github.com/licpp/BiliMusic-Desktop/pull/422) 合入 `b8cea225`|实验 B|可信服务独占推进、定时与单次入账|页面失联、播完暂停、离线策略回放|先退出接管会话，再回 A|
|M20|R85|[#423](https://github.com/licpp/BiliMusic-Desktop/pull/423) 合入 `b25efadf`|实验 B|服务按连接代次恢复可见队列|旧 owner、尾删、空页和重排注入|保留旧快照兼容|
|M20|R84|[#424](https://github.com/licpp/BiliMusic-Desktop/pull/424) 合入 `71d31762`|实验 B|可信控制和歌词订阅|页面断联、旧绑定与偏移注入，系统键待分端|先结束订阅再回 A|
|M20|R92|[#425](https://github.com/licpp/BiliMusic-Desktop/pull/425) 合入 `5fdc6a49`|实验 B|Mac 端点与 Now Playing 适配|睡眠定时、退避回放，蓝牙与 USB 待验|回 A，失联先保位|
|M21|R86|[#426](https://github.com/licpp/BiliMusic-Desktop/pull/426) 合入 `aebbc876`|默认|Android 原生压力、实例解绑、更新分块|生命周期与写入故障夹具，后台真机待验|退闲置回收，保留签名校验|
|M21|R88|[#427](https://github.com/licpp/BiliMusic-Desktop/pull/427) 合入 `d8ebdd8a`|默认|iOS ImageIO 与内容进程重接|Swift 输出 512×256，WK 终止和 AirPlay 待验|恢复旧封面策略，不主动起播|
|M21|R89|[#428](https://github.com/licpp/BiliMusic-Desktop/pull/428) 合入 `0f58f1b2`|默认|鸿蒙原生压力、PixelMap 与 AVSession 合并|4 MiB 接收、单在途和最新待发契约，真机待验|退合并，保留资源释放|
|M21|R87|[#429](https://github.com/licpp/BiliMusic-Desktop/pull/429) 合入 `c821c429`|默认|车机与 TV 降预取并复用 Android 生命周期|大屏焦点、长列表夹具，旧 WebView 硬件待验|恢复标准预取上限|
|M21|R99|[#430](https://github.com/licpp/BiliMusic-Desktop/pull/430) 合入 `13ddd4b6`|保护|主页面交接资格和最少恢复状态|草稿、任务、下载与授权阻断回放|禁止交接，保留完整页面|
|M21|R94|[#431](https://github.com/licpp/BiliMusic-Desktop/pull/431) 合入 `7481aaa9`|实验 B′|托盘宽限后轻量保留|Mac 两轮，节点 427→286，恢复峰值上升|取消宽限实验回 B|
|M21|R96|[#432](https://github.com/licpp/BiliMusic-Desktop/pull/432) 合入 `f7845b43`|保护|文档代次和首次启动守卫|旧文档、认证、主动暂停回放，进程故障待验|关闭回收，保持首次判断|
|M21|R95|[#433](https://github.com/licpp/BiliMusic-Desktop/pull/433) 合入 `df178978`|未采用|隔离壳销毁及单次重建 C|Mac 短样，窗口身份丢失且重建慢|不提供生产卸载入口|
|M22|R102|[#434](https://github.com/licpp/BiliMusic-Desktop/pull/434) 合入 `7d541819`|默认|下载仓储按归属查询，前端按页读|冷库合成 50→1，设备 IPC 待验|恢复按列表加载，保留下载文件|
|M22|R103|[#435](https://github.com/licpp/BiliMusic-Desktop/pull/435) 合入 `1050ef8b`|默认|M4A 写标器流式复制及安全发布|94 MiB、校验与回滚，分片等走回退|回原写标器，失败保留音频|
|M22|R104|[#436](https://github.com/licpp/BiliMusic-Desktop/pull/436) 合入 `64972660`|默认|同步事务校验完整等价并缩短文档生命周期|3000 首阶段峰值下降，30 秒足迹反升|恢复完整合并，保留冲突与认证|
|M22|R61|[#437](https://github.com/licpp/BiliMusic-Desktop/pull/437) 合入 `d743c0e4`|实验|Windows 宿主 HWND 与 WASAPI 原型|交叉检查，OBS/OOPS 未验|移除实验壳|
|M22|R67|[#438](https://github.com/licpp/BiliMusic-Desktop/pull/438) 合入 `73bad1c9`|实验|WebView2 可见性和 LOW 能力探测|策略与接口片段，工作集和恢复待验|清除实验，恢复 NORMAL|
|M22|R82|[#439](https://github.com/licpp/BiliMusic-Desktop/pull/439) 合入 `4e19f864`|实验 B|Windows 端点选择复用输出服务|固定设备竞态回放，SMTC 与拔插待验|停止固定会话，明确选跟随系统再回 A|
|M22|R62|[#440](https://github.com/licpp/BiliMusic-Desktop/pull/440) 合入 `70b97efa`|工具|Linux 发行包分层诊断|合成 WAV、AAC、分片输入，未归因 Mint 无声|仅诊断，保留原播放|
|M22|R91|[#441](https://github.com/licpp/BiliMusic-Desktop/pull/441) 合入 `5efec94a`|默认及实验|Linux 原生托盘、GIO 压力，缓存策略另试|策略检查，X11/Wayland 待验|去缓存实验，无托盘时最小化|
|M22|R93|[#442](https://github.com/licpp/BiliMusic-Desktop/pull/442) 合入 `f844f244`|实验 B|Linux CPAL 复用，独占流避免自探测|忙碌与拔出回放，ALSA、兼容层和 MPRIS 待验|释放独占端点后明确回 A|
|M23|R105|[#443](https://github.com/licpp/BiliMusic-Desktop/pull/443) 合入 `9c5d6e1a`|默认|备份服务在安全快照后再展开大文档|4 万首合并覆盖、空间故障，移动端文件桥待验|回单次解析，不改变备份格式|
|M23|R70|[#444](https://github.com/licpp/BiliMusic-Desktop/pull/444) 合入 `cb145ed5`|默认|识别域共享本版索引，按首字符展开|完整词库对照，低端机首匹配待验|恢复预建，不清缓存|
|M23|R79|[#445](https://github.com/licpp/BiliMusic-Desktop/pull/445) 合入 `37cfa355`|默认|媒体代理块内共享不可变片段|CDN 单读与三读、尾区和续传，公网待验|恢复旧复制，保留路由资格|
|M23|R97|[#446](https://github.com/licpp/BiliMusic-Desktop/pull/446) 本文档|审计|发布负责人按端放行，汇总 S0–S8|逐项可追溯，候选复验不代替合入后结果|仅文档，无运行时开关|

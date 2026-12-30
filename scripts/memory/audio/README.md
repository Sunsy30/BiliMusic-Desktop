# 独立输出选型，限 Mac 实验

用上级 signal.sh 生成 long.mp4 后执行 cargo test --locked 和 cargo run --release --locked -- /path/to/long.mp4。追加 --output 才向默认设备发一秒低幅校准信号。只接受本地产出的固定 48 kHz AAC 分片，读原始 MP4 而非 WebKit 的 HLS 适配 URL。复用生产 SIDX，两个本地范围读不代表网络请求。

Mac ARM64 的 30 次新进程（文件缓存未清）90% 目标 6480 秒，98,574 字节，目标帧解码 P50/P95 1.061/1.336 ms。接着解码开头为 76/103 µs。单次设备 ID 反查成功，输出 48,000 帧，时间戳最大偏差 4 µs。0.75/1/1.5/2 倍保调测得 439.99–440.01 Hz。只测单声道处理后双声道输出，未检验听感、网络、连续切段和外设。

暂选 Symphonia (MPL-2.0) + CPAL (Apache-2.0) + Signalsmith Stretch (MIT，含 C++ 编译依赖)。实验可执行文件约 1.7 MiB，独立 Cargo 包，产品增量为零。当前校准样本未发现需要切换 libmpv 的缺口。上线前另核验许可清单、流式保调、设备切换和格式矩阵。禁止接管正式播放器。

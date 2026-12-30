# R98 · AppKit 条件实验

仅在 Mac 独立测试用户复跑。先构建 darwin 生产 dist，再从仓库根执行下列命令。临时目录无需签名。仅测 AppKit 外壳、相同歌词 WebView 与额外 64 × 28 控件。禁止把这组占用和 Tauri 整组数据相加。

```sh
out=$(mktemp -d)
cp scripts/memory/unlock/compare.py "$out/"
clang -fobjc-arc -framework WebKit -framework Cocoa scripts/memory/unlock/Unlock.m -o "$out/unlock"
PYTHONPATH=scripts/memory python3 "$out/compare.py" >"$out/pairs.jsonl"
```

NSPanel 沿用不抢焦点策略。performClick 和 AX 属性只验证程序化动作和控件属性，不替代真实命中、键盘和辅助功能。无法成为键窗口且未接入图标主题，在这两个约束解决前保留按需 WebView。实验代码不进入产品包。

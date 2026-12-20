# 默认区域加入转盘示例（`example-author-b.turntable-accessory`）

样例作者 B（虚构占位身份，仅用于 R47 示例，不冒充实人或已发布作者）。

本工程演示“不改默认播放页其余结构，向公开区域加入一只真正可用的转盘”。
布局以 `builtin/player@1` 为基底，只替换公开区域 `player.accessory`（保留
区域 ID，并在其中引用本包小组件）。小组件 `turntable` 声明了旋转与横向拖动
手势，绑定公开动作 `player.setVolume`，并声明 `player.control` 权限；宿主在
渲染时复用现有的受控转盘/手势控件与播放会话，从当前播放会话读取音量，把
手势经授权会话提交为音量命令；预览与真实播放隔离，不直接取得播放器对象。
卸载插件或清除该区域绑定后，默认布局的其他内容保持不变。

## 文件

- `src/layouts/player.ts`：基于 `builtin/player@1` 的单层派生布局，只调整
  `player.accessory`。
- `src/widgets/turntable.ts`：转盘小组件源；包含 15 个公开外观参数、旋转
  `dial` 与横向 `volume-slider` 手势。
- `src/presets/player.ts`：把本工程布局与 `player.accessory` 小组件绑定成
  一个可一键选择的预设；应用预设后转盘挂载在默认播放页的附件区。
- `layouts/player.json`、`widgets/turntable.json`、`presets/player.json`：
  Vite 触发器生成的包内 JSON。
- `manifest.json`：清单 `minAppVersion: "0.6.3"`、`hostApiVersion: 2`，权限
  仅声明 `player.control`，不依赖其他作者或插件。

## 未发布的本地 SDK

`@bilimusic/plugin-sdk` 与 `@bilimusic/plugin-tools` 尚未发布到 npm，本工程的
`package.json` 使用仓库本地包路径：

```json
"@bilimusic/plugin-sdk": "file:../../../packages/plugin-sdk",
"@bilimusic/plugin-tools": "file:../../../packages/plugin-tools"
```

不会修改根依赖、工作区清单或锁文件。先在仓库根构建本地包
（`pnpm run build:plugin-sdk`、`pnpm run build:plugin-tools`），或改成
本地 tarball 安装：

```sh
npm install --ignore-scripts \
  file:<本地 tarball 目录>/bilimusic-plugin-sdk-<version>.tgz \
  file:<本地 tarball 目录>/bilimusic-plugin-tools-<version>.tgz
```

## 构建、校验与预览

在示例目录执行：

```sh
npm install --ignore-scripts
npm run generate
npm run validate
npm run preview
npm run build
```

`build` 生成 `.bilimusic/build/example-author-b.turntable-accessory-1.0.0.bmplugin`。
本地安装后选择预设“默认播放页 + 转盘”，或手动把 `player.accessory` 绑定到
`example-author-b.turntable-accessory/widgets/turntable`，即可看到转盘并可用
旋转、拖动或键盘/滑杆调节预览中的本地音量。预览服务器只绑定 `127.0.0.1`，
按 Ctrl+C 结束；本示例不发布到 npm 或市场。

版本要求：派生内置布局引用要求宿主最低版本 `0.6.3`；旧完整布局和未使用
内置引用的作者无需迁移。

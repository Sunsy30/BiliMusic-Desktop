# 鸿蒙主题跟随系统

## 现象

系统处于深色模式、应用内 设置 → 我的 → 外观 → 主题 选择「跟随系统」时，界面仍按浅色渲染；手动选择「深色」可以正常变深，再切回「跟随系统」立刻回到浅色。

## 原因

- 前端的系统主题判定在共用服务 `src/services/theme.ts`（首屏由 `public/boot.js` 提前解析）中，依赖 CSS 媒体查询 `prefers-color-scheme: dark`。
- 鸿蒙端页面运行在 ArkWeb 中。宿主通过 `@ohos-rs/ability` 的 `WebHost` 创建 `Web` 组件，没有调用 `darkMode(WebDarkMode.Auto)`；ArkWeb 的深色模式默认关闭，此时 `prefers-color-scheme` 始终按浅色回答，系统切换深浅色也不会派发媒体查询变更事件。
- `theme.ts` 原先只有 Android 走原生主题桥接（`usesNativeSystemTheme = isAndroid`）。鸿蒙沿用媒体查询：查询有结果（不是 `not all`），因此「跟随系统」选项显示出来，但解析结果永远是浅色。

## 方案

不改动社区宿主，由鸿蒙播放器插件把系统的颜色模式作为唯一来源，通过已有 IPC 链路交给前端：

1. `PlayerPlugin` 在构造时读取 `UIAbilityContext.config.colorMode`（`ConfigurationConstant.ColorMode`：`COLOR_MODE_DARK = 0`、`COLOR_MODE_LIGHT = 1`）。
2. `EntryAbility.onConfigurationUpdate(newConfig)` 先调用基类的环境回调，再把配置交给 `PlayerPlugin.onConfigurationUpdate`；颜色模式变化时只发布一次 `{theme}`。
3. 插件 `control` 新增 `action: 'systemTheme'` 查询接口，返回当前 `{theme}`。
4. 变化事件经 napi `bilimusicOhosSystemTheme` → Rust `publish_system_theme` → 前端 `plugin:ohos-player|observe_system_theme` 的 Tauri Channel 到达 `theme.ts`。使用 Channel 而不是 `addPluginListener`，因为鸿蒙运行时没有 Android/iOS 的插件监听桥，Channel 已是播放状态的既有传输方式。
5. `theme.ts` 的 `usesNativeSystemTheme` 扩大为 `isAndroid || isOHOS`。`applyNativeTheme` 记录结果并调用 `resyncWithSystem()`，后者只在偏好为 `system` 时校正页面主题，随后照常通过 `control {action: 'theme'}` 同步窗口背景与状态栏。

### 数据流

```
EntryAbility.onConfigurationUpdate(Configuration)
  → PlayerPlugin.onConfigurationUpdate(colorMode)
  → native.bilimusicOhosSystemTheme('{"theme":"dark"}')
  → tauri_plugin_ohos_player::publish_system_theme
  → Tauri Channel (plugin:ohos-player|observe_system_theme)
  → theme.ts applyNativeTheme(result)
  → resyncWithSystem() → commitTheme() → applyTheme()
```

## 边界与不变量

- 非「跟随系统」的固定浅色/深色偏好不受原生推送影响。
- `colorMode` 缺失（`-1`）不发布事件，也不改变当前主题；重复的同色通知会被 `PlayerPlugin` 过滤。
- 冷启动时原生查询返回前仍会先按媒体查询（ArkWeb 下是浅色）渲染一帧，查询返回后立即校正。`public/boot.js` 的首屏抗闪烁依赖 `prefers-color-scheme`，要彻底消除需要宿主为 `Web` 组件开启 `WebDarkMode.Auto`，本改动不涉及宿主。
- 原有 `plugin:ohos-player|control` 的 `theme`、`windowInsets`、`immersive` 行为保持不变。

## 验证

```sh
node --test tests/theme.test.mjs tests/ohos-player.test.mjs tests/ohos-platform.test.mjs tests/immersive-native.test.mjs
```

- `tests/theme.test.mjs`：ArkWeb 媒体查询返回浅色时，通过插件查询与 Channel 推送正确解析深色、响应实时切换，且手动主题不被推送覆盖。
- `tests/ohos-player.test.mjs`：`systemTheme` 查询、配置变化推送、重复通知过滤与缺失颜色模式处理。
- 真机回归：系统深色 +「跟随系统」冷启动应为深色；应用运行中在控制中心切换深浅色，界面、状态栏与窗口背景同步变化；固定浅色/深色时切换系统不受影响。

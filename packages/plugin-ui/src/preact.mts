import {h, render, type ComponentChildren, type ComponentType} from 'preact'
import {defineView, type View} from './index.mjs'
import type {Models} from './registry.mjs'

type HostComponent<K extends keyof Models> = ComponentType<Models[K]> & {displayName: string}

// The marker is the canonical component name, not the Remote DOM tag: build
// tools normalize component references from it, and it must survive minification
// and evaluation by a bundler that does not preserve function names.
function hostComponent<K extends keyof Models>(name: K): HostComponent<K> {
  const component = (({children, ...model}: Models[K] & {children?: ComponentChildren}) => h('bm-' + name.toLowerCase(), {model}, children)) as unknown as HostComponent<K>
  component.displayName = name
  Object.defineProperty(component, Symbol.for('bilimusic.host-component'), {value: name})
  return component
}

/**
 * 纵向或横向排列子节点的布局容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-stack
 */
export const Stack = hostComponent('Stack')

/**
 * 按固定列数或最小列宽排列子节点的网格容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-grid
 */
export const Grid = hostComponent('Grid')

/**
 * 带主题排版层级与折叠能力的文本显示组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-text
 */
export const Text = hostComponent('Text')

/**
 * 支持图标、变体、尺寸与忙碌状态的文字按钮。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-button
 */
export const Button = hostComponent('Button')

/**
 * 支持草稿归属、清空与校验样式的受控输入框。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-input
 */
export const Input = hostComponent('Input')

/**
 * 受控标签页切换栏。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-tabs
 */
export const Tabs = hostComponent('Tabs')

/**
 * 匹配目标布局的加载骨架占位。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-skeleton
 */
export const Skeleton = hostComponent('Skeleton')

/**
 * 宿主资源封面或头像图片。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-artwork
 */
export const Artwork = hostComponent('Artwork')

/**
 * 内容目录中的单条歌曲行。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-trackrow
 */
export const TrackRow = hostComponent('TrackRow')

/**
 * 虚拟化的内容目录歌曲列表。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-tracklist
 */
export const TrackList = hostComponent('TrackList')

/**
 * 为歌曲条目搜索并替换视频的选择器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-videopicker
 */
export const VideoPicker = hostComponent('VideoPicker')

/**
 * 复用宿主 ActionMenu 的操作菜单。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-menu
 */
export const Menu = hostComponent('Menu')

/**
 * 状态占位、消息与重试/刷新操作组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-status
 */
export const Status = hostComponent('Status')

/**
 * 不确定或确定进度条。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-progress
 */
export const Progress = hostComponent('Progress')

/**
 * 水平或垂直分隔线。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-divider
 */
export const Divider = hostComponent('Divider')

/**
 * 带主题表面变体与内边距的容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-surface
 */
export const Surface = hostComponent('Surface')

/**
 * 带语义色调与 live region 的消息容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-notice
 */
export const Notice = hostComponent('Notice')

/**
 * 紧凑的状态或分类徽标。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-badge
 */
export const Badge = hostComponent('Badge')

/**
 * 渲染宿主或插件图标的组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-icon
 */
export const Icon = hostComponent('Icon')

/**
 * 必须提供图标与可访问名称的纯图标按钮。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-iconbutton
 */
export const IconButton = hostComponent('IconButton')

/**
 * 具备 button 语义的非按钮外观交互容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-pressable
 */
export const Pressable = hostComponent('Pressable')

/**
 * 标准页覆盖层对话框。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-dialog
 */
export const Dialog = hostComponent('Dialog')

/**
 * 对话框底部操作区容器，只允许按钮与布局栈。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-dialogfooter
 */
export const DialogFooter = hostComponent('DialogFooter')

/** 按组件名索引的标准组件 Preact 组件表。 */
export const components: {[K in keyof Models]: ComponentType<Models[K]>} = {
  Stack,
  Grid,
  Text,
  Button,
  Input,
  Tabs,
  Skeleton,
  Artwork,
  TrackRow,
  TrackList,
  VideoPicker,
  Menu,
  Status,
  Progress,
  Divider,
  Surface,
  Notice,
  Badge,
  Icon,
  IconButton,
  Pressable,
  Dialog,
  DialogFooter
}

/**
 * 将 Preact 组件挂载为标准页视图，并把状态更新渲染为 Remote DOM 变化。
 *
 * @param App 接收 `{state}` 属性并返回视图树的根组件。
 * @returns 可由宿主打开并接收状态更新的标准页视图函数。
 */
export function preactView<T>(App: ComponentType<{state: T}>): View<T> {
  return defineView<T>((root, initial) => {
    const update = (state: T) => render(h(App, {state}), root)
    update(initial)
    return {update, close: () => render(null, root), suspend: () => render(null, root)}
  })
}

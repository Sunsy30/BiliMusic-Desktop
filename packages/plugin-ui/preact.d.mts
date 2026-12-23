import { type ComponentType } from 'preact';
import { type View } from './index.mjs';
import type { Models } from './registry.mjs';
type HostComponent<K extends keyof Models> = ComponentType<Models[K]> & {
    displayName: string;
};
/**
 * 纵向或横向排列子节点的布局容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-stack
 */
export declare const Stack: HostComponent<"Stack">;
/**
 * 按固定列数或最小列宽排列子节点的网格容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-grid
 */
export declare const Grid: HostComponent<"Grid">;
/**
 * 带主题排版层级与折叠能力的文本显示组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-text
 */
export declare const Text: HostComponent<"Text">;
/**
 * 支持图标、变体、尺寸与忙碌状态的文字按钮。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-button
 */
export declare const Button: HostComponent<"Button">;
/**
 * 支持草稿归属、清空与校验样式的受控输入框。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-input
 */
export declare const Input: HostComponent<"Input">;
/**
 * 受控标签页切换栏。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-tabs
 */
export declare const Tabs: HostComponent<"Tabs">;
/**
 * 匹配目标布局的加载骨架占位。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-skeleton
 */
export declare const Skeleton: HostComponent<"Skeleton">;
/**
 * 宿主资源封面或头像图片。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-artwork
 */
export declare const Artwork: HostComponent<"Artwork">;
/**
 * 内容目录中的单条歌曲行。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-trackrow
 */
export declare const TrackRow: HostComponent<"TrackRow">;
/**
 * 虚拟化的内容目录歌曲列表。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-tracklist
 */
export declare const TrackList: HostComponent<"TrackList">;
/**
 * 为歌曲条目搜索并替换视频的选择器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-videopicker
 */
export declare const VideoPicker: HostComponent<"VideoPicker">;
/**
 * 复用宿主 ActionMenu 的操作菜单。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-menu
 */
export declare const Menu: HostComponent<"Menu">;
/**
 * 状态占位、消息与重试/刷新操作组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-status
 */
export declare const Status: HostComponent<"Status">;
/**
 * 不确定或确定进度条。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-progress
 */
export declare const Progress: HostComponent<"Progress">;
/**
 * 水平或垂直分隔线。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-divider
 */
export declare const Divider: HostComponent<"Divider">;
/**
 * 带主题表面变体与内边距的容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-surface
 */
export declare const Surface: HostComponent<"Surface">;
/**
 * 带语义色调与 live region 的消息容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-notice
 */
export declare const Notice: HostComponent<"Notice">;
/**
 * 紧凑的状态或分类徽标。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-badge
 */
export declare const Badge: HostComponent<"Badge">;
/**
 * 渲染宿主或插件图标的组件。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-icon
 */
export declare const Icon: HostComponent<"Icon">;
/**
 * 必须提供图标与可访问名称的纯图标按钮。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-iconbutton
 */
export declare const IconButton: HostComponent<"IconButton">;
/**
 * 具备 button 语义的非按钮外观交互容器。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-pressable
 */
export declare const Pressable: HostComponent<"Pressable">;
/**
 * 标准页覆盖层对话框。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-dialog
 */
export declare const Dialog: HostComponent<"Dialog">;
/**
 * 对话框底部操作区容器，只允许按钮与布局栈。
 *
 * @see docs/plugin-platform/PROTOCOLS.md#component-dialogfooter
 */
export declare const DialogFooter: HostComponent<"DialogFooter">;
/** 按组件名索引的标准组件 Preact 组件表。 */
export declare const components: {
    [K in keyof Models]: ComponentType<Models[K]>;
};
/**
 * 将 Preact 组件挂载为标准页视图，并把状态更新渲染为 Remote DOM 变化。
 *
 * @param App 接收 `{state}` 属性并返回视图树的根组件。
 * @returns 可由宿主打开并接收状态更新的标准页视图函数。
 */
export declare function preactView<T>(App: ComponentType<{
    state: T;
}>): View<T>;
export {};

import { type Models } from './registry.mjs';
/** 标准组件模型映射，键为组件名，值为属性与事件处理函数。 */
export type { Models } from './registry.mjs';
/** 标准页动作描述：`action` 为业务动作名，`payload` 原样传给逻辑入口，`navigation: "push"` 请求入栈导航。 */
export type StandardAction<T = unknown> = {
    action: string;
    payload?: T;
    navigation?: 'push';
};
/** 标准页视图函数：接收页面标识与初始状态，返回处理宿主消息的异步回调。 */
export type View<T> = (page: string, initial: T) => Promise<(message: unknown) => Promise<unknown>>;
type Lifecycle<T> = {
    update?: (value: T) => unknown;
    close?: () => unknown;
    suspend?: () => unknown;
};
/**
 * 创建一个标准组件对应的 Remote DOM 元素节点。
 *
 * @param component 标准组件名称。
 * @param model 对应组件的属性与事件处理函数。
 * @param children 追加到节点下的子元素。
 * @returns 可直接作为其他组件子节点传入的 Remote DOM 元素。
 */
export declare function element<K extends keyof Models>(component: K, model: Models[K], ...children: Element[]): HTMLElement;
/**
 * 将自定义挂载函数包装为标准页视图，并维护 Remote DOM 树差异与传输批次。
 *
 * @param mount 接收根容器与初始状态、可返回更新与关闭生命周期的挂载函数。
 * @returns 可由宿主打开并接收状态更新的标准页视图函数。
 */
export declare function defineView<T>(mount: (root: HTMLElement, initial: T) => void | Lifecycle<T> | Promise<void | Lifecycle<T>>): View<T>;

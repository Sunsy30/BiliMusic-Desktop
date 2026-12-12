import type {ComponentType} from 'preact'
import type {Models, View} from './index.mjs'
export const components: {[K in keyof Models]: ComponentType<Models[K]>}
export function preactView<T>(App: ComponentType<{state: T}>): View<T>

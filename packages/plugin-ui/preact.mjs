import {defineView} from './index.mjs'
import {h, render} from 'preact'
import {bindings} from './registry.mjs'

export const components = Object.fromEntries(Object.keys(bindings).map(name => [name, ({children, ...model}) => h('bm-' + name.toLowerCase(), {model}, children)]))

export function preactView(App) {
  return defineView((root, initial) => {
    const update = state => render(h(App, {state}), root)
    update(initial)
    return {update, close: () => render(null, root)}
  })
}

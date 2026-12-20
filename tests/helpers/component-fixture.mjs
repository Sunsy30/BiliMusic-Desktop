import {createRequire} from 'node:module'
import {build} from 'esbuild'

export async function loadComponent(entry, mocks) {
  const {
    outputFiles: [output]
  } = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react/jsx-runtime', ...Object.keys(mocks)]
  })
  const module = {exports: {}}
  const require = createRequire(import.meta.url)
  new Function('module', 'exports', 'require', output.text)(module, module.exports, path => (Object.hasOwn(mocks, path) ? mocks[path] : require(path)))
  return module.exports
}

export function componentHooks() {
  let index = 0
  const slots = []
  const effects = []
  const useRef = current => (slots[index++] ??= {current})
  const useEffect = (effect, deps) => {
    const slot = useRef(undefined)
    if (slot.current && deps?.every((value, i) => Object.is(value, slot.current.deps?.[i]))) return
    effects.push(() => {
      slot.current?.cleanup?.()
      slot.current = {deps, cleanup: effect()}
    })
  }
  return {
    react: {
      useRef,
      useEffect,
      useLayoutEffect: useEffect,
      useCallback: callback => callback,
      useMemo: factory => factory(),
      useState(value) {
        const state = useRef(value)
        return [
          state.current,
          update => {
            state.current = typeof update === 'function' ? update(state.current) : update
          }
        ]
      }
    },
    render(render) {
      index = 0
      return render()
    },
    commit() {
      for (const effect of effects.splice(0)) effect()
    },
    unmount() {
      for (const slot of slots) slot.current?.cleanup?.()
      slots.length = 0
    }
  }
}

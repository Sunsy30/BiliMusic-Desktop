import type {SlideTiming} from './slideNavigation'

type BackSlide = {element: HTMLElement; timing: SlideTiming}
type Overlay = {element: HTMLElement; dismiss: (timing?: SlideTiming) => void}
type BackMode = {isVisible: () => boolean; dismiss: () => void}
const layers: Overlay[] = []
const backModes: BackMode[] = []
const presenceListeners = new Set<() => void>()

export const hasActiveOverlay = (except?: HTMLElement | null) => layers.some(layer => layer.element !== except)

export function subscribeOverlayPresence(listener: () => void) {
  presenceListeners.add(listener)
  return () => {
    presenceListeners.delete(listener)
  }
}

function trustedLayerBase() {
  try {
    const root = typeof document === 'undefined' ? null : document.documentElement
    if (!root || typeof getComputedStyle !== 'function') return 400
    const value = Number.parseInt(getComputedStyle(root).getPropertyValue('--layer-trusted-dialog').trim(), 10)
    return Number.isFinite(value) ? value : 400
  } catch {
    return 400
  }
}

export function registerOverlay(element: HTMLElement, dismiss: Overlay['dismiss'], raise = false) {
  if (raise) {
    let z = trustedLayerBase()
    for (const other of layers) {
      const value = Number.parseInt(getComputedStyle(other.element).zIndex, 10)
      if (Number.isFinite(value)) z = Math.max(z, value + 2)
    }
    element.style.zIndex = String(z)
  }
  const layer = {element, dismiss}
  layers.push(layer)
  for (const listener of presenceListeners) listener()
  return () => {
    const index = layers.indexOf(layer)
    if (index >= 0) {
      layers.splice(index, 1)
      for (const listener of presenceListeners) listener()
    }
  }
}

export function isTopOverlay(element: HTMLElement | null) {
  return (element ?? undefined) === layers.at(-1)?.element
}

export function registerBackMode(isVisible: () => boolean, dismiss: () => void) {
  const mode: BackMode = {isVisible, dismiss}
  backModes.push(mode)
  return () => {
    const index = backModes.indexOf(mode)
    if (index >= 0) backModes.splice(index, 1)
  }
}

export function dismissActiveBackMode() {
  for (let index = backModes.length - 1; index >= 0; index--) {
    const mode = backModes[index]
    if (!mode.isVisible()) continue
    mode.dismiss()
    return true
  }
  return false
}

export function dispatchBack(slide?: BackSlide) {
  return !window.dispatchEvent(slide ? new CustomEvent<BackSlide>('bilimusic-back', {cancelable: true, detail: slide}) : new Event('bilimusic-back', {cancelable: true}))
}

export function installOverlayBack() {
  window.addEventListener('bilimusic-back', event => {
    if (event.defaultPrevented) return
    const layer = layers.at(-1)
    if (!layer) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const slide = (event as CustomEvent<BackSlide>).detail
    layer.dismiss(slide?.element === layer.element ? slide.timing : undefined)
  })
}

const locks = new WeakMap<HTMLElement, {count: number; original: boolean}>()
export function lockDialogBackground(root: HTMLElement) {
  const state = locks.get(root) || {count: 0, original: Boolean(root.hasAttribute?.('inert') || root.inert)}
  state.count++
  locks.set(root, state)
  root.toggleAttribute?.('inert', true)
  root.inert = true
  let released = false
  return () => {
    if (released) return
    released = true
    if (--state.count !== 0) return
    root.toggleAttribute?.('inert', state.original)
    root.inert = state.original
    locks.delete(root)
  }
}

export function lockAppForPortal() {
  const root = document.getElementById('root')
  return root ? lockDialogBackground(root) : () => {}
}

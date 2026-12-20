import {useLayoutEffect, useRef, type RefObject} from 'react'
import {focusReturn, lockSiblings, trapTab} from './overlayFocus'

export type ModalFocusOptions = {
  readonly resolveInitial?: (panel: HTMLElement) => HTMLElement | null
  readonly restore?: boolean | (() => boolean)
  readonly fallback?: () => HTMLElement | null
}

function focusInitial(focus: HTMLElement | null) {
  if (!focus) return
  if (focus.tabIndex < 0 && !focus.hasAttribute('tabindex')) focus.tabIndex = -1
  focus.focus({preventScroll: true})
}

export function useModalFocus(layer: RefObject<HTMLElement | null>, open = true, initial?: RefObject<HTMLElement | null>, options?: ModalFocusOptions) {
  const latest = useRef({initial, options})
  useLayoutEffect(() => {
    latest.current = {initial, options}
  })
  useLayoutEffect(() => {
    const element = layer.current
    if (!element || !open) return
    const current = latest.current
    // A child can already be focused on mount or when React replays the effect.
    // It disappears with this layer, so only restore to an external target.
    const active = document.activeElement as HTMLElement | null
    const restore = focusReturn(element.contains(active) ? null : active, current.options ? {restore: current.options.restore, fallback: current.options.fallback} : undefined)
    const unlock = lockSiblings(element)
    const key = (e: KeyboardEvent) => trapTab(e, element)
    document.addEventListener('keydown', key, true)
    const focus = current.options?.resolveInitial ? current.options.resolveInitial(element) : (current.initial?.current ?? element.querySelector<HTMLElement>('[data-dialog-autofocus]') ?? element.querySelector<HTMLElement>('header button,.collection-sheet-handle,input:not([type=hidden]),button:not(:disabled)'))
    if (!element.contains(document.activeElement)) focusInitial(focus)
    return () => {
      document.removeEventListener('keydown', key, true)
      unlock()
      restore()
    }
  }, [layer, open, initial])
}

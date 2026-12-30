import {useCallback, useLayoutEffect, useRef, type CompositionEvent, type KeyboardEvent as ReactKeyboardEvent} from 'react'
import {isImeComposing} from './ime'

export type ListSearchKeyOptions = {
  /** Current query text; used when `onEscape` is omitted to decide clear vs blur. */
  readonly value?: string
  /** Updates the query text when clearing via `Escape`. */
  readonly onChange?: (value: string) => void
  /** Custom `Escape` handler (for example, collapsing an expandable list search field). */
  readonly onEscape?: () => void
  /** Prevents `Enter` from submitting a parent form or bubbling to global handlers. */
  readonly preventEnterSubmit?: boolean
  /** Optional `Enter` callback invoked only outside active IME composition. */
  readonly onEnter?: () => void
  /** Whether an IME composition session is currently active. */
  readonly composing?: boolean
}

/**
 * Shared key handler for list-search inputs across standard and large-screen views.
 * Returns `true` when the key event was handled.
 */
export function handleListSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>, options: ListSearchKeyOptions): boolean {
  if (options.composing || isImeComposing(event.nativeEvent)) return false
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (options.onEscape) {
      options.onEscape()
    } else if (options.value && options.onChange) {
      options.onChange('')
    } else {
      event.currentTarget.blur()
    }
    return true
  }
  if (event.key === 'Enter') {
    if (options.preventEnterSubmit) {
      event.preventDefault()
      event.stopPropagation()
    }
    options.onEnter?.()
    return true
  }
  return false
}

/**
 * Unified headless controller for list-search inputs.
 * Guards `Escape` and `Enter` with IME composition tracking (`compositionstart` /
 * `compositionend` + `isImeComposing`) and prevents `Escape` from leaking to
 * shell-level back navigation.
 */
export function useListSearchInput(options: Omit<ListSearchKeyOptions, 'composing'>) {
  const composing = useRef(false)
  const latestOptions = useRef(options)
  useLayoutEffect(() => {
    latestOptions.current = options
  })
  const onCompositionStart = useCallback((_event: CompositionEvent<HTMLInputElement>) => {
    composing.current = true
  }, [])
  const onCompositionEnd = useCallback((_event: CompositionEvent<HTMLInputElement>) => {
    composing.current = false
  }, [])
  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
    handleListSearchKeyDown(event, {...latestOptions.current, composing: composing.current})
  }, [])

  return {
    onCompositionStart,
    onCompositionEnd,
    onKeyDown
  }
}

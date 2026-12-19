import {isTopOverlay, lockDialogBackground} from './overlayStack'

const interactive = 'button:not(:disabled),input:not(:disabled):not([type="hidden"]),textarea:not(:disabled),select:not(:disabled),[contenteditable="true"],summary,a[href],[tabindex="0"]'
type FocusReturnOptions = {
  readonly fallback?: () => HTMLElement | null
  readonly restore?: boolean | (() => boolean)
}
function usable(target: HTMLElement | null): target is HTMLElement {
  return Boolean(target?.isConnected && !target.closest('[inert]') && !target.closest('[hidden],[aria-hidden="true"]'))
}
function focusTarget(target: HTMLElement | null) {
  if (!usable(target)) return false
  if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
  target.focus({preventScroll: true})
  return document.activeElement === target
}
function restoreAllowed(options?: FocusReturnOptions) {
  if (!options) return true
  return typeof options.restore === 'function' ? options.restore() : options.restore !== false
}

function restorePrevious(previous: HTMLElement | null, skipBody: boolean) {
  if (skipBody || !previous?.isConnected || previous.closest('[inert]')) return false
  previous.focus({preventScroll: true})
  return document.activeElement === previous
}

function findReturnTarget(key: string | undefined, list: HTMLElement | null | undefined) {
  const root = list?.isConnected ? list : document
  const match = key && Array.from(root.querySelectorAll<HTMLElement>('[data-focus],[data-row-id]')).find(el => (el.dataset.focus ?? el.dataset.rowId) === key)
  let target: HTMLElement | null = list?.isConnected ? list : null
  if (match) target = match.matches(interactive) ? match : match.querySelector<HTMLElement>(interactive)
  return target
}

function focusLegacyTarget(target: HTMLElement | null) {
  if (!target || target.closest('[inert]')) return
  if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
  target.focus({preventScroll: true})
}

export function focusReturn(previous: HTMLElement | null, options?: FocusReturnOptions) {
  const owner = previous?.closest<HTMLElement>('[data-focus],[data-row-id]')
  const key = owner?.dataset.focus ?? owner?.dataset.rowId
  const list = previous?.closest<HTMLElement>('[role="list"],[role="listbox"],[data-focus-list],.stage-scroll,.mobile-page-content')
  return () => {
    if (!restoreAllowed(options)) return
    const skipBody = Boolean(options) && (previous === document.body || previous === document.documentElement)
    if (restorePrevious(previous, skipBody)) return
    const target = findReturnTarget(key, list)
    if (!options) {
      focusLegacyTarget(target)
      return
    }
    if (focusTarget(target)) return
    if (list?.isConnected && focusTarget(list)) return
    focusTarget(options.fallback?.() ?? null)
  }
}
export function trapTab(event: KeyboardEvent, layer: HTMLElement) {
  if (event.key !== 'Tab' || event.defaultPrevented || !isTopOverlay(layer)) return
  const items = Array.from(layer.querySelectorAll<HTMLElement>(interactive)).filter(el => el.tabIndex >= 0 && !el.closest('[hidden],[inert]') && el.getClientRects().length > 0)
  const index = items.indexOf(document.activeElement as HTMLElement)
  if (index < 0 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
    event.preventDefault()
    items[event.shiftKey ? items.length - 1 : 0]?.focus()
  }
}
export function lockSiblings(element: HTMLElement) {
  const unlock: Array<() => void> = []
  for (let node: HTMLElement | null = element; node && node !== document.body; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement?.children ?? [])) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.matches('script,style,link,[role=status]')) continue
      unlock.push(lockDialogBackground(sibling))
    }
  }
  return () => {
    for (const release of unlock) release()
  }
}

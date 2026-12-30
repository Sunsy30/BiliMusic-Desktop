import {playerShortcut, resolveShortcut, type ShortcutAction} from '../domain/shortcuts'
import {usePlayerStore} from '../features/player/playerStore'
import {listenGlobalShortcuts, syncGlobalShortcuts, showMainWindow} from '../services/globalShortcuts'
import {setFloatingLyrics, useFloatingLyrics} from '../services/floatingLyrics'
import {isMobile} from '../services/platform'
import {useShortcutStore} from '../services/shortcuts'
import {isImeComposing} from '../shared/ime'
import {installMouseShortcuts} from '../shared/installMouseShortcuts'
import {suppressBrowserContextMenu} from '../shared/nativeTextEditing'
import {dispatchBack} from '../shared/overlayStack'

const playbackRange = 'input[type="range"][data-playback-space-range]'
const pointerAction = 'button, a, summary, [role="button"], [data-playback-space-pointer]'
// Media elements and explicit play/pause buttons keep their native Space action.
const playbackControl = 'audio, video, [data-playback-toggle]'
const combobox = '[role="combobox"]'
const formControl = `input, textarea, select, ${combobox}`
const stateControl = '[role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="listbox"], [role="option"], [role="slider"], [role="tab"], [role="textbox"], [role="searchbox"]'
const discreteActions = new Set<ShortcutAction>(['show', 'toggle', 'next', 'previous', 'refreshSync', 'floatingLyrics'])
const interactiveControl = `${pointerAction}, ${stateControl}, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]`
const menu = '[role="menu"], [role="menubar"]'
const shortcutEditor = '[data-shortcut-editor]'
const modal = '[aria-modal="true"]'
const textInputTypes = new Set(['text', 'search', 'email', 'password', 'number', 'tel', 'url'])
const textEditing = (target: HTMLElement) => {
  if (target.isContentEditable) return true
  const field = target.closest('input, textarea')
  return field?.tagName === 'TEXTAREA' || (field?.tagName === 'INPUT' && textInputTypes.has((field as HTMLInputElement).type || 'text'))
}
const escapeInputControl = (target: HTMLElement | null) => {
  if (!target || document.querySelector(modal) || target.closest?.(modal)) return null
  if (textEditing(target)) return target.closest?.<HTMLElement>('input, textarea') ?? target
  const control = target.closest?.<HTMLElement>(formControl)
  if (control) {
    if (control.tagName === 'INPUT' && !textInputTypes.has((control as HTMLInputElement).type || 'text')) return null
    return control
  }
  return target.closest?.<HTMLElement>('[role="textbox"], [role="searchbox"]') ?? null
}

function stepShortcutVolume(state: Pick<ReturnType<typeof usePlayerStore.getState>, 'volume' | 'muted' | 'setVolume'>, delta: number) {
  const effective = state.muted ? 0 : state.volume
  const next = Math.round(Math.max(0, Math.min(1, effective + delta)) * 100) / 100
  if (next !== effective) state.setVolume(next)
}

function reservedForControl(event: KeyboardEvent, target: HTMLElement | null) {
  if (document.querySelector(modal)) return true
  if (event.key === ' ' && (target?.closest?.(menu) || target?.closest?.(playbackControl))) return true
  if (event.metaKey || event.ctrlKey || event.altKey || !target?.closest?.(interactiveControl)) return false
  return event.key === ' ' || (event.key === 'Enter' && !target.closest('.dock-controls,.mini-player-controls'))
}

export function installWindowShortcuts() {
  const shortcutFor = (event: KeyboardEvent) => (isMobile ? playerShortcut(event) : resolveShortcut(event, useShortcutStore.getState().bindings))

  // Text fields type a space and play/pause controls already map Space to
  // playback. Every other focused control yields to the app-wide binding.
  const interceptSpace = (event: KeyboardEvent, target: HTMLElement, shortcut: ShortcutAction) => {
    if (textEditing(target) || target.closest(playbackControl)) return
    if ((!event.repeat || !discreteActions.has(shortcut)) && !run(shortcut)) return
    event.preventDefault()
    event.stopPropagation()
  }

  // Controls that already treat Space as play/pause keep the native key. Other
  // focused controls must not consume Space before the app-wide binding runs.
  const playbackSpace = (event: KeyboardEvent) => {
    const modified = event.metaKey || event.ctrlKey || event.altKey
    if (event.key !== ' ' || modified || event.shiftKey || event.defaultPrevented || event.isComposing) return
    const target = event.target as HTMLElement | null
    if (!target?.matches || target !== document.activeElement || target.closest(shortcutEditor) || target.closest(menu) || target.closest(combobox)) return
    const shortcut = shortcutFor(event)
    if (!shortcut) return
    if (useShortcutStore.getState().spaceIntercept) {
      // Interception also covers dialogs: an open dropdown inside a dialog must
      // not take Space away from playback. Text fields, play/pause controls,
      // menus and the shortcut editor stay exempt in `interceptSpace`.
      interceptSpace(event, target, shortcut)
      return
    }
    if (document.querySelector(modal) || target.isContentEditable || !target.matches(playbackRange) || shortcut !== 'toggle') return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) run('toggle')
  }
  const handler = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null
    if (event.defaultPrevented || isImeComposing(event) || target?.closest?.(shortcutEditor)) return
    if (event.key === 'BrowserBack') {
      if (dispatchBack()) event.preventDefault()
      return
    }
    if (event.key === 'Escape') {
      const inputControl = escapeInputControl(target)
      if (inputControl) {
        event.preventDefault()
        inputControl.blur?.()
        return
      }
      if (dispatchBack()) event.preventDefault()
      return
    }
    if (target?.isContentEditable || target?.closest?.(formControl)) return
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      return
    }
    if (reservedForControl(event, target)) return
    const shortcut = shortcutFor(event)
    if (!shortcut) return
    if (event.repeat && discreteActions.has(shortcut)) {
      event.preventDefault()
      return
    }
    if (run(shortcut)) event.preventDefault()
  }
  const run = (shortcut: ShortcutAction) => {
    if (shortcut === 'show') {
      void showMainWindow()
      return true
    }
    if (shortcut === 'floatingLyrics') {
      if (isMobile) return false
      void setFloatingLyrics(!useFloatingLyrics.getState().enabled)
      return true
    }
    if (shortcut === 'refreshSync') {
      window.dispatchEvent(new Event('bilimusic-refresh-requested'))
      return true
    }
    if (shortcut === 'listSearch') {
      const search = new Event('bilimusic-list-search', {cancelable: true})
      window.dispatchEvent(search)
      return search.defaultPrevented
    }
    const state = usePlayerStore.getState()
    if (shortcut === 'toggle') void state.toggle()
    else if (shortcut === 'next') void state.next()
    else if (shortcut === 'previous') void state.previous()
    else if (shortcut === 'seekBack' || shortcut === 'seekForward') state.seek(state.progressSeconds + (shortcut === 'seekBack' ? -10 : 10))
    else stepShortcutVolume(state, shortcut === 'volumeUp' ? 0.05 : -0.05)
    return true
  }
  const stopMouse = isMobile
    ? () => undefined
    : installMouseShortcuts(
        window,
        () => useShortcutStore.getState().bindings,
        run,
        event => Boolean((event.target as Element)?.closest?.('[data-shortcut-editor],input,textarea,select,[contenteditable="true"]') || document.querySelector('[aria-modal="true"]'))
      )
  const stopGlobal = isMobile ? () => undefined : listenGlobalShortcuts(run)
  const stopSync = isMobile ? () => undefined : useShortcutStore.subscribe(state => syncGlobalShortcuts(state.bindings, state.globalEnabled))
  if (!isMobile) {
    const state = useShortcutStore.getState()
    syncGlobalShortcuts(state.bindings, state.globalEnabled)
  }
  window.addEventListener('keydown', playbackSpace, true)
  window.addEventListener('keydown', handler)
  const disableBrowserMenu = (event: MouseEvent) => suppressBrowserContextMenu(event, isMobile)
  document.addEventListener('contextmenu', disableBrowserMenu)
  return () => {
    stopMouse()
    stopGlobal()
    stopSync()
    if (!isMobile) syncGlobalShortcuts(useShortcutStore.getState().bindings, false)
    window.removeEventListener('keydown', playbackSpace, true)
    window.removeEventListener('keydown', handler)
    document.removeEventListener('contextmenu', disableBrowserMenu)
  }
}

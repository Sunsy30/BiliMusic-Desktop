// Navigation owns the visual foreground. Theme commits consult this small,
// dependency-free registry so concurrent theme changes never start a second
// document transition or get lost while a navigation session is settling.

export type VisualThemeTransitionRequest = {
  readonly target: 'light' | 'dark'
  readonly animate: boolean
  readonly apply: () => void
}

export type VisualThemeTransitionOutcome = 'handled' | 'busy' | 'unhandled'

export type VisualThemeTransitionHandler = (request: VisualThemeTransitionRequest) => VisualThemeTransitionOutcome

let activeNavigationSessions = 0
let themeTransitionHandler: VisualThemeTransitionHandler | undefined
const busyListeners = new Set<(busy: boolean) => void>()

function notifyBusy(busy: boolean) {
  for (const listener of [...busyListeners]) {
    try {
      listener(busy)
    } catch {
      // Priority observers are diagnostic only.
    }
  }
}

export function isNavigationVisualBusy(): boolean {
  return activeNavigationSessions > 0
}

export function activeNavigationVisualSessions(): number {
  return activeNavigationSessions
}

export function enterNavigationVisualPriority(): () => void {
  activeNavigationSessions++
  if (activeNavigationSessions === 1) notifyBusy(true)
  let released = false
  return () => {
    if (released) return
    released = true
    activeNavigationSessions = Math.max(0, activeNavigationSessions - 1)
    if (activeNavigationSessions === 0) notifyBusy(false)
  }
}

export function subscribeNavigationVisualBusy(listener: (busy: boolean) => void): () => void {
  busyListeners.add(listener)
  return () => busyListeners.delete(listener)
}

export function registerVisualThemeTransitionHandler(handler: VisualThemeTransitionHandler | undefined): () => void {
  themeTransitionHandler = handler
  return () => {
    if (themeTransitionHandler === handler) themeTransitionHandler = undefined
  }
}

export function coordinateVisualThemeTransition(request: VisualThemeTransitionRequest): VisualThemeTransitionOutcome {
  if (themeTransitionHandler) return themeTransitionHandler(request)
  return isNavigationVisualBusy() ? 'busy' : 'unhandled'
}

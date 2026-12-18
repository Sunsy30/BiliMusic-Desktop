import {flushSync} from 'react-dom'
import {beginNavigationGesture, navigationPointerTarget} from '../../shared/navigationGestureHooks'
import type {VisualNavigationIntent, VisualNavigationKind, VisualNavigationRole, VisualNavigationSession} from './navigationRuntime'

export type VisualRouteTransitionOptions = {
  readonly kind?: VisualNavigationKind
  readonly intent: VisualNavigationIntent
  readonly role?: VisualNavigationRole
  readonly update: () => void
  readonly sourceRoot?: () => ParentNode | null | undefined
  readonly targetRoot?: () => ParentNode | null | undefined
  readonly durationMs?: number
  readonly shared?: boolean
  readonly reducedMotion?: () => boolean
  readonly label?: string
  readonly onSession?: (session: VisualNavigationSession | undefined) => void
}

function findTargetRoot(selector: string): ParentNode | undefined {
  if (typeof document === 'undefined') return undefined
  const root = document.getElementById('root') ?? document.body
  return root?.querySelector(selector) ?? root
}

export function runVisualRouteTransition(options: VisualRouteTransitionOptions): void {
  const sourceRoot = options.sourceRoot?.()
  const reduced = options.reducedMotion?.() ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const session = beginNavigationGesture({
    kind: options.kind ?? 'route',
    intent: options.intent,
    role: options.role ?? 'navigation.stack',
    interactive: false,
    shared: options.shared !== false,
    sourceRoot,
    trigger: navigationPointerTarget(),
    reducedMotion: reduced,
    durationMs: options.durationMs ?? 215,
    ...(options.label ? {label: options.label} : {})
  })
  if (!session) {
    options.onSession?.(undefined)
    options.update()
    return
  }
  options.onSession?.(session)
  try {
    flushSync(() => options.update())
  } catch (error) {
    session.cancel({durationMs: 0})
    throw error
  }
  const targetRoot = options.targetRoot?.() ?? findTargetRoot('.stage-route-frame') ?? (typeof document !== 'undefined' ? (document.getElementById('root') ?? document.body) : undefined)
  if (options.shared !== false && targetRoot) {
    session.attachSharedTarget(targetRoot, navigationPointerTarget())
  }
  if (targetRoot) session.refreshTargets({targetRoot})
  session.markCommitted()
  session.settle(true, {durationMs: options.durationMs ?? 215, easing: 'cubic-out', release: true, restoreFocus: false, restoreScroll: false})
}

import type {VisualNavigationDescriptor, VisualNavigationSession} from '../features/motion/navigationRuntime'

export type NavigationGestureHooks = {
  readonly begin: (descriptor: VisualNavigationDescriptor) => VisualNavigationSession
  readonly cancelLocal: (reason: string) => void
  readonly pointerTarget: () => Element | null
  readonly active: () => VisualNavigationSession | undefined
  readonly beginNativeShared?: (options: {readonly source: ParentNode; readonly update: () => void; readonly resolveTarget: () => ParentNode | undefined; readonly trigger?: Element | null; readonly reducedMotion?: boolean}) => boolean
}

let hooks: NavigationGestureHooks | undefined

export function installNavigationGestureHooks(next: NavigationGestureHooks | undefined): () => void {
  hooks = next
  return () => {
    if (hooks === next) hooks = undefined
  }
}

export function beginNavigationGesture(descriptor: VisualNavigationDescriptor): VisualNavigationSession | undefined {
  if (!hooks) return undefined
  try {
    return hooks.begin(descriptor)
  } catch {
    return undefined
  }
}

export function cancelNavigationLocalGestures(reason = 'host') {
  try {
    hooks?.cancelLocal(reason)
  } catch {
    // Arbitrating gestures is best-effort when a host stub is not installed.
  }
}

export function navigationPointerTarget(): Element | null {
  try {
    return hooks?.pointerTarget() ?? null
  } catch {
    return null
  }
}

export function hasNavigationGestureHooks(): boolean {
  return Boolean(hooks)
}

export function activeNavigationGesture(): VisualNavigationSession | undefined {
  try {
    return hooks?.active()
  } catch {
    return undefined
  }
}

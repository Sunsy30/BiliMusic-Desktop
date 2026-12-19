import {useEffect, useRef, useSyncExternalStore} from 'react'
import type {VisualRenderMode} from './executor'
import {getVisualSelection, subscribeVisualSelection} from './host'
import {normalizeVisualTarget, type VisualSelectionSnapshot} from './rules'
import {createVisualTaskProgressController, visualTaskEffectActive, type VisualTaskProgressController} from './taskProgress'

export type VisualTaskProgressProps = {
  readonly target?: string
  readonly progress?: number
  readonly indeterminate?: boolean
  readonly snapshot?: VisualSelectionSnapshot
  readonly reducedMotion?: boolean
  readonly mode?: VisualRenderMode
  readonly className?: string
}

function useVisualSelectionSnapshot(): VisualSelectionSnapshot {
  return useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
}

export function VisualTaskProgress({target = 'task.download', progress, indeterminate = false, snapshot, reducedMotion, mode, className = ''}: VisualTaskProgressProps) {
  const live = useVisualSelectionSnapshot()
  const resolved = snapshot ?? live
  const normalizedTarget = normalizeVisualTarget(target) ?? 'region:task.download'
  const active = visualTaskEffectActive(resolved, normalizedTarget)
  const rootRef = useRef<HTMLSpanElement>(null)
  const controllerRef = useRef<VisualTaskProgressController | undefined>(undefined)

  useEffect(() => {
    const root = rootRef.current
    if (!root || !active) return
    const controller = createVisualTaskProgressController({
      root,
      target: normalizedTarget,
      snapshot: resolved,
      ...(reducedMotion === undefined ? {} : {reducedMotion}),
      ...(mode ? {mode} : {})
    })
    controllerRef.current = controller
    return () => {
      controllerRef.current = undefined
      controller.destroy()
    }
  }, [active, normalizedTarget, resolved, reducedMotion, mode])

  useEffect(() => {
    controllerRef.current?.setProgress(indeterminate ? undefined : progress)
  }, [progress, indeterminate, active, normalizedTarget, resolved])

  if (!active) return null
  return <span ref={rootRef} className={`visual-task-surface ${className}`.trim()} data-visual-task={normalizedTarget} aria-hidden="true" />
}

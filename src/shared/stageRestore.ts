import {useCallback, useLayoutEffect, useRef, useState, type SetStateAction} from 'react'
import type {Track} from '../domain/track'

// Each visit owns one record. No global store, DOM nodes, promises or commands.
type Snapshot = {
  section?: {reference: string; id?: string}
  expanded?: string
  selecting?: boolean
  ids?: Set<string>
  choosing?: boolean
  choices?: Map<string, Track[] | null>
  focus?: string
  creatorTab?: 'videos' | 'seasons'
  creatorOrder?: import('../domain/bilibili').CreatorVideoOrder
  creatorSearch?: string
  seasonPosition?: import('./WindowedRows').WindowedPosition
  videoPosition?: import('./WindowedRows').WindowedPosition
}
export type StageRestore = Snapshot & {save: (change: Partial<Snapshot>) => void}
export function stageVisit(): StageRestore {
  const visit: StageRestore = {
    save(change) {
      Object.assign(visit, change)
    }
  }
  return visit
}
export function useStageState<K extends keyof Snapshot>(visit: StageRestore | undefined, key: K, initial: () => NonNullable<StageRestore[K]>) {
  const initialRef = useRef(initial)
  const [state, setState] = useState<{visit: StageRestore | undefined; key: K; value: NonNullable<StageRestore[K]>}>(() => ({
    visit,
    key,
    value: visit?.[key] ?? initial()
  }))
  const matches = state.visit === visit && state.key === key
  const value = matches ? state.value : (visit?.[key] ?? initial())
  if (!matches) setState({visit, key, value})
  useLayoutEffect(() => {
    initialRef.current = initial
  })
  const setValue = useCallback(
    (next: SetStateAction<NonNullable<StageRestore[K]>>) => {
      setState(previous => {
        const current = previous.visit === visit && previous.key === key ? previous.value : (visit?.[key] ?? initialRef.current())
        const resolved = typeof next === 'function' ? next(current) : next
        return {visit, key, value: resolved}
      })
    },
    [visit, key]
  )
  useLayoutEffect(() => {
    if (state.visit === visit && state.key === key) visit?.save({[key]: state.value})
  }, [visit, key, state])
  return [value, setValue] as const
}

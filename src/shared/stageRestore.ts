import {useLayoutEffect, useState} from 'react'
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
  const [value, setValue] = useState<NonNullable<StageRestore[K]>>(() => visit?.[key] ?? initial())
  useLayoutEffect(() => {
    visit?.save({[key]: value})
  }, [visit, key, value])
  return [value, setValue] as const
}

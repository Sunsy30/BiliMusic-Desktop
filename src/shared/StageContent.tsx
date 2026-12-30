import {Activity, useContext, useLayoutEffect, useRef, type ReactNode} from 'react'
import {restoreStageScrollSnapshot, snapshotStageScroll} from './restoreScroll'
import {ListActivity, StageVisible} from './useListMotion'

function StageScrollPreserver() {
  const anchor = useRef<HTMLSpanElement>(null)
  const saved = useRef(new Map<HTMLElement, number>())
  useLayoutEffect(() => {
    const host = anchor.current?.parentElement ?? null
    const snapshot = saved.current
    restoreStageScrollSnapshot(host, snapshot)
    return () => {
      snapshotStageScroll(host, snapshot)
    }
  }, [])
  return <span ref={anchor} hidden aria-hidden="true" />
}

// A closing pane can still be on screen after it has stopped accepting
// list updates. Only release its visible rows once the transition is over.
export function StageContent({active, visible = active, children}: {readonly active: boolean; readonly visible?: boolean; readonly children: ReactNode}) {
  const shown = useContext(StageVisible) && visible
  return (
    <StageVisible.Provider value={shown}>
      <ListActivity.Provider value={active && shown}>
        <Activity mode={shown ? 'visible' : 'hidden'}>
          {children}
          <StageScrollPreserver />
        </Activity>
      </ListActivity.Provider>
    </StageVisible.Provider>
  )
}

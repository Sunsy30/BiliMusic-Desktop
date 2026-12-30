import {Activity, useContext, type ReactNode} from 'react'
import {ListActivity, StageVisible} from './useListMotion'

// A closing pane can still be on screen after it has stopped accepting
// list updates. Only release its visible rows once the transition is over.
export function StageContent({active, visible = active, children}: {readonly active: boolean; readonly visible?: boolean; readonly children: ReactNode}) {
  const shown = useContext(StageVisible) && visible
  return (
    <StageVisible.Provider value={shown}>
      <ListActivity.Provider value={active && shown}>
        <Activity mode={shown ? 'visible' : 'hidden'}>{children}</Activity>
      </ListActivity.Provider>
    </StageVisible.Provider>
  )
}

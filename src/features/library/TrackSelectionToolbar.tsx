import type {ReactNode} from 'react'

export function TrackSelectionToolbar({selecting, children, actions}: {readonly selecting: boolean; readonly children: ReactNode; readonly actions: ReactNode}) {
  return (
    <div className="track-selection-toolbar">
      <div className="track-selection-normal" inert={selecting}>
        {children}
      </div>
      {selecting && actions}
    </div>
  )
}

export function TrackSelectionSlot({selecting, checked, title, onSelect, children}: {readonly selecting: boolean; readonly checked: boolean; readonly title: string; readonly onSelect: () => void; readonly children: ReactNode}) {
  return (
    <div className="track-selection-slot">
      <div className="track-selection-normal" inert={selecting}>
        {children}
      </div>
      {selecting && (
        <label className="track-selection-checkbox">
          <input className="track-select" type="checkbox" aria-label={`选择 ${title}`} checked={checked} onChange={onSelect} />
        </label>
      )}
    </div>
  )
}

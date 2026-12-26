import {LocateFixed} from './icons'

export function LocateCurrentButton({playingIndex, onLocate, className}: {readonly playingIndex: number; readonly onLocate: () => void; readonly className?: string}) {
  if (playingIndex < 0) return null
  const classes = className ? 'collection-icon locate-current-button ' + className : 'collection-icon locate-current-button'
  return (
    <button type="button" className={classes} data-theme-part="button" data-theme-variant="icon" aria-label="定位当前播放" title="定位当前播放" data-focus="locate-current" onClick={() => onLocate()}>
      <LocateFixed />
    </button>
  )
}

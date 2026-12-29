/** Use the display index so filtered and windowed rows keep their actual order. */
export function TrackNumber({index}: {readonly index: number}) {
  return (
    <span aria-hidden="true" className="track-number">
      {String(index + 1).padStart(2, '0')}
    </span>
  )
}

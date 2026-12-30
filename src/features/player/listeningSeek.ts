// The desktop sampler must close the old interval before currentTime changes.
let sample: ((target: number) => void) | undefined
export function observeListeningSeek(observer: (target: number) => void) {
  sample = observer
  return () => {
    if (sample === observer) sample = undefined
  }
}
export function beforeListeningSeek(target: number) {
  sample?.(target)
}

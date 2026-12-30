export type SleepState = {deadline: number; duration: number; expired: boolean; afterTrack?: boolean}
export const noSleep: SleepState = {deadline: 0, duration: 0, expired: false}

export function createDesktopSleepTimer(read: () => SleepState, write: (state: SleepState) => void, expire: () => void, clock = Date.now) {
  let pending: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    clearTimeout(pending)
    pending = undefined
  }
  const check = (expected = read()) => {
    if (expected !== read() || !expected.deadline || expected.deadline > clock()) return false
    clear()
    expire()
    write({...expected, deadline: 0, expired: true})
    return true
  }
  const schedule = (state: SleepState) => {
    clear()
    pending = setTimeout(
      () => {
        if (state === read() && !check(state)) schedule(state)
      },
      Math.max(0, state.deadline - clock())
    )
  }
  return {
    start(seconds: number) {
      if (!Number.isInteger(seconds) || seconds < 60 || seconds > 180 * 60) throw new Error('请选择 1 至 180 分钟')
      const state = {deadline: clock() + seconds * 1000, duration: seconds, expired: false}
      write(state)
      schedule(state)
    },
    afterTrack() {
      clear()
      write({...noSleep, afterTrack: true})
    },
    finishTrack() {
      if (!read().afterTrack) return false
      expire()
      write(noSleep)
      return true
    },
    cancel() {
      clear()
      write(noSleep)
    },
    detach() {
      clear()
    },
    restore(state: SleepState) {
      clear()
      if (state.afterTrack) {
        write({...noSleep, afterTrack: true})
        return false
      }
      if (state.deadline > 0) {
        const next: SleepState = {deadline: state.deadline, duration: state.duration, expired: false}
        write(next)
        if (check(next)) return true
        schedule(next)
        return false
      }
      write(state.expired ? {...state, deadline: 0} : noSleep)
      return false
    },
    dismiss() {
      if (read().expired) write(noSleep)
    },
    check
  }
}

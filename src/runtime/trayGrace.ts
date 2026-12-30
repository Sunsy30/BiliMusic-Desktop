import {sameOwner, type Checkpoint} from './backgroundHandoff'

export function trayGrace(read: () => Checkpoint | undefined, confirm: (ticket: Checkpoint) => Promise<boolean>, change: (ticket?: Checkpoint) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  function wake() {
    generation++
    clearTimeout(timer)
    change()
  }
  function hide(seconds: number) {
    wake()
    if (seconds !== 30 && seconds !== 120) return
    const issued = generation
    const ticket = read()
    if (!ticket) return
    timer = setTimeout(async () => {
      if (issued !== generation || !sameOwner(ticket, read())) return
      try {
        if (!(await confirm(ticket)) || issued !== generation) return
        const latest = read()
        if (latest && sameOwner(ticket, latest)) change(latest)
      } catch {
        /* A lost bridge keeps the original surface. */
      }
    }, seconds * 1000)
  }
  return {wake, hide}
}

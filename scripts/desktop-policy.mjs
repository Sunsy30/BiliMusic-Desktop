// Compiled with the other trusted pure rules. Only invoked at transitions.
import {ShuffleDeck} from '../src/domain/shuffle'
import {orderedQueueTarget} from '../src/domain/contentVisibility'
import {automaticResumePosition} from '../src/features/player/resumePolicy'
globalThis.desktopPolicy = message => {
  const x = JSON.parse(message)
  if (x.action === 'target') {
    let id = x.priority
    if (!x.shuffled)
      return JSON.stringify({
        id:
          id ??
          orderedQueueTarget(
            x.order ?? [],
            x.items.map(t => t.id),
            x.current,
            x.direction,
            x.wrap
          )
      })
    const deck = new ShuffleDeck(Math.random, x.shuffleState)
    id ??= deck.target(x.items, x.current, x.direction)
    if (!id) return '{}'
    deck.observe(x.items, id)
    return JSON.stringify({id, deck: deck.snapshot()})
  }
  const p = x.automaticResume
  const value = Math.max(0, x.position ?? 0)
  if (!p) return JSON.stringify({position: value})
  const duration = p.durationSeconds
  const intro = p.introSeconds > 0 && (!Number.isFinite(duration) || duration <= 0 || p.introSeconds < duration - 1) ? p.introSeconds : 0
  let start = 0
  try {
    start = automaticResumePosition(value, duration, p)
  } catch {
    start = 0
  }
  return JSON.stringify({position: Math.max(intro, start)})
}

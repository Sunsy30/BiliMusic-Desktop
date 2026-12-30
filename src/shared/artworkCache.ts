import {resources} from './listResources'
import type {ArtworkSource} from './artworkQueue'
import {memoryAvailable, reserveMemory} from './memoryBudget'

export type Decoded = {url: string; cost: number; dispose: () => void}
export type ReleaseArtwork = (discard?: boolean) => void
type Entry = {
  key: string
  image: Decoded
  owner: string
  refs: number
  expires: number
  expiry?: ReturnType<typeof setTimeout>
  evict: () => void
}
const instanceLimit = 16 * 1024 * 1024
const hostLimit = 64 * 1024 * 1024

// A resource can be replaced under a stable handle. Its lifetime, as well as its
// version and instance, must match before reusing a decoded image or pending job.
const lifetimes = new WeakMap<AbortSignal, number>()
let sequence = 0
export function artworkKey(source: ArtworkSource) {
  if (!lifetimes.has(source.signal)) lifetimes.set(source.signal, ++sequence)
  return JSON.stringify([source.plugin, source.instance, lifetimes.get(source.signal), source.identity, source.revision, source.size])
}

export function createArtworkCache() {
  const images = new Map<string, Entry>()
  const idle = new Set<Entry>()
  const retained = new Map<string, number>()
  let bytes = 0
  let peak = 0

  function lookup(source: ArtworkSource) {
    const entry = images.get(artworkKey(source))
    return entry && !source.signal.aborted && (entry.refs || entry.expires > Date.now()) ? entry : undefined
  }

  function evictIdle(done: () => boolean, eligible: (entry: Entry) => boolean) {
    for (const cached of idle) {
      if (done()) return
      if (eligible(cached)) cached.evict()
    }
  }

  // Reserve against the same per-instance and process limits as the final
  // image. A merged read owns one lease until the last borrower detaches.
  function reserve(source: ArtworkSource, cost: number) {
    const owner = source.instance
    const memory = reserveMemory('decoded', 0)
    let released = false
    function adjust(next: number): 'instance' | 'host' | undefined {
      if (released || !Number.isSafeInteger(next) || next < 0 || next > instanceLimit) throw new Error('artwork memory limit')
      const delta = next - memory.bytes
      const charge = () => (retained.get(owner) ?? 0) + delta
      if (delta > 0) {
        evictIdle(
          () => charge() <= instanceLimit,
          cached => cached.owner === owner
        )
        if (charge() > instanceLimit) return 'instance'
        const fits = () => bytes + delta <= hostLimit && memoryAvailable('decoded') >= delta
        evictIdle(fits, () => true)
        if (!fits()) return 'host'
      }
      const balance = charge()
      if (balance) retained.set(owner, balance)
      else retained.delete(owner)
      bytes += delta
      peak = Math.max(peak, bytes)
      memory.set(next)
      return undefined
    }
    if (adjust(cost)) throw new Error('artwork memory limit')
    return {
      adjust,
      release() {
        if (released) return
        adjust(0)
        released = true
        memory.release()
      }
    }
  }

  function store(source: ArtworkSource, image: Decoded, memory: ReturnType<typeof reserve>) {
    const key = artworkKey(source)
    const owner = source.instance
    if (memory.adjust(image.cost)) throw new Error('artwork memory limit')
    images.get(key)?.evict()
    const entry: Entry = {
      key,
      owner,
      image,

      refs: 0,
      expires: Date.now() + 600_000,
      evict() {
        if (images.get(key) !== entry) return
        images.delete(key)
        source.signal.removeEventListener('abort', entry.evict)
        idle.delete(entry)
        clearTimeout(entry.expiry)
        memory.release()
        image.dispose()
      }
    }
    images.set(key, entry)
    source.signal.addEventListener('abort', entry.evict, {once: true})

    return entry
  }

  function borrow(entry: Entry): ReleaseArtwork {
    idle.delete(entry)
    clearTimeout(entry.expiry)
    entry.refs++
    let released = false
    return discard => {
      if (released) return
      released = true
      if (--entry.refs || images.get(entry.key) !== entry) return
      if (discard || bytes > resources.idleBytes || entry.expires <= Date.now()) entry.evict()
      else {
        idle.add(entry)
        entry.expiry = setTimeout(entry.evict, Math.min(5000, Math.max(0, entry.expires - Date.now())))
        if (idle.size > resources.idle) idle.values().next().value?.evict()
      }
    }
  }
  const trim = () =>
    evictIdle(
      () => false,
      () => true
    )
  return {lookup, reserve, store, borrow, trim, stats: () => ({bytes, peak, entries: images.size, idle: idle.size})}
}

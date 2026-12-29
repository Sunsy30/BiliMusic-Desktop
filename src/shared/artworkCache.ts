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
  memory: ReturnType<typeof reserveMemory>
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

  function store(source: ArtworkSource, image: Decoded) {
    const key = artworkKey(source)
    const owner = source.instance
    const charge = () => (retained.get(owner) ?? 0) + image.cost
    // Active rows always take precedence. Never evict an unrelated instance
    // just to fit a plugin which already exhausted its individual allowance.
    if (image.cost > instanceLimit) throw new Error('artwork memory limit')
    evictIdle(
      () => charge() <= instanceLimit,
      cached => cached.owner === owner
    )
    if (charge() > instanceLimit) throw new Error('artwork memory limit')
    evictIdle(
      () => bytes + image.cost <= hostLimit,
      () => true
    )
    if (bytes + image.cost > hostLimit) throw new Error('artwork memory limit')
    evictIdle(
      () => memoryAvailable('decoded') >= image.cost,
      () => true
    )
    if (memoryAvailable('decoded') < image.cost) throw new Error('artwork memory limit')
    images.get(key)?.evict()
    const memory = reserveMemory('decoded', image.cost)
    const entry: Entry = {
      key,
      owner,
      image,
      memory,
      refs: 0,
      expires: Date.now() + 600_000,
      evict() {
        if (images.get(key) !== entry) return
        images.delete(key)
        source.signal.removeEventListener('abort', entry.evict)
        idle.delete(entry)
        const balance = (retained.get(owner) ?? 0) - image.cost
        if (balance > 0) retained.set(owner, balance)
        else retained.delete(owner)
        bytes -= image.cost
        memory.release()
        image.dispose()
      }
    }
    images.set(key, entry)
    source.signal.addEventListener('abort', entry.evict, {once: true})
    retained.set(owner, charge())
    bytes += image.cost
    if (bytes > peak) peak = bytes
    return entry
  }

  function borrow(entry: Entry): ReleaseArtwork {
    idle.delete(entry)
    entry.refs++
    let released = false
    return discard => {
      if (released) return
      released = true
      if (--entry.refs || images.get(entry.key) !== entry) return
      if (discard || entry.expires <= Date.now()) entry.evict()
      else {
        idle.add(entry)
        if (idle.size > 128) idle.values().next().value?.evict()
      }
    }
  }
  const trim = () =>
    evictIdle(
      () => false,
      () => true
    )
  return {lookup, store, borrow, trim, stats: () => ({bytes, peak, entries: images.size, idle: idle.size})}
}

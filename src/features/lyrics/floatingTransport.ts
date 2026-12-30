import type {FloatingFrame} from '../../services/floatingLyrics'

export type LyricPacket = Partial<FloatingFrame> & {binding?: string; clockOnly?: boolean; delivery?: number; contentVersion?: number}

// Called serially by the publisher. Failed sends invalidate the basis.
export function floatingPublisher() {
  let key = '',
    meta = '',
    binding = '',
    serial = 0
  const generation = Date.now()
  return {
    reset() {
      key = ''
      meta = ''
    },
    packet(frame: FloatingFrame, version: number, session: string): LyricPacket {
      const {lines, playing, position, rate, capturedAt, ...style} = frame
      const signature = JSON.stringify([session, frame.id, version])
      const next = JSON.stringify(style)
      if (signature !== key) {
        key = signature
        meta = next
        binding = generation + '-' + ++serial
        return {...frame, binding}
      }
      if (meta !== next) {
        meta = next
        return {...style, binding, position, playing, rate, capturedAt}
      }
      return {clockOnly: true, binding, position, playing, rate, capturedAt}
    }
  }
}

// One cache per live subscription. Register before fetching the snapshot.
// A delayed snapshot must never replace newer lines or rewind the clock.
export function floatingReceiver(accept: (frame: FloatingFrame, clockOnly: boolean) => void) {
  let current: LyricPacket | undefined
  let loading = false
  let style: LyricPacket | undefined
  let clock: LyricPacket | undefined
  function restore(value: LyricPacket) {
    let restored = value
    for (const packet of [style, clock]) {
      if (packet && packet.contentVersion === value.contentVersion && (packet.delivery ?? 0) > (restored.delivery ?? 0)) {
        restored = {...restored, ...packet, lines: value.lines}
      }
    }
    current = restored
    style = clock = undefined
    accept(current as FloatingFrame, false)
  }
  async function load(recover: () => Promise<LyricPacket>) {
    loading = true
    try {
      receive(await recover())
      // The shared startup snapshot may still be for the previous song.
      // A paused publisher cannot repair the gap with another clock tick.
      if (style || clock) receive(await recover())
    } finally {
      loading = false
    }
  }
  function defer(value: LyricPacket, recover?: () => Promise<LyricPacket>) {
    if (value.contentVersion !== undefined) {
      if (value.clockOnly) {
        if ((clock?.delivery ?? -1) < (value.delivery ?? 0)) clock = value
      } else if ((style?.delivery ?? -1) < (value.delivery ?? 0)) style = value
    }
    if (recover && !loading) void load(recover).catch(() => undefined)
  }
  function receive(value: LyricPacket | null, recover?: () => Promise<LyricPacket>): void {
    if (!value || (current?.delivery !== undefined && (value.delivery ?? 0) <= current.delivery)) return
    const version = value.contentVersion
    const newest = Math.max(current?.contentVersion ?? 0, style?.contentVersion ?? 0, clock?.contentVersion ?? 0)
    if (version !== undefined && version < newest) return
    if (version !== undefined && version > newest) style = clock = undefined
    if (Array.isArray(value.lines)) return restore(value)
    if (!current || version === undefined || version !== current.contentVersion) return defer(value, recover)
    current = value.clockOnly ? {...current, ...value} : {...value, lines: current.lines}
    accept(current as FloatingFrame, !!value.clockOnly)
  }
  return receive
}

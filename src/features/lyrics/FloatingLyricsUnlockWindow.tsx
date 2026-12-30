import {useEffect, useState} from 'react'
import {commands} from '../../services/bindings.gen'
import {documentSession} from '../../shared/documentSession'
import {listen} from '../../shared/documentEvents'
import {LockKeyholeOpen} from '../../shared/icons'
import type {FloatingFrame} from '../../services/floatingLyrics'

// This webview's native window is exactly one button, separate from the
// click-through lyric window. It cannot intercept the area beneath the lyrics.
export function FloatingLyricsUnlockWindow() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    document.documentElement.dataset.window = 'lyrics-unlock'
    document.getElementById('app-bootstrap')?.remove()
    let alive = true,
      seen = false
    const theme = (value: unknown) => {
      if (alive && (value === 'light' || value === 'dark')) document.documentElement.dataset.theme = value
    }
    const listener = listen<string>('floating-lyrics-theme', event => {
      seen = true
      theme(event.payload)
    })
    // Hidden WKWebViews can suspend animation frames indefinitely. DOM commit and
    // event subscription are enough to accept the first native show operation.
    void listener
      .then(() => commands.floatingLyricsSnapshot() as Promise<FloatingFrame>)
      .then(frame => {
        if (!seen) theme(frame?.theme)
      })
      .catch(() => undefined)
      .then(() => {
        if (!alive) return
        void (async () => {
          try {
            const doc = await documentSession()
            if (doc) await commands.floatingLyricsUnlockReady(doc)
          } catch {
            // The unlock handshake is best-effort.
          }
        })()
      })
    return () => {
      alive = false
      void listener.then(stop => stop())
    }
  }, [])
  return (
    <div className="floating-unlock-window">
      <button
        type="button"
        aria-label="解锁悬浮歌词"
        disabled={busy}
        title={error || '解锁悬浮歌词'}
        onClick={() => {
          setBusy(true)
          setError('')
          void documentSession()
            .then(document => (document ? commands.floatingLyricsUnlock(document) : undefined))
            .catch(() => setError('解锁失败，请重试或在设置中解锁'))
            .finally(() => setBusy(false))
        }}
      >
        <LockKeyholeOpen size={15} />
        <span>解锁</span>
      </button>
    </div>
  )
}

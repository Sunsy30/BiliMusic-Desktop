// @vitest-environment jsdom
import {afterEach, beforeAll, expect, test, vi} from 'vitest'
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {useState} from 'react'
import {MetadataDialog} from '../src/features/library/MetadataDialog'
import {LyricsChooser} from '../src/features/lyrics/LyricsChooser'
import {installWindowShortcuts} from '../src/app/windowShortcuts'
import {installOverlayBack} from '../src/shared/overlayStack'
import {updateStoredMetadata} from '../src/services/desktopApi'
vi.mock('../src/services/desktopApi', async importOriginal => ({...(await importOriginal<typeof import('../src/services/desktopApi')>()), updateStoredMetadata: vi.fn()}))
beforeAll(() => {
  installOverlayBack()
  return installWindowShortcuts()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
for (const reduced of [false, true]) {
  for (const lyrics of [false, true]) {
    test(`${lyrics ? 'lyrics' : 'metadata'} Escape then Enter closes once without writes (reduce=${reduced})`, async () => {
      vi.stubGlobal('localStorage', {getItem: () => null})
      vi.stubGlobal('matchMedia', (media: string) => ({matches: reduced && media.includes('reduced-motion'), addEventListener() {}, removeEventListener() {}}))
      const close = vi.fn(),
        search = vi.fn(),
        save = vi.fn()
      const client = new QueryClient()
      function Editor() {
        const [open, setOpen] = useState(false)
        const onClose = () => {
          close()
          setOpen(false)
        }
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              打开
            </button>
            {open &&
              (lyrics ? (
                <LyricsChooser
                  title="歌曲"
                  artist=""
                  onTitle={vi.fn()}
                  onArtist={vi.fn()}
                  loading={false}
                  searched={false}
                  error=""
                  warning=""
                  candidates={[]}
                  sources={[]}
                  activeSource=""
                  onSource={vi.fn()}
                  stored={null}
                  onSearch={search}
                  onChoose={vi.fn()}
                  onClose={onClose}
                  saving={false}
                  onClear={vi.fn()}
                  manualOpen
                  manualText="text"
                  onManualOpen={vi.fn()}
                  onManualText={vi.fn()}
                  onImport={save}
                />
              ) : (
                <MetadataDialog track={{id: 'song', source: {provider: 'bilibili', bvid: 'BV1', cid: 42, page: 1}, title: '歌曲', titleOverridden: true, durationSeconds: 123, liked: false}} onClose={onClose} onSaved={save} />
              ))}
          </>
        )
      }
      const view = render(
        <QueryClientProvider client={client}>
          <Editor />
        </QueryClientProvider>
      )
      const trigger = view.getByText('打开')
      trigger.focus()
      fireEvent.click(trigger)
      const input = view.getByLabelText(lyrics ? '歌词搜索歌曲名' : '歌曲名')
      input.focus()
      fireEvent.keyDown(input, {key: 'Escape'})
      if (!reduced) {
        // Simulate old engines which accept keyboard and implicit form submit despite inert.
        expect(input.closest('[inert]') !== null).toBe(true)
        expect(fireEvent.keyDown(input, {key: 'Enter'})).toBe(false)
        expect(view.container.querySelectorAll('form')).toHaveLength(lyrics ? 2 : 1)
        for (const form of view.container.querySelectorAll('form')) fireEvent.submit(form)
      }
      await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
      expect(search).not.toHaveBeenCalled()
      expect(updateStoredMetadata).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      expect(document.activeElement === trigger).toBe(true)
      client.clear()
    })
  }
}

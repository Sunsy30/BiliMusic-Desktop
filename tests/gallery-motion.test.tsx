// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {StrictMode} from 'react'
import {act, cleanup, render} from '@testing-library/react'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {CompositionPreview} from '../src/features/settings/CompositionPreview'
import {stylePages, type StylePackage} from '../src/features/settings/pluginStylePages'
import {usePlayerStore} from '../src/features/player/playerStore'
import {getSharedVisualScheduler} from '../src/features/visual/sampler'

function dream(platform = 'ios') {
  const dir = 'plugins/desktop/bilimusic-examples.dream'
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'))
  const manifest: StylePackage['manifest'] = read('manifest.json')
  const documents: StylePackage['documents'] = {}
  for (const [kind, items] of Object.entries(manifest.contributes ?? {})) {
    for (const item of items) documents[[manifest.id, kind, item.id].join('/')] = read(item.entry)
  }
  const page = stylePages({manifest, documents}, platform, false)[0]
  if (page?.kind !== 'layout') throw new Error('No gallery layout')
  return page.props
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

// jsdom has no canvas backend. Exercise the stage's normal DOM fallback.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await vi.dynamicImportSettled()
  vi.restoreAllMocks()
})

test('gallery paints the declared line and word effects, changes lines and freezes without modifying the real player', () => {
  vi.useFakeTimers()
  const player = usePlayerStore.getState()
  const props = dream()
  const view = (demoPlaying: boolean) => (
    <StrictMode>
      <CompositionPreview {...props} demoPlaying={demoPlaying} />
    </StrictMode>
  )
  const {container, rerender, unmount} = render(view(true))
  const line = () => container.querySelector<HTMLElement>('[data-stage-active]')
  const progress = () => Array.from(line()?.querySelectorAll<HTMLElement>('[data-stage-word]') ?? [], el => el.style.getPropertyValue('--word-progress')).join()
  const time = () => container.querySelector('.visual-host-progress')?.textContent
  expect(line()?.textContent).toBe('星光落在水面')
  expect(progress()).toContain('%')
  const start = progress()
  const initialTime = time()
  advance(1200)
  expect(progress()).not.toBe(start)
  expect(time()).not.toBe(initialTime)
  const middle = line()?.style.transform
  advance(1600)
  const exit = line()?.style.transform
  expect(exit).not.toBe(middle)
  advance(300)
  expect(line()?.textContent).toBe('夜色渐渐温柔')
  expect(line()?.style.transform).not.toBe(exit)
  rerender(view(false))
  expect(progress()).toContain('%')
  const paused = [progress(), time(), line()?.style.transform]
  advance(4300)
  expect([progress(), time(), line()?.style.transform]).toEqual(paused)
  rerender(view(true))
  advance(1100)
  expect(progress()).not.toBe(paused[0])
  unmount()
  expect(getSharedVisualScheduler().getStats().subscribers).toBe(0)
  expect(usePlayerStore.getState() === player).toBe(true)
})

test('hidden views, reduced motion and editor previews never advance the gallery timeline', () => {
  vi.useFakeTimers()
  const props = dream('windows')
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const {container, rerender} = render(<CompositionPreview {...props} />)
  const time = () => container.querySelector('.visual-host-progress')?.textContent
  const start = time()
  expect(start).toBeTruthy()
  advance(2400)
  expect(time()).toBe(start)
  visibility.mockReturnValue(false)
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  advance(1600)
  expect(time()).not.toBe(start)
  rerender(<CompositionPreview key="reduced" {...props} snapshot={{...props.snapshot, reducedMotion: true}} />)
  const reduced = time()
  advance(4300)
  expect(time()).toBe(reduced)
  rerender(<CompositionPreview key="editor" {...props} sampleQueue={undefined} />)
  const editor = time()
  advance(4300)
  expect(time()).toBe(editor)
  expect(getSharedVisualScheduler().getStats().subscribers).toBe(0)
})

import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'

describe('R46 real composition entry wiring', () => {
  test('App reuses one dialog from the built-in play menu and existing external layout actions', async () => {
    const app = await readFile(new URL('../src/app/App.tsx', import.meta.url), 'utf8')
    expect(app).toContain("onCustomize={surface.entry.kind === 'plugin' ? () => openCompositionEditor(surface.target) : undefined}")
    expect(app).toContain("onCustomizeComposition={surface.entry.kind === 'builtin' ? () => openCompositionEditor(surface.target) : undefined}")
    expect(app).toContain('onClose={closeCompositionEditor}')
    expect(app).toContain('initialTarget: compositionEditorTarget')
    expect(app).not.toContain("surface.entry.kind === 'builtin' ? () => setCompositionEditorOpen(true)")
  })

  test('LyricsView places the default entry in the existing playback menu', async () => {
    const view = await readFile(new URL('../src/features/lyrics/LyricsView.tsx', import.meta.url), 'utf8')
    expect(view).toContain('readonly onCustomizeComposition?: () => void')
    expect(view).toContain('{onCustomizeComposition && (')
    expect(view).toContain('自定义播放搭配')
    expect(view).toContain('onCustomizeComposition()')
  })

  test('large-screen settings and player expose the shared editor with focusable large entries', async () => {
    const [settings, player] = await Promise.all([readFile(new URL('../src/large-screen/Settings.tsx', import.meta.url), 'utf8'), readFile(new URL('../src/large-screen/Player.tsx', import.meta.url), 'utf8')])
    expect(settings).toContain("import {PlayerCompositionSettings} from '../features/settings/PlayerCompositionSettings'")
    expect(settings).toContain('<PlayerCompositionSettings large />')
    expect(player).toContain("import {CompositionEditorDialog} from '../features/settings/PlayerCompositionSettings'")
    expect(player).toContain('data-focus="player-composition"')
    expect(player).toContain("initialTarget={largeSurface?.target ?? 'layout:large-screen'}")
    expect(player).toContain('onClose={() => setCompositionOpen(false)}')
    expect(player).not.toContain('../app/')
  })

  test('large-screen entry keeps the phone composition stylesheet out of its import path', async () => {
    const [settings, player, main] = await Promise.all([readFile(new URL('../src/large-screen/Settings.tsx', import.meta.url), 'utf8'), readFile(new URL('../src/large-screen/Player.tsx', import.meta.url), 'utf8'), readFile(new URL('../src/large-screen/main.tsx', import.meta.url), 'utf8')])
    for (const source of [settings, player, main]) expect(source).not.toContain('visual-composition.css')
  })
})

// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {cleanup, fireEvent, render, screen} from '@testing-library/react'
import postcss, {type AtRule, type Declaration, type Rule} from 'postcss'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {CompositionPresetBar} from '../src/features/settings/CompositionEditorPanels'

const LONG_LABEL = '满船清梦 · clear.dream · 一个很长很长的已安装预设名称，用来确认窄屏和大字号下仍能完整换行显示'
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

function installScrollIntoView() {
  const mock = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable: true, writable: true, value: mock})
  return mock
}

function rect(left: number, width: number): DOMRect {
  return {x: left, y: 0, left, top: 0, width, height: 44, right: left + width, bottom: 44, toJSON: () => ({})} as DOMRect
}

function declarations(rule: Rule): Record<string, string> {
  return Object.fromEntries((rule.nodes ?? []).filter((node): node is Declaration => node.type === 'decl').map(node => [node.prop, node.value] as const))
}

afterEach(() => {
  cleanup()
  if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
  else delete (HTMLElement.prototype as unknown as {scrollIntoView?: unknown}).scrollIntoView
})

describe('R46 composition preset bar focus visibility', () => {
  test('every preset button reveals itself with nearest alignment on keyboard focus', () => {
    const scrollIntoView = installScrollIntoView()
    const onDefault = vi.fn()
    const onMine = vi.fn()
    const onSelect = vi.fn()
    render(<CompositionPresetBar value="clear.dream/presets/player" installed={[{value: 'clear.dream/presets/player', label: LONG_LABEL}]} disabled={false} onDefault={onDefault} onMine={onMine} onSelect={onSelect} />)

    const buttons = screen.getAllByRole('button')
    expect(buttons.map(button => button.textContent)).toEqual(['默认', '我的搭配', LONG_LABEL])
    expect(buttons[2].getAttribute('title')).toBe(LONG_LABEL)
    expect(buttons[2].getAttribute('aria-pressed')).toBe('true')

    for (const button of buttons) {
      scrollIntoView.mockClear()
      fireEvent.focus(button)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView).toHaveBeenCalledWith({block: 'nearest', inline: 'nearest'})
    }
  })

  test('focus reveal keeps the focused preset inside the track with space for the focus ring', () => {
    const scrollIntoView = installScrollIntoView()
    const {container} = render(<CompositionPresetBar value="clear.dream/presets/player" installed={[{value: 'clear.dream/presets/player', label: LONG_LABEL}]} disabled={false} onDefault={() => undefined} onMine={() => undefined} onSelect={() => undefined} />)
    const track = container.querySelector<HTMLElement>('.composition-preset-track')
    const button = screen.getByRole('button', {name: LONG_LABEL})
    if (!track) throw new Error('missing preset track')

    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(rect(12, 296))
    const buttonRect = vi.spyOn(button, 'getBoundingClientRect')

    buttonRect.mockReturnValue(rect(171.81, 180.02))
    fireEvent.focus(button)
    expect(scrollIntoView).toHaveBeenLastCalledWith({block: 'nearest', inline: 'nearest'})
    expect(track.scrollLeft).toBeCloseTo(351.83 - (308 - 6))

    track.scrollLeft = 80
    buttonRect.mockReturnValue(rect(6, 160))
    fireEvent.blur(button)
    fireEvent.focus(button)
    expect(track.scrollLeft).toBeCloseTo(80 - (18 - 6))
  })

  test('preset styles keep long labels wrapped, scaled by text tokens and capped to the narrow viewport', async () => {
    const root = postcss.parse(await readFile(resolve(process.cwd(), 'src/styles/composition-editor.css'), 'utf8'))
    const track = root.nodes.find((node): node is Rule => node.type === 'rule' && node.selector === '.composition-preset-track')
    expect(track).toBeDefined()
    if (!track) throw new Error('missing preset track rule')
    const trackStyle = declarations(track)
    expect(trackStyle['overflow-x']).toBe('auto')
    expect(trackStyle['overflow-y']).toBe('hidden')
    expect(trackStyle.padding).toBe('4px 4px 6px')

    const preset = root.nodes.find((node): node is Rule => node.type === 'rule' && node.selector === '.composition-preset.ui-btn')
    expect(preset).toBeDefined()
    if (!preset) throw new Error('missing preset button rule')
    const presetStyle = declarations(preset)
    expect(presetStyle['font-size']).toBe('var(--text-11)')
    expect(presetStyle['max-width']).toBe('220px')
    expect(presetStyle['white-space']).toBe('normal')
    expect(presetStyle['overflow-wrap']).toBe('break-word')
    expect(presetStyle['word-break']).toBe('normal')

    const narrow = root.nodes.find((node): node is AtRule => node.type === 'atrule' && node.name === 'media' && node.params.includes('max-width: 480px'))
    expect(narrow).toBeDefined()
    if (!narrow) throw new Error('missing narrow media query')
    const narrowPreset = (narrow.nodes ?? []).find((node): node is Rule => node.type === 'rule' && node.selector === '.composition-preset.ui-btn')
    expect(narrowPreset).toBeDefined()
    if (!narrowPreset) throw new Error('missing narrow preset rule')
    expect(declarations(narrowPreset)['max-width']).toBe('calc(100vw - 80px)')
  })
})

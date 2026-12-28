import {useEffect, useRef, useState} from 'react'
import {PictureInPicture2} from '../../shared/icons'
import {readWidgetDensity, setWidgetDensity, type WidgetDensity} from '../../services/widgetDensity'
import {readWidgetLayout, setWidgetLayout, type WidgetLayout} from '../../services/widgetLayout'
import {readWidgetLyricMode, setWidgetLyricMode, type WidgetLyricMode} from '../../services/widgetLyricMode'
import {SettingsDisclosure} from './SettingsDisclosure'

const choices: {density: WidgetDensity; label: string}[] = [
  {density: 'compact', label: '紧凑'},
  {density: 'standard', label: '标准'},
  {density: 'roomy', label: '舒展'}
]

const labels: Record<WidgetDensity, string> = {compact: '紧凑', standard: '标准', roomy: '舒展'}

const notes: Record<WidgetDensity, string> = {
  compact: '按设计尺寸显示，四周的留白跟着桌面走。',
  standard: '封面和文字放大一点，桌面把组件画得略小时选这档。',
  roomy: '放大封面和文字，把桌面给的格子铺满。'
}

const lyricChoices: {mode: WidgetLyricMode; label: string}[] = [
  {mode: 'original', label: '原文'},
  {mode: 'translation', label: '译文'},
  {mode: 'bilingual', label: '双语'}
]

const lyricLabels: Record<WidgetLyricMode, string> = {original: '原文', translation: '译文', bilingual: '双语'}

const lyricNotes: Record<WidgetLyricMode, string> = {
  original: '显示当前歌词原文。',
  translation: '显示当前歌词译文，没有译文时显示原文。',
  bilingual: '宽组件第一行显示原文，第二行显示译文；没有译文时只显示原文歌词。'
}

const layoutChoices: {layout: WidgetLayout; label: string}[] = [
  {layout: 'standard', label: '标准'},
  {layout: 'longLyrics', label: '长歌词'}
]

const layoutLabels: Record<WidgetLayout, string> = {standard: '标准布局', longLyrics: '长歌词'}

const layoutNotes: Record<WidgetLayout, string> = {
  standard: '保留当前布局：歌名下方一行歌词，底部显示时间和进度条。',
  longLyrics: '歌词移到原进度条位置，最多两行；封面内侧显示进度环。vivo 原子组件保持原样。'
}

function useWidgetPreference<T extends string>(label: string, read: () => Promise<T>, save: (next: T) => Promise<void>) {
  const [value, setValue] = useState<T>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    let active = true
    void read()
      .then(
        result => {
          if (active) setValue(result)
        },
        () => {
          if (active) setError(`无法读取${label}`)
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      mounted.current = false
      active = false
    }
  }, [label, read])
  async function choose(next: T) {
    if (busy || next === value) return
    setBusy(true)
    setError('')
    try {
      await save(next)
      if (mounted.current) setValue(next)
    } catch {
      if (mounted.current) setError(`无法保存${label}`)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return {value, busy, error, choose}
}

/** Some launchers draw widgets smaller than the cell they report (One UI ~0.83), and the size a
 * widget can read back is the cell, not the view, so the fill cannot be derived at bind time.
 * The user picks the density instead. */
export function WidgetSettings({large = false}: Readonly<{large?: boolean}>) {
  const size = useWidgetPreference('小组件尺寸', readWidgetDensity, setWidgetDensity)
  const layout = useWidgetPreference('小组件布局', readWidgetLayout, setWidgetLayout)
  const lyrics = useWidgetPreference('歌词内容', readWidgetLyricMode, setWidgetLyricMode)
  const {value: density} = size
  const {value: widgetLayout} = layout
  const {value: lyricMode} = lyrics
  const summary = [density && labels[density], widgetLayout && layoutLabels[widgetLayout], lyricMode && lyricLabels[lyricMode]].filter(Boolean).join(' · ')
  const error = [size.error, layout.error, lyrics.error].filter(Boolean).join('，')
  return (
    <SettingsDisclosure className="widget-density-setting" icon={<PictureInPicture2 aria-hidden="true" />} title="桌面小组件" description={summary ? `当前 ${summary}` : error || '读取中…'} summaryFocus={large ? 'settings-widget-disclosure' : undefined}>
      <div className="theme-options" role="group" aria-label="小组件尺寸">
        {choices.map(choice => (
          <button key={choice.density} type="button" className={density === choice.density ? 'selected' : undefined} aria-pressed={density === choice.density} data-focus={large ? `settings-widget-${choice.density}` : undefined} disabled={size.busy} onClick={() => void size.choose(choice.density)}>
            <span>{choice.label}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{density ? notes[density] : ''} 桌面把组件画得比格子小时往上调一档。</p>
      <small className="widget-mode-label">小组件布局</small>
      <div className="theme-options" role="group" aria-label="小组件布局">
        {layoutChoices.map(choice => (
          <button key={choice.layout} type="button" className={widgetLayout === choice.layout ? 'selected' : undefined} aria-pressed={widgetLayout === choice.layout} data-focus={large ? `settings-widget-layout-${choice.layout}` : undefined} disabled={layout.busy} onClick={() => void layout.choose(choice.layout)}>
            <span>{choice.label}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{widgetLayout ? `${layoutNotes[widgetLayout]} 仅宽组件（2×4）生效。` : ''}</p>
      <small className="widget-mode-label">歌词内容</small>
      <div className="theme-options" role="group" aria-label="小组件歌词">
        {lyricChoices.map(choice => (
          <button key={choice.mode} type="button" className={lyricMode === choice.mode ? 'selected' : undefined} aria-pressed={lyricMode === choice.mode} data-focus={large ? `settings-widget-lyric-${choice.mode}` : undefined} disabled={lyrics.busy} onClick={() => void lyrics.choose(choice.mode)}>
            <span>{choice.label}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{lyricMode ? `${lyricNotes[lyricMode]} 宽组件（2×4）显示歌词，方形组件（2×2）不显示。` : ''}</p>
      {error && (
        <p className="settings-disclosure-note" role="alert">
          {error}
        </p>
      )}
    </SettingsDisclosure>
  )
}

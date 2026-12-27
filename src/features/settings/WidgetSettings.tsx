import {useEffect, useState} from 'react'
import {PictureInPicture2} from '../../shared/icons'
import {readWidgetDensity, setWidgetDensity, type WidgetDensity} from '../../services/widgetDensity'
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
  bilingual: '宽组件第一行显示原文，第二行显示译文；没有译文时按原文模式显示歌手和歌词。'
}

/** Some launchers draw widgets smaller than the cell they report (One UI ~0.83), and the size a
 * widget can read back is the cell, not the view, so the fill cannot be derived at bind time.
 * The user picks the density instead. */
export function WidgetSettings({large = false}: Readonly<{large?: boolean}>) {
  const [density, setDensity] = useState<WidgetDensity | undefined>(undefined)
  const [lyricMode, setLyricMode] = useState<WidgetLyricMode | undefined>(undefined)
  const [error, setError] = useState('')
  useEffect(() => {
    void Promise.all([readWidgetDensity(), readWidgetLyricMode()])
      .then(([nextDensity, nextMode]) => {
        setDensity(nextDensity)
        setLyricMode(nextMode)
      })
      .catch(() => setError('无法读取小组件设置'))
  }, [])
  const choose = (next: WidgetDensity) => {
    setDensity(next)
    setError('')
    void setWidgetDensity(next).catch(() => setError('无法保存小组件设置'))
  }
  const chooseLyric = (next: WidgetLyricMode) => {
    setLyricMode(next)
    setError('')
    void setWidgetLyricMode(next).catch(() => setError('无法保存小组件设置'))
  }
  const loading = density === undefined || lyricMode === undefined
  return (
    <SettingsDisclosure className="widget-density-setting" icon={<PictureInPicture2 aria-hidden="true" />} title="桌面小组件" description={loading ? '读取中…' : `当前 ${labels[density]} · ${lyricLabels[lyricMode]}`} summaryFocus={large ? 'settings-widget-disclosure' : undefined}>
      <div className="theme-options" role="group" aria-label="小组件尺寸">
        {choices.map(choice => (
          <button key={choice.density} type="button" className={density === choice.density ? 'selected' : undefined} aria-pressed={density === choice.density} data-focus={large ? `settings-widget-${choice.density}` : undefined} onClick={() => choose(choice.density)}>
            <span>{choice.label}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{density ? notes[density] : ''} 桌面把组件画得比格子小时往上调一档。</p>
      <small className="widget-mode-label">歌词内容</small>
      <div className="theme-options" role="group" aria-label="小组件歌词">
        {lyricChoices.map(choice => (
          <button key={choice.mode} type="button" className={lyricMode === choice.mode ? 'selected' : undefined} aria-pressed={lyricMode === choice.mode} data-focus={large ? `settings-widget-lyric-${choice.mode}` : undefined} onClick={() => chooseLyric(choice.mode)}>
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

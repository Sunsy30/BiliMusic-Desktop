import {TrustedSurface} from '../../shared/trustedSurface'
import {SettingsDisclosure} from './SettingsDisclosure'
import {useEffect, useMemo, useRef, useState, type CSSProperties} from 'react'
import {useStore} from 'zustand'
import {ImagePlus, Palette, RotateCcw} from '../../shared/icons'
import {sampleAppBackground} from '../plugins/theme'
import {activeCustomization, center, defaultsFor, ranges, selectedPhoto, type Photo, type Preferences, type Orientation} from '../plugins/themePersonalization'
import {importThemeImage} from './themeImageCropModel'
import {ThemeImageCrop} from './ThemeImageCrop'
import './theme-personalization.css'

function aspectRatio() {
  return innerWidth / Math.max(1, innerHeight)
}
function previewSize(aspect: number) {
  const width = Math.min(360, Math.round(184 * aspect))
  return {maxWidth: width + 'px', paddingTop: 100 / aspect + '%'}
}

type Current = NonNullable<ReturnType<typeof activeCustomization.getState>['current']>
function ThemeOptions({settings}: {readonly settings: Current}) {
  const {prefs, owner, doc, mode, save} = settings
  const photo = selectedPhoto(prefs, mode)
  const slot = prefs.photos[mode] ? mode : 'shared'
  const label = mode === 'light' ? '浅色' : '深色'
  const [aspect, setAspect] = useState(aspectRatio)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const onlyHere = useRef(false)
  const importRef = useRef({id: 0})
  const imageTitle = photo ? '更换图片' : '选择图片'
  const imageSlot = slot === mode ? '仅用于' + label + '模式' : '共用图片'
  const framing = aspect <= 1 ? '竖屏取景' : '横屏取景'
  const orientation: Orientation = aspect <= 1 ? 'portrait' : 'landscape'
  const defaults = useMemo(() => defaultsFor(doc, mode), [doc, mode])
  const controls = doc.customization?.controls ?? []
  const {maxWidth, paddingTop} = previewSize(aspect)
  useEffect(() => {
    const pending = importRef.current
    const resize = () => setAspect(aspectRatio())
    window.addEventListener('resize', resize)
    return () => {
      pending.id++
      window.removeEventListener('resize', resize)
    }
  }, [])

  function replacePhoto(next: Photo | undefined) {
    const photos = {...prefs.photos}
    if (next) photos[slot] = next
    else delete photos[slot]
    save({...prefs, photos})
  }

  function pick(single: boolean) {
    onlyHere.current = single
    input.current?.click()
  }
  async function select(file: File) {
    const id = ++importRef.current.id
    const target = onlyHere.current ? mode : 'shared'
    setBusy(true)
    setError('')
    let url = ''
    try {
      const blob = await importThemeImage(file)
      url = URL.createObjectURL(blob)
      const [bytes, sample] = await Promise.all([new Response(blob).arrayBuffer(), sampleAppBackground(document, url)])
      const current = activeCustomization.getState().current
      if (importRef.current.id !== id || current?.owner !== owner || current.mode !== mode) return
      if (!sample) throw new Error('无法显示该图片')
      const next: Preferences = {...current.prefs, photos: {...current.prefs.photos, [target]: {url, bytes, crops: {}, accent: sample.backdrop}}}
      save(next)
      settings.flush()
      url = ''
      setEditing(true)
    } catch (reason) {
      if (importRef.current.id === id) setError(reason instanceof Error ? reason.message : '无法导入，请更换图片')
    } finally {
      if (url) URL.revokeObjectURL(url)
      if (importRef.current.id === id) setBusy(false)
    }
  }
  function commit(next: Preferences) {
    save(next)
    settings.flush()
  }
  if (settings.unavailable) return <p role="alert">{settings.error}</p>
  return (
    <section className="theme-personal" aria-label="背景图片与效果" data-host-trusted="">
      <div className="theme-personal-head">
        <strong>背景效果</strong>
        <button className="ui-btn ui-btn-ghost" type="button" data-focus="theme-adjust-reset" disabled={!Object.keys(prefs.values).length} onClick={() => commit({...prefs, values: {}})}>
          <RotateCcw size={15} aria-hidden="true" />
          重置参数
        </button>
      </div>
      <small className="theme-personal-paused">系统显示偏好已暂停背景效果，设置仍会保留。</small>
      {editing && photo ? (
        <ThemeImageCrop url={photo.url} aspect={aspect} crop={photo.crops[orientation] ?? center} onChange={crop => replacePhoto({...photo, crops: {...photo.crops, [orientation]: crop}})} />
      ) : (
        <div className="theme-personal-sample" style={{maxWidth}} aria-hidden="true">
          <div style={{paddingTop}} />
          <div className="theme-personal-backdrop" />
          <div className="theme-personal-veil" />
          <div className="theme-personal-card">
            <Palette size={19} />
            <span>外观</span>
          </div>
          <div className="theme-personal-bar">
            <i />
            <i />
            <i />
          </div>
        </div>
      )}
      {doc.customization?.background && (
        <>
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            ref={input}
            hidden
            onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void select(file)
            }}
          />
          <div className="theme-personal-actions">
            <button type="button" className="ui-btn ui-btn-secondary" data-focus="theme-image" disabled={busy} onClick={() => pick(slot === mode)}>
              <ImagePlus size={17} aria-hidden="true" />
              {busy ? '处理中…' : imageTitle}
            </button>
            {photo && (
              <button
                type="button"
                className="ui-btn ui-btn-secondary"
                disabled={busy}
                data-focus="theme-crop"
                onClick={() => {
                  settings.flush()
                  setEditing(!editing)
                }}
              >
                {editing ? '完成取景' : '调整取景'}
              </button>
            )}
          </div>
          <small>{photo ? imageSlot + ' · ' + framing : '支持 JPG、PNG、WebP'} · 仅保存在本机</small>
          {error && <small role="alert">{error}</small>}
        </>
      )}
      {controls.map(key => {
        if (key === 'accentFromImage')
          return (
            photo && (
              <div key={key} className="theme-personal-head">
                跟随图片取色
                <button type="button" aria-label="跟随图片取色" data-focus="theme-accent" role="switch" className="auto-resume-switch" aria-checked={!!prefs.values[key]} onClick={() => commit({...prefs, values: {...prefs.values, [key]: !prefs.values[key]}})}>
                  <span aria-hidden="true" />
                </button>
              </div>
            )
          )
        const [title, max, unit] = ranges[key]
        const value = prefs.values[key] ?? defaults[key]
        return (
          <label key={key} className="theme-personal-range">
            <span>{title}</span>
            <input
              type="range"
              onPointerUp={settings.flush}
              onKeyUp={settings.flush}
              onBlur={settings.flush}
              aria-label={title}
              data-focus={'theme-adjust-' + key}
              min={0}
              max={max}
              style={{'--range-fill': (100 * value) / max + '%'} as CSSProperties}
              value={value}
              aria-valuetext={value + unit}
              onChange={event => save({...prefs, values: {...prefs.values, [key]: Number(event.target.value)}})}
            />
            <span>
              {value}
              {unit}
            </span>
          </label>
        )
      })}
      {photo && (
        <div className="theme-personal-actions">
          {slot === 'shared' && (
            <button type="button" className="ui-btn ui-btn-ghost" data-focus="theme-separate" disabled={busy} onClick={() => pick(true)}>
              为{label}模式单独选图
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost"
            data-focus="theme-remove"
            disabled={busy}
            onClick={() => {
              replacePhoto(undefined)
              settings.flush()
              setEditing(false)
            }}
          >
            {slot === mode ? '移除' + label + '专用图' : '移除共用图'}
          </button>
        </div>
      )}
      {settings.error && <small role="alert">{settings.error}</small>}
    </section>
  )
}

export function WallpaperSetting() {
  const current = useStore(activeCustomization, state => state.current)
  if (!current) return null
  const {owner, mode} = current
  return (
    <TrustedSurface.Provider value={true}>
      <SettingsDisclosure key={owner.plugin} summaryFocus="plugin-wallpaper" icon={<ImagePlus aria-hidden="true" />} title={owner.title ?? '自定义壁纸'} description="选择背景图片，调整取景、模糊和不透明度">
        <ThemeOptions key={[owner.version, owner.theme.id, mode].join(':')} settings={current} />
      </SettingsDisclosure>
    </TrustedSurface.Provider>
  )
}

import {invoke} from '@tauri-apps/api/core'
import {Component, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject} from 'react'
import {createPortal} from 'react-dom'
import {type IconThemeDocument} from '../../../packages/plugin-sdk/theme.mjs'
import {AppIcon, ChevronLeft, ChevronRight, Disc, Heart, ICON_SLOTS, Library, ListMusic, Pause, Play, Puzzle, SkipBack, SkipForward} from '../../shared/icons'
import {swipeAxis, trackSwipeDirection} from '../../shared/gestureRelease'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {createExtensionTheme, type InstalledTheme} from '../plugins/theme'
import {CompositionPreview} from './CompositionPreview'
import {stylePages, type PreviewTheme, type StylePackage} from './pluginStylePages'
import {PluginIconThemeChoices} from './PluginIconThemeChoices'
import '../../styles/composition-editor.css'
import '../lyrics/lyrics-backdrop.css'
import './plugin-style-preview.css'

type Pages = ReturnType<typeof stylePages>
type Props = {plugin: string; version: string; platform: string}
const pending = new Map<string, Promise<StylePackage>>()

function requestPreview(pluginId: string, version: string) {
  const key = pluginId + ':' + version
  const current = pending.get(key)
  if (current) return current
  const request = invoke<StylePackage>('extension_style_preview', {pluginId, version}).finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}

export function PluginStylePreview({plugin, version, platform}: Readonly<Props>) {
  const [pages, setPages] = useState<Pages>()
  useEffect(() => {
    let alive = true
    let stop: (() => void) | undefined
    void requestPreview(plugin, version)
      .then(bundle => {
        if (!alive) return
        if (bundle.manifest.id !== plugin || bundle.manifest.version !== version) return setPages([])
        const update = () => setPages(stylePages(bundle, platform, document.documentElement.dataset.theme === 'dark'))
        const query = window.matchMedia?.(reducedMotion)
        if (query && bundle.manifest.contributes?.layouts?.length) stop = subscribeMediaQuery(query, update)
        return update()
      })
      .catch(() => {
        if (alive) setPages([])
      })
    return () => {
      alive = false
      stop?.()
    }
  }, [plugin, version, platform])
  if (!pages?.length)
    return (
      <>
        {!pages && (
          <p className="plugin-message" role="status">
            正在加载预览…
          </p>
        )}
        {pages && <PluginIconThemeChoices plugin={plugin} />}
      </>
    )
  return <Gallery pages={pages} plugin={plugin} version={version} platform={platform} />
}

class PageBoundary extends Component<{children: ReactNode}, {failed: boolean}> {
  state = {failed: false}
  static getDerivedStateFromError() {
    return {failed: true}
  }
  render() {
    return this.state.failed ? <p className="plugin-message">此页暂时无法预览</p> : this.props.children
  }
}

const reducedMotion = '(prefers-reduced-motion: reduce)'
type ThemeRequests = Map<string, Promise<InstalledTheme>>

function useDemoVisibility(viewport: RefObject<HTMLDivElement | null>) {
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!viewport.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(viewport.current)
    return () => observer.disconnect()
  }, [viewport])
  return visible
}

function usePreviewSwipe(step: (offset: number) => void) {
  type DragEvent = PointerEvent<HTMLDivElement>
  const drag = useRef<{id: number; x: number; y: number; time: number; horizontal?: boolean} | null>(null)
  function reset(event: DragEvent) {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    event.currentTarget.style.removeProperty('--gallery-drag')
  }
  return {
    // Preserve native scrolling and zoom on WebKit versions without directional touch-action.
    style: globalThis.CSS?.supports?.('touch-action', 'pan-y pinch-zoom') ? {touchAction: 'pan-y pinch-zoom'} : undefined,
    onPointerDown(event: DragEvent) {
      if (event.pointerType === 'mouse' || !event.isPrimary) return
      drag.current = {id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp}
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    onPointerMove(event: DragEvent) {
      const start = drag.current
      if (!start || start.id !== event.pointerId) return
      const offset = event.clientX - start.x
      if (!start.horizontal) {
        const axis = swipeAxis(offset, event.clientY - start.y)
        if (axis === 'vertical') return reset(event)
        if (!axis) return
        start.horizontal = true
      }
      event.currentTarget.style.setProperty('--gallery-drag', Math.max(-72, Math.min(offset, 72)) + 'px')
    },
    onPointerUp(event: DragEvent) {
      const start = drag.current
      if (!start || start.id !== event.pointerId) return
      reset(event)
      if (!start.horizontal) return
      const direction = trackSwipeDirection(start.x - event.clientX, event.timeStamp - start.time)
      if (direction) step(direction)
    },
    onPointerCancel: reset,
    onLostPointerCapture: reset
  }
}

function Gallery({pages, plugin, version, platform}: Readonly<Props & {pages: Pages}>) {
  const [index, setIndex] = useState(0)
  const [library, setLibrary] = useState(false)
  const [requests] = useState<ThemeRequests>(() => new Map())
  const page = pages[index] ?? pages[0]
  const multiple = pages.length > 1
  const step = (offset: number) => setIndex(current => (current + offset + pages.length) % pages.length)
  const swipe = usePreviewSwipe(step)
  const viewport = useRef<HTMLDivElement>(null)
  const visible = useDemoVisibility(viewport)
  const [paused, setPaused] = useState(false)
  const canPlay = page.kind === 'layout' && !page.props.snapshot.reducedMotion && page.props.target !== 'layout:floating-lyrics'
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!multiple || platform === 'car' || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    step(event.key === 'ArrowLeft' ? -1 : 1)
  }
  const action = library ? '切换到播放页' : '切换到音乐库'
  const playback = paused ? '继续演示' : '暂停演示'
  return (
    <>
      <section className="plugin-section style-gallery" aria-label="实时预览">
        <div className="style-gallery-heading">
          <div className="style-gallery-caption">
            <h3>实时预览</h3>
            <span aria-live="polite" aria-atomic="true" title={page.title}>
              {page.title}
            </span>
          </div>
          {canPlay && (
            <button className="ui-btn ui-btn-ghost" type="button" onKeyDown={onKeyDown} data-focus="style-preview-demo" aria-label={playback} title={playback} onClick={() => setPaused(current => !current)}>
              {paused ? <Play size={17} /> : <Pause size={17} />}
            </button>
          )}
          {page.kind === 'theme' && (
            <button className="ui-btn ui-btn-ghost" type="button" onKeyDown={onKeyDown} data-focus="style-preview-scene" aria-label={action} title={action} onClick={() => setLibrary(current => !current)}>
              {library ? <Disc size={18} /> : <Library size={18} />}
            </button>
          )}
          {multiple && (
            <div className="style-gallery-pager" role="group" aria-label="预览翻页">
              <button className="ui-btn ui-btn-ghost" type="button" onKeyDown={onKeyDown} data-focus="style-preview-previous" aria-label="上一页预览" onClick={() => step(-1)}>
                <ChevronLeft size={18} />
              </button>
              <span>
                {index + 1} / {pages.length}
              </span>
              <button className="ui-btn ui-btn-ghost" type="button" onKeyDown={onKeyDown} data-focus="style-preview-next" aria-label="下一页预览" onClick={() => step(1)}>
                <ChevronRight size={18} />
              </button>
            </div>
          )}
        </div>
        <div className="style-gallery-viewport" ref={viewport} {...(multiple ? swipe : {})}>
          <PageBoundary key={index}>
            <div className="style-gallery-canvas" inert aria-hidden="true">
              {page.kind === 'layout' && <CompositionPreview {...page.props} demoPlaying={canPlay && visible && !paused} />}
              {page.kind === 'theme' && <ThemeFrame plugin={plugin} version={version} theme={page.theme} mode={page.mode} library={library} requests={requests} />}
              {page.kind === 'icons' && <IconGrid theme={page.theme} />}
            </div>
          </PageBoundary>
        </div>
      </section>
      <PluginIconThemeChoices plugin={plugin} galleryVersion={pages.some(p => p.kind === 'icons') ? version : undefined} galleryIcon={page.kind === 'icons' ? page : undefined} />
    </>
  )
}

function IconGrid({theme}: Readonly<{theme: IconThemeDocument}>) {
  const slots = [...new Set<(typeof ICON_SLOTS)[number]>(['play', 'pause', 'skip-back', 'skip-forward', 'heart', 'list-music', 'home', 'library', 'search', 'settings', ...ICON_SLOTS])].filter(slot => theme.icons[slot]).slice(0, 24)
  return (
    <div className="style-icon-grid">
      {slots.map(slot => (
        <AppIcon name={slot} key={slot} theme={theme} size={26} fallback={Puzzle} />
      ))}
    </div>
  )
}

// The production engine targets :root. A blank, scriptless document lets us
// reuse its selectors, fonts and material rules without touching the app root.
type FrameProps = {plugin: string; version: string; theme: PreviewTheme; mode: 'light' | 'dark'; library: boolean; requests: ThemeRequests}

function ThemeFrame({plugin, version, theme, mode, library, requests}: Readonly<FrameProps>) {
  const [loaded, setLoaded] = useState<InstalledTheme>()
  // Demand-load binary assets for the visible theme only. The gallery owns
  // the cache so switching modes reuses the request and closing releases it.
  useEffect(() => {
    if (theme.hasAssets !== true) return
    let alive = true
    let request = requests.get(theme.id)
    if (!request) {
      request = invoke<InstalledTheme>('extension_style_preview_theme', {pluginId: plugin, version, themeId: theme.id})
      // Keep only the current and previous variants, even in a large pack.
      const oldest = requests.keys().next().value
      if (oldest && requests.size >= 2) requests.delete(oldest)
      requests.set(theme.id, request)
    }
    void request
      .then(result => {
        if (alive && result?.id === theme.id && result.assets) return setLoaded({...theme, assets: result.assets})
        return undefined
      })
      .catch(() => {
        // Keep the palette. Changing light/dark mode should not retry failed requests.
      })
    return () => {
      alive = false
    }
  }, [plugin, requests, theme, version])
  const active = loaded ?? theme
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null)
  const doc = frame?.contentDocument
  useLayoutEffect(() => {
    if (!doc) return
    const root = doc.documentElement
    root.setAttribute('data-platform', document.documentElement.dataset.platform ?? 'desktop')
    const styles = Array.from(document.head.querySelectorAll('link[rel="stylesheet"], style:not([data-extension-theme-styles])'), node => node.cloneNode(true) as HTMLElement)
    doc.head.append(...styles)
    return () => {
      for (const style of styles) style.remove()
    }
  }, [doc])
  useLayoutEffect(() => {
    if (!doc) return
    const root = doc.documentElement
    root.setAttribute('data-theme', mode)
    const renderer = createExtensionTheme(root, doc, {preview: true})
    const reduced = window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches || document.documentElement.dataset.layout === 'large'
    renderer.apply({plugin, version, theme: active}, false, reduced ? 'static' : true)
    root.toggleAttribute('data-cover', renderer.backdropSource === 'nowPlaying')
    return () => renderer.clear()
  }, [doc, mode, plugin, active, version])
  return (
    <>
      <iframe title="外观示例" tabIndex={-1} sandbox="allow-same-origin" ref={setFrame} />
      {doc && createPortal(<ThemeScene library={library} />, doc.body)}
    </>
  )
}

function ThemeLibrary() {
  return (
    <div className="style-scene-library">
      <strong>
        <Library size={17} theme={null} />
        我的音乐
      </strong>
      {['星河入梦', '晚风拂过山间', '水面微光'].map((title, index) => (
        <div className="style-scene-track" key={title} data-theme-part="track-row" data-current-row={index === 0 ? 'demo' : undefined}>
          <div data-theme-part="cover-frame" className="style-scene-cover" />
          <span>{title}</span>
          {index === 0 ? <Heart size={16} fill="currentColor" theme={null} /> : <small>{index === 1 ? '3:18' : '4:06'}</small>}
        </div>
      ))}
    </div>
  )
}

function ThemeScene({library}: Readonly<{library: boolean}>) {
  return (
    <div className="style-scene">
      <div className="theme-backdrop">
        <div className="theme-backdrop-image" />
      </div>
      <div className="style-scene-card" data-theme-part="card" data-theme-variant="group" data-material-role="surface" data-surface="group" data-scene={library ? 'library' : 'player'}>
        {library ? (
          <ThemeLibrary />
        ) : (
          <>
            <div className="style-scene-track" data-theme-part="track-row">
              <div data-theme-part="cover-frame" className="style-scene-cover" />
              <div>
                <strong>星河入梦</strong>
                <small>BiliMusic</small>
              </div>
              <Heart size={20} theme={null} />
            </div>
            <div className="style-scene-rail" />
            <div className="style-scene-controls">
              <ListMusic size={19} theme={null} />
              <span className="theme-control-icon" data-theme-icon="previous">
                <SkipBack size={18} theme={null} />
              </span>
              <span className="ui-btn ui-btn-primary" data-theme-part="button" data-theme-variant="primary">
                <span className="theme-control-icon" data-theme-icon="play">
                  <Play size={19} fill="currentColor" theme={null} />
                </span>
              </span>
              <span className="theme-control-icon" data-theme-icon="next">
                <SkipForward size={18} theme={null} />
              </span>
              <small>1:28</small>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

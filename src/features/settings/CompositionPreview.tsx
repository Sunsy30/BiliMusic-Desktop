import {appendLyricPathLayer, resolveLyricStage} from '../lyrics/lyricStageRuntime'
import {graphemeClusters, layoutClustersOnPath} from '../lyrics/lyricStage'
import {compileVisualEffect} from '../visual/compiler'
import {sampleCompiledPath} from '../visual/sampler'
import {useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject} from 'react'
import {Artwork} from '../../shared/Artwork'
import {ChevronDown, MoreHorizontal, Palette, Settings2} from '../../shared/icons'
import {SleepBadge} from '../player/SleepStatus'
import {VisualHostControl, type VisualHostCallbacks} from '../player/VisualHostControl'
import {VisualLayoutView, type VisualHostSlots} from '../visual/VisualLayoutView'
import {
  isBuiltinLayoutSurface,
  normalizeVisualLyricScale,
  resolveEffectiveVisualParams,
  resolveVisualEffectiveAppearance,
  resolveVisualSurfaceLayout,
  visualEffectiveTargetParams,
  type ResolvedButtonBindings,
  type VisualCatalogListing,
  type VisualComposition,
  type VisualCompositionState,
  type VisualSelectionSnapshot
} from '../visual/index'
import {VisualPreviewContext, useVisualPreviewContext} from '../visual/visualPreviewContext'
import {GalleryLyrics} from '../visual/GalleryLyrics'
import {usePreviewVisualPlayback, useVisualPlaybackSelector, type VisualPlaybackTrack} from '../visual/visualPlayback'
import {FloatingLyricsLayoutPreview} from '../lyrics/FloatingLyricsLayoutView'
import {buildFloatingLayoutModel, FLOATING_LAYOUT_SURFACE, floatingWindowSnapshot} from '../lyrics/floatingLyricsLayout'
import {previewExtensionManifest, previewWidthFor} from './compositionEditorData'
import './composition-preview.css'

export type CompositionPreviewProps = {
  readonly sampleQueue?: readonly VisualPlaybackTrack[]
  readonly demoPlaying?: boolean
  readonly page?: import('../../../packages/plugin-sdk/contract.mjs').LayoutPage
  readonly snapshot: VisualSelectionSnapshot
  readonly state: VisualCompositionState
  readonly device: string
  readonly catalog?: VisualCatalogListing
  readonly target: string
  readonly lyrics?: ReactNode
  readonly selectedRegion?: string
  readonly onSelectRegion?: (id: string) => void
  readonly buttonBindingEditing?: boolean
  readonly selectedButtonPosition?: string
  readonly highlightedButtonPositions?: readonly string[]
  readonly onSelectButtonPosition?: (positionId: string) => void
  readonly buttonBindings?: ResolvedButtonBindings
  readonly onPreviewWidthChange?: (width: number) => void
  readonly editScope?: 'device' | 'global'
  readonly lyricScale?: number
  readonly currentDevice?: boolean
}

type PreviewDimensions = {readonly width: number; readonly height: number}

const PREVIEW_HOST_CALLBACKS: VisualHostCallbacks = Object.freeze({
  onBack: () => undefined,
  onExpand: () => undefined
})

const BUILTIN_PAGE_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'player.view': 'lyrics-view',
  'player.topbar': 'lyrics-topbar',
  'player.album': 'lyrics-album-pane',
  'player.meta': 'lyrics-track-meta',
  'player.meta_action_row': 'lyrics-meta-actions',
  'player.dock': 'player-dock',
  'player.dock_track_group': 'dock-track-group',
  'player.dock_center': 'dock-center',
  'player.dock_controls': 'dock-controls',
  'player.dock_tools': 'dock-tools'
})

const BUILTIN_WINDOW_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'player.window_actions': 'mini-window-actions',
  'player.window_controls': 'mini-player-controls',
  'player.title': 'mini-player-info'
})

const BUILTIN_LARGE_NODE_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  'large.header': 'large-player-header',
  'large.header_actions': 'large-toolbar large-player-actions',
  'large.body': 'large-player-body',
  'large.info': 'large-player-info',
  'large.footer': 'large-player-footer',
  'large.extras': 'large-player-extras'
})

const LIVE_PREVIEW_DEVICES = new Set(['phone', 'tablet', 'desktop'])
const LIVE_PREVIEW_SURFACES = new Set(['player', 'compact-player', 'lyrics'])

function noopSubscribe(): () => void {
  return () => undefined
}

function subscribeWindowResize(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  window.addEventListener('resize', onStoreChange)
  return () => window.removeEventListener('resize', onStoreChange)
}

function readWindowViewportKey(): string {
  if (typeof window === 'undefined') return ''
  const width = Math.round(window.innerWidth)
  const height = Math.round(window.innerHeight)
  return width > 0 && height > 0 ? `${width}x${height}` : ''
}

function readEmptyViewportKey(): string {
  return ''
}

function parseViewportKey(key: string): PreviewDimensions | null {
  if (!key) return null
  const [widthText, heightText] = key.split('x')
  const width = Number(widthText)
  const height = Number(heightText)
  return width > 0 && height > 0 ? {width, height} : null
}

function usesLiveViewport(device: string, surface: string, currentDevice?: boolean): boolean {
  return Boolean(currentDevice && LIVE_PREVIEW_DEVICES.has(device) && LIVE_PREVIEW_SURFACES.has(surface))
}

function previewDimensionsFor(device: string, surface: string, viewport?: PreviewDimensions | null): PreviewDimensions {
  if (viewport) return viewport
  if (surface === 'large-screen') return {width: 1280, height: 720}
  if (surface === 'mini-player') return {width: previewWidthFor(device, surface), height: 304}
  if (surface === 'mini-player-window') return {width: 480, height: 72}
  if (surface === FLOATING_LAYOUT_SURFACE) return {width: previewWidthFor(device, surface), height: 220}
  if (surface === 'compact-player' || device === 'phone') return {width: previewWidthFor(device, surface), height: 844}
  if (device === 'tablet') return {width: previewWidthFor(device, surface), height: 1024}
  if (device === 'desktop') return {width: previewWidthFor(device, surface), height: 800}
  return {width: previewWidthFor(device, surface), height: 720}
}

function useFittedPreviewScale(frameRef: {readonly current: HTMLDivElement | null}, dimensions: PreviewDimensions): {readonly scale: number} {
  const [scale, setScale] = useState(1)
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const measure = () => {
      const rect = frame.getBoundingClientRect()
      const availableWidth = frame.clientWidth || rect.width
      const availableHeight = frame.clientHeight || rect.height
      if (availableWidth <= 0 || availableHeight <= 0) return
      const next = Math.min(availableWidth / dimensions.width, availableHeight / dimensions.height, 1)
      if (!Number.isFinite(next) || next <= 0) return
      const bounded = Math.max(0.1, next)
      setScale(current => (Math.abs(current - bounded) < 0.001 ? current : bounded))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [dimensions.height, dimensions.width, frameRef])
  return {scale}
}

const sampleLines = [
  {text: '晚风掠过山间', secondary: 'Evening breeze', className: ''},
  {text: '星光落在水面', secondary: 'Starlight on the water', className: 'active'},
  {text: '夜色渐渐温柔', secondary: 'A gentle night', className: ''}
]

// Sample a single frame without starting a playback clock in the editor.
function previewPath(snapshot: VisualSelectionSnapshot, catalog: CompositionPreviewProps['catalog'], composition: VisualComposition) {
  const stage = resolveLyricStage(snapshot)
  if (stage.layout !== 'path' || stage.reducedMotion) return
  const entry = snapshot.entries.find(item => item.target === stage.primary?.target)
  if (!entry?.document) return
  const manifest = previewExtensionManifest(entry, catalog)
  if (!manifest) return
  const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
  const params = visualEffectiveTargetParams(appearance, entry.target) ?? appearance.params
  let compiled: ReturnType<typeof compileVisualEffect>
  try {
    compiled = compileVisualEffect(entry.document, {manifest, params})
  } catch {
    return
  }
  const path = compiled.paths.values().next().value
  if (!path) return
  return {
    draw: (root: HTMLSpanElement | null) => {
      if (!root) return
      root.replaceChildren()
      appendLyricPathLayer(root.ownerDocument, root, compiled)
    },
    glyphs: layoutClustersOnPath(graphemeClusters(sampleLines[1].text), offset => sampleCompiledPath(path, offset))
  }
}

function PreviewLyricsSample({snapshot, catalog, composition}: {readonly snapshot: VisualSelectionSnapshot; readonly catalog?: NonNullable<CompositionPreviewProps['catalog']>; readonly composition: VisualComposition}) {
  const preview = useVisualPreviewContext()
  const path = useMemo(() => previewPath(snapshot, catalog, composition), [snapshot, catalog, composition])
  const scale = normalizeVisualLyricScale(preview?.lyricScale ?? 1)
  return (
    <div className="lyrics-scroll composition-preview-lyrics" data-preview-lyrics="true" data-following="true" data-lyric-stage={path ? 'active' : undefined} data-lyric-scale={scale} style={{'--preview-lyric-scale': String(scale)} as CSSProperties}>
      <div className="lyric-scroll-content">
        {sampleLines.map((line, index) => (
          <p key={`${index}:${line.text}`} className={line.className || undefined}>
            <span className="lyric-line-scale">
              <span className="lyric-line-body">
                <span className="lyric-original" data-stage-typography={path && line.className ? 'path' : undefined}>
                  {path && line.className ? (
                    <>
                      <span ref={path.draw} aria-hidden="true" />
                      {path.glyphs.map(glyph => (
                        <span className="lyric-cluster" key={glyph.index} style={{left: glyph.x + '%', top: glyph.y + '%'}}>
                          {glyph.text}
                        </span>
                      ))}
                    </>
                  ) : (
                    line.text
                  )}
                </span>
              </span>
              <span className="lyric-secondary">{line.secondary}</span>
            </span>
          </p>
        ))}
      </div>
    </div>
  )
}

function PreviewTitleFields() {
  const current = useVisualPlaybackSelector(state => state.current)
  const title = current?.title || '清梦测试曲'
  const artist = current?.artist || '歌手未知'
  return (
    <>
      <div className="lyrics-meta-heading">
        <span className="eyebrow coral">NOW PLAYING</span>
        <h1 className="lyrics-track-title">
          <span className="lyrics-title-viewport">
            <span className="lyrics-title-track visual-host-title">
              <strong>{title}</strong>
              <small>{artist}</small>
            </span>
          </span>
        </h1>
      </div>
      <div className="lyrics-meta-copy">
        <div className="lyrics-record-meta">
          <p>{artist}</p>
        </div>
      </div>
    </>
  )
}

function PreviewCoverMedia() {
  const coverUrl = useVisualPlaybackSelector(state => state.current?.coverUrl)
  return (
    <div className="lyrics-media">
      <div className="lyrics-cover" data-theme-part="cover-frame">
        <Artwork src={coverUrl} adaptAspect variant="progressive" />
      </div>
    </div>
  )
}

function PreviewCollapseButton() {
  const current = useVisualPlaybackSelector(state => state.current)
  return (
    <button type="button" className="dock-track" data-visual-control="collapse" data-visual-binding="collapse" aria-label="收起歌词" onClick={() => undefined}>
      <span className="dock-cover-frame" data-theme-part="cover-frame" data-theme-variant="dock">
        <Artwork variant="thumbnail" src={current?.coverUrl} className="dock-cover" adaptAspect />
      </span>
      <span className="dock-track-copy">
        <strong>{current?.title || '清梦测试曲'}</strong>
        <small>{current?.artist || '歌手未知'}</small>
      </span>
      <span className="dock-lyrics-collapse" aria-hidden="true">
        <ChevronDown size={16} aria-hidden="true" />
        <span>收起歌词</span>
      </span>
    </button>
  )
}

function PreviewProgressSlot({className, compact = false}: Readonly<{className: string; compact?: boolean}>) {
  return (
    <div className={className}>
      <VisualHostControl control="seek" callbacks={PREVIEW_HOST_CALLBACKS} compact={compact} />
    </div>
  )
}

function PreviewLargeTitle() {
  const current = useVisualPlaybackSelector(state => state.current)
  return (
    <div className="large-player-title">
      <h1>{current?.title || '清梦测试曲'}</h1>
      <p>{current?.artist || '歌手未知'}</p>
    </div>
  )
}

function PreviewLargeCover() {
  const coverUrl = useVisualPlaybackSelector(state => state.current?.coverUrl)
  return (
    <div className="large-media-stage">
      <div className="large-media-frame">
        <span className="large-player-cover" data-theme-part="cover-frame">
          <Artwork className="large-player-cover-artwork" src={coverUrl} adaptAspect variant="progressive" />
        </span>
      </div>
    </div>
  )
}

function PreviewLargeLyrics() {
  const preview = useVisualPreviewContext()
  const scale = normalizeVisualLyricScale(preview?.lyricScale ?? 1)
  return (
    <div className="large-lyrics">
      <div className="large-lyric-window" data-lyric-scale={scale} style={{'--preview-lyric-scale': String(scale)} as CSSProperties}>
        {sampleLines.map(line => (
          <p key={line.text} className={line.className ? ['large-lyric-line', line.className].join(' ') : 'large-lyric-line'}>
            {line.text}
          </p>
        ))}
      </div>
    </div>
  )
}

function PreviewLargeActions() {
  return (
    <button type="button" aria-label="设置" onClick={() => undefined}>
      <Settings2 size={20} aria-hidden="true" />
      <span>设置</span>
    </button>
  )
}

function buildBuiltinSlots(surface: string, lyrics: ReactNode, showSleep: boolean): VisualHostSlots {
  if (surface === 'mini-player') return {lyrics}
  if (surface === 'large-screen') {
    return {
      cover: <PreviewLargeCover />,
      title: <PreviewLargeTitle />,
      progress: <PreviewProgressSlot className="large-progress" />,
      transport: (
        <div className="large-controls">
          <VisualHostControl control="previous" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
          <VisualHostControl control="playPause" themeVariant="playback" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
          <VisualHostControl control="next" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
        </div>
      ),
      lyrics,
      volume: null,
      actions: <PreviewLargeActions />
    }
  }
  if (surface === 'mini-player-window') {
    return {
      transport: (
        <>
          <VisualHostControl control="previous" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
          <VisualHostControl control="playPause" themeVariant="playback" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
          <VisualHostControl control="next" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
        </>
      ),
      volume: <VisualHostControl control="volume" callbacks={PREVIEW_HOST_CALLBACKS} compact />,
      progress: <PreviewProgressSlot className="mini-player-progress" compact />
    }
  }
  const previewTopbarStatus = showSleep ? <SleepBadge label="15:00" /> : <span className="lyrics-topbar-status">正在播放</span>
  return {
    top: null,
    title: <PreviewTitleFields />,
    previewTopbarStatus,
    actions: (
      <>
        {previewTopbarStatus}
        <div className="lyrics-actions" />
      </>
    ),
    toolbar: <div className="lyrics-dock-actions" />,
    cover: <PreviewCoverMedia />,
    lyrics,
    progress: <PreviewProgressSlot className="progress" />,
    ...(surface === 'compact-player'
      ? {}
      : {
          transport: (
            <>
              <VisualHostControl control="previous" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
              <VisualHostControl control="playPause" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
              <VisualHostControl control="next" callbacks={PREVIEW_HOST_CALLBACKS} compact={false} />
            </>
          ),
          collapse: <PreviewCollapseButton />
        }),
    lyrics_toggle: null,
    commands: null
  }
}

function previewHostClasses(device: string, surface: string, builtinPage: boolean): {readonly wrapper: string; readonly surfaceClass: string} {
  if (surface === 'large-screen') {
    return {
      wrapper: 'large-player composition-preview-large',
      surfaceClass: builtinPage ? 'builtin-large-layout' : 'external-large-layout composition-preview-surface'
    }
  }
  if (surface === 'mini-player-window') {
    return {
      wrapper: 'mini-player composition-preview-mini-window',
      surfaceClass: `${builtinPage ? 'builtin-mini-layout' : 'external-mini-layout'} composition-preview-surface`
    }
  }
  if (surface === 'mini-player') {
    return {
      wrapper: 'mini-volume-accessory composition-preview-mini-player',
      surfaceClass: 'composition-preview-surface'
    }
  }
  if (surface === 'compact-player' || device === 'phone' || device === 'tablet') {
    const compactClass = surface === 'compact-player' ? 'builtin-compact-layout' : 'builtin-wide-player-layout'
    const surfaceClass = builtinPage ? `${compactClass} builtin-page-layout composition-preview-surface` : 'composition-preview-surface'
    return {
      wrapper: 'mobile-player-surface lyrics-immersive composition-preview-player-host',
      surfaceClass
    }
  }
  return {
    wrapper: 'desktop-lyrics-surface lyrics-immersive composition-preview-player-host',
    surfaceClass: `${builtinPage ? 'desktop-player-layout builtin-page-layout' : 'desktop-player-layout'} composition-preview-surface`.trim()
  }
}

function builtinNodeClassesFor(surface: string): Readonly<Record<string, string>> | undefined {
  if (surface === 'large-screen') return BUILTIN_LARGE_NODE_CLASSES
  if (surface === 'mini-player-window') return BUILTIN_WINDOW_NODE_CLASSES
  if (surface === 'mini-player') return undefined
  return BUILTIN_PAGE_NODE_CLASSES
}

type ButtonHighlightBox = {
  readonly id: string
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly selected: boolean
  readonly swapped: boolean
}

function findButtonPositionNode(container: HTMLElement, positionId: string): HTMLElement | null {
  for (const node of Array.from(container.querySelectorAll<HTMLElement>('[data-button-position]'))) {
    if (node.getAttribute('data-button-position') === positionId) return node
  }
  return null
}

function findRegionFallbackNode(container: HTMLElement, regionId: string): HTMLElement | null {
  for (const node of Array.from(container.querySelectorAll<HTMLElement>('[data-region]'))) {
    if (node.getAttribute('data-region') === regionId) return node
  }
  return null
}

const EMPTY_HIGHLIGHT_POSITIONS: readonly string[] = []

function isPointInsideRect(rect: DOMRect, clientX: number, clientY: number): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false
  return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
}

function findSmallestHitId(container: HTMLElement, selector: string, clientX: number, clientY: number, resolveId: (node: HTMLElement) => string | undefined): string | undefined {
  let bestId: string | undefined
  let bestArea = Number.POSITIVE_INFINITY
  for (const node of Array.from(container.querySelectorAll<HTMLElement>(selector))) {
    const id = resolveId(node)
    if (!id) continue
    const rect = node.getBoundingClientRect()
    if (!isPointInsideRect(rect, clientX, clientY)) continue
    const area = rect.width * rect.height
    if (area < bestArea) {
      bestArea = area
      bestId = id
    }
  }
  return bestId
}

function resolveHitButtonPosition(container: HTMLElement, clientX: number, clientY: number, buttonBindings?: ResolvedButtonBindings): string | undefined {
  const direct = findSmallestHitId(container, '[data-button-position]', clientX, clientY, node => node.getAttribute('data-button-position') ?? undefined)
  if (direct || !buttonBindings) return direct
  return findSmallestHitId(container, '[data-region]', clientX, clientY, node => {
    const regionId = node.getAttribute('data-region')
    if (!regionId) return undefined
    const candidates = buttonBindings.positionsByRegion.get(regionId)
    return candidates?.length === 1 ? candidates[0].id : undefined
  })
}

function resolveHighlightTarget(content: HTMLElement, id: string, buttonBindings?: ResolvedButtonBindings): HTMLElement | null {
  const direct = findButtonPositionNode(content, id)
  if (direct || !buttonBindings) return direct
  const pos = buttonBindings.positionById.get(id)
  if (!pos || pos.pendingEmpty) return null
  const siblings = buttonBindings.positionsByRegion.get(pos.regionId)
  return siblings?.length === 1 ? findRegionFallbackNode(content, pos.regionId) : null
}

function buildHighlightBox(target: HTMLElement, stageRect: DOMRect, scaleX: number, scaleY: number, id: string, selectedPosition: string | undefined, highlightedSet: ReadonlySet<string>): ButtonHighlightBox | undefined {
  const rect = target.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    id,
    left: (rect.left - stageRect.left) / scaleX,
    top: (rect.top - stageRect.top) / scaleY,
    width: rect.width / scaleX,
    height: rect.height / scaleY,
    selected: id === selectedPosition,
    swapped: highlightedSet.has(id)
  }
}

function collectHighlightIds(selectedPosition: string | undefined, highlightedPositions: readonly string[]): Set<string> {
  const ids = new Set<string>()
  if (selectedPosition) ids.add(selectedPosition)
  for (const id of highlightedPositions) ids.add(id)
  return ids
}

type ButtonSlotBox = ButtonHighlightBox & {
  readonly label: string
  readonly positioned: boolean
}

type OverlayMeasureMetrics = {
  readonly stageRect: DOMRect
  readonly scaleX: number
  readonly scaleY: number
  readonly validScale: boolean
  readonly selectedPosition: string | undefined
  readonly highlightedSet: ReadonlySet<string>
  readonly buttonBindings?: ResolvedButtonBindings
}

function measureButtonHighlights(content: HTMLElement, metrics: OverlayMeasureMetrics, highlightedPositions: readonly string[]): ButtonHighlightBox[] {
  if (!metrics.validScale) return []
  const boxes: ButtonHighlightBox[] = []
  for (const id of collectHighlightIds(metrics.selectedPosition, highlightedPositions)) {
    const target = resolveHighlightTarget(content, id, metrics.buttonBindings)
    const box = target ? buildHighlightBox(target, metrics.stageRect, metrics.scaleX, metrics.scaleY, id, metrics.selectedPosition, metrics.highlightedSet) : undefined
    if (box) boxes.push(box)
  }
  return boxes
}

function buildButtonSlotBox(content: HTMLElement, metrics: OverlayMeasureMetrics, id: string, labelText: string): ButtonSlotBox {
  const label = `选择按钮位置：${labelText}`
  const target = resolveHighlightTarget(content, id, metrics.buttonBindings)
  const measured = metrics.validScale && target ? buildHighlightBox(target, metrics.stageRect, metrics.scaleX, metrics.scaleY, id, metrics.selectedPosition, metrics.highlightedSet) : undefined
  if (measured) return {...measured, label, positioned: true}
  return {
    id,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    selected: id === metrics.selectedPosition,
    swapped: metrics.highlightedSet.has(id),
    label,
    positioned: false
  }
}

function collectButtonSlotEntries(content: HTMLElement, buttonBindings?: ResolvedButtonBindings): readonly {readonly id: string; readonly labelText: string}[] {
  const entries: {readonly id: string; readonly labelText: string}[] = []
  const seen = new Set<string>()
  const push = (id: string, labelText: string) => {
    if (seen.has(id)) return
    seen.add(id)
    entries.push({id, labelText})
  }
  for (const pos of buttonBindings?.positions ?? []) {
    push(pos.id, pos.label || pos.id)
  }
  for (const node of Array.from(content.querySelectorAll<HTMLElement>('[data-button-position]'))) {
    const id = node.getAttribute('data-button-position')
    if (id) push(id, node.getAttribute('aria-label') || id)
  }
  return entries
}

function measureButtonOverlay(
  stage: HTMLElement,
  content: HTMLElement,
  dimensions: PreviewDimensions,
  fittedScale: number,
  selectedPosition: string | undefined,
  highlightedPositions: readonly string[],
  buttonBindings?: ResolvedButtonBindings
): {readonly highlights: ButtonHighlightBox[]; readonly slots: ButtonSlotBox[]} {
  const stageRect = stage.getBoundingClientRect()
  const scaleX = stageRect.width > 0 ? stageRect.width / dimensions.width : fittedScale
  const scaleY = stageRect.height > 0 ? stageRect.height / dimensions.height : fittedScale
  const metrics: OverlayMeasureMetrics = {
    stageRect,
    scaleX,
    scaleY,
    validScale: Number.isFinite(scaleX) && scaleX > 0 && Number.isFinite(scaleY) && scaleY > 0,
    selectedPosition,
    highlightedSet: new Set(highlightedPositions),
    buttonBindings
  }
  const highlights = measureButtonHighlights(content, metrics, highlightedPositions)
  const slots = collectButtonSlotEntries(content, buttonBindings).map(entry => buildButtonSlotBox(content, metrics, entry.id, entry.labelText))
  return {highlights, slots}
}

function stopHitPropagation(event: ReactPointerEvent<HTMLElement> | ReactMouseEvent<HTMLElement>) {
  event.stopPropagation()
}

function PreviewFrame({
  device,
  surface,
  dimensions,
  scale,
  fittedScale,
  frameRef,
  buttonBindingEditing = false,
  selectedButtonPosition,
  highlightedButtonPositions = EMPTY_HIGHLIGHT_POSITIONS,
  onSelectButtonPosition,
  buttonBindings,
  layoutSignature,
  children
}: Readonly<{
  readonly device: string
  readonly surface: string
  readonly dimensions: PreviewDimensions
  readonly scale: number
  readonly fittedScale: number
  readonly frameRef: RefObject<HTMLDivElement | null>
  readonly buttonBindingEditing?: boolean
  readonly selectedButtonPosition?: string
  readonly highlightedButtonPositions?: readonly string[]
  readonly onSelectButtonPosition?: (positionId: string) => void
  readonly buttonBindings?: ResolvedButtonBindings
  readonly layoutSignature?: string
  readonly children: ReactNode
}>) {
  const stageRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [overlay, setOverlay] = useState<{readonly highlights: readonly ButtonHighlightBox[]; readonly slots: readonly ButtonSlotBox[]}>({highlights: [], slots: []})
  const visibleHighlightBoxes = buttonBindingEditing ? overlay.highlights : []
  const visibleSlotBoxes = buttonBindingEditing ? overlay.slots : []
  useLayoutEffect(() => {
    if (!buttonBindingEditing) return
    let rafId: number | undefined
    const measure = () => {
      const stage = stageRef.current
      const content = contentRef.current
      if (!stage || !content) return
      setOverlay(measureButtonOverlay(stage, content, dimensions, fittedScale, selectedButtonPosition, highlightedButtonPositions, buttonBindings))
    }
    const scheduleMeasure = () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = undefined
          measure()
        })
      } else {
        queueMicrotask(measure)
      }
    }
    measure()
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMeasure) : undefined
    if (resizeObserver) {
      if (stageRef.current) resizeObserver.observe(stageRef.current)
      if (contentRef.current) resizeObserver.observe(contentRef.current)
    }
    if (typeof window === 'undefined') {
      return () => {
        resizeObserver?.disconnect()
        if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      }
    }
    window.addEventListener('resize', scheduleMeasure)
    return () => {
      resizeObserver?.disconnect()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      window.removeEventListener('resize', scheduleMeasure)
    }
  }, [buttonBindingEditing, selectedButtonPosition, highlightedButtonPositions, dimensions, scale, fittedScale, buttonBindings, layoutSignature])
  const handleHitClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (!onSelectButtonPosition || !contentRef.current) return
    const matched = resolveHitButtonPosition(contentRef.current, event.clientX, event.clientY, buttonBindings)
    if (matched) onSelectButtonPosition(matched)
  }
  const frameStyle = {
    '--preview-width': `${dimensions.width}px`,
    '--preview-height': `${dimensions.height}px`,
    '--preview-lyric-scale': String(scale)
  } as CSSProperties
  const viewportStyle = {
    width: `${Math.round(dimensions.width * fittedScale)}px`,
    height: `${Math.round(dimensions.height * fittedScale)}px`
  } satisfies CSSProperties
  const stageStyle = {
    width: `${dimensions.width}px`,
    height: `${dimensions.height}px`,
    transform: `scale(${fittedScale})`
  } satisfies CSSProperties
  return (
    <div
      ref={frameRef}
      className="composition-preview-frame"
      data-preview-device={device}
      data-preview-target={surface}
      data-preview-view="true"
      data-preview-width={dimensions.width}
      data-preview-height={dimensions.height}
      data-preview-lyric-scale={scale}
      data-button-hit-mode={buttonBindingEditing ? 'active' : undefined}
      data-selected-button-position={buttonBindingEditing && selectedButtonPosition ? selectedButtonPosition : undefined}
      aria-label="搭配预览"
      style={frameStyle}
    >
      <div className="composition-preview-viewport" style={viewportStyle}>
        <div ref={stageRef} className="composition-preview-stage" data-preview-stage="true" style={stageStyle}>
          {buttonBindingEditing ? (
            <>
              <div ref={contentRef} className="composition-preview-content" inert>
                {children}
              </div>
              {visibleHighlightBoxes.length > 0 && (
                <div className="composition-preview-button-highlights" aria-hidden="true">
                  {visibleHighlightBoxes.map(box => (
                    <div
                      key={box.id}
                      className={`composition-preview-button-highlight-box${box.selected ? ' is-selected' : ''}${box.swapped ? ' is-swapped' : ''}`}
                      data-button-highlight-box={box.id}
                      style={{
                        left: `${box.left}px`,
                        top: `${box.top}px`,
                        width: `${box.width}px`,
                        height: `${box.height}px`
                      }}
                    />
                  ))}
                </div>
              )}
              <div className="composition-preview-button-hit-layer" data-button-hit-layer="true" aria-hidden="true" onPointerDown={stopHitPropagation} onPointerUp={stopHitPropagation} onMouseDown={stopHitPropagation} onClick={handleHitClick} />
              {visibleSlotBoxes.length > 0 && (
                <div className="composition-preview-button-slots" role="group" aria-label="可配置按钮预览位置">
                  {visibleSlotBoxes.map(slot => (
                    <button
                      key={slot.id}
                      type="button"
                      className={`composition-preview-button-slot${slot.selected ? ' is-selected' : ''}`}
                      data-button-hit-slot={slot.id}
                      aria-label={slot.label}
                      aria-pressed={slot.selected}
                      style={
                        slot.positioned
                          ? {
                              left: `${slot.left}px`,
                              top: `${slot.top}px`,
                              width: `${slot.width}px`,
                              height: `${slot.height}px`
                            }
                          : undefined
                      }
                      onPointerDown={stopHitPropagation}
                      onPointerUp={stopHitPropagation}
                      onMouseDown={stopHitPropagation}
                      onClick={event => {
                        event.preventDefault()
                        event.stopPropagation()
                        onSelectButtonPosition?.(slot.id)
                      }}
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            children
          )}
        </div>
      </div>
    </div>
  )
}

function resolvePreviewLyricsContent(surface: string, composition: VisualComposition, {snapshot, catalog, lyrics, sampleQueue, page}: Pick<CompositionPreviewProps, 'snapshot' | 'catalog' | 'lyrics' | 'sampleQueue' | 'page'>): ReactNode {
  let content: ReactNode
  if (lyrics === null) {
    content = (
      <div className="visual-layout-lyrics-placeholder">
        <strong>歌词舞台</strong>
        <small>播放歌曲后在此显示歌词与舞台效果</small>
      </div>
    )
  } else if (lyrics !== undefined) {
    content = lyrics
  } else if (sampleQueue?.length && (!page || page === 'lyrics')) {
    content = <GalleryLyrics snapshot={snapshot} catalog={catalog} composition={composition} lines={sampleLines} />
  } else {
    content = surface === 'large-screen' ? <PreviewLargeLyrics /> : <PreviewLyricsSample snapshot={snapshot} catalog={catalog} composition={composition} />
  }
  return content
}

function buildPreviewSlots(builtinPage: boolean, surface: string, lyricsContent: ReactNode, bindings: CompositionPreviewProps['buttonBindings']): VisualHostSlots {
  const showSleep = Boolean(bindings?.occupiedByAction.has('sleepTimer'))
  if (builtinPage) return buildBuiltinSlots(surface, lyricsContent, showSleep)
  return {
    lyrics: lyricsContent,
    top: <strong>BiliMusic</strong>,
    playbackStatus: showSleep ? <SleepBadge label="15:00" inline /> : null,
    actions: (
      <div className="lyrics-actions visual-page-menu">
        <MoreHorizontal size={20} aria-hidden="true" />
      </div>
    )
  }
}

function usePreviewPlayer(sampleQueue: readonly VisualPlaybackTrack[] | undefined, playing: boolean, snapshot: VisualSelectionSnapshot, surface: string) {
  return usePreviewVisualPlayback(sampleQueue, playing && !snapshot.reducedMotion && surface !== FLOATING_LAYOUT_SURFACE)
}

function usePreviewDimensions(device: CompositionPreviewProps['device'], surface: string, currentDevice?: boolean) {
  const liveViewport = usesLiveViewport(device, surface, currentDevice)
  const viewportKey = useSyncExternalStore(liveViewport ? subscribeWindowResize : noopSubscribe, liveViewport ? readWindowViewportKey : readEmptyViewportKey, readEmptyViewportKey)
  return useMemo(() => previewDimensionsFor(device, surface, liveViewport ? parseViewportKey(viewportKey) : null), [device, liveViewport, surface, viewportKey])
}

export function CompositionPreview({
  sampleQueue,
  demoPlaying = true,
  page,
  snapshot,
  state,
  device,
  catalog,
  target,
  lyrics,
  selectedRegion,
  onSelectRegion,
  buttonBindingEditing = false,
  selectedButtonPosition,
  highlightedButtonPositions,
  onSelectButtonPosition,
  buttonBindings,
  onPreviewWidthChange,
  editScope,
  lyricScale,
  currentDevice
}: CompositionPreviewProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const surface = target.slice('layout:'.length)
  const playback = usePreviewPlayer(sampleQueue, demoPlaying, snapshot, surface)
  const dimensions = usePreviewDimensions(device, surface, currentDevice)
  useEffect(() => {
    onPreviewWidthChange?.(dimensions.width)
  }, [dimensions.width, onPreviewWidthChange])
  const fitted = useFittedPreviewScale(frameRef, dimensions)
  const scale = normalizeVisualLyricScale(lyricScale ?? 1)
  const contextValue = useMemo(
    () => ({
      ...(page ? {page} : {}),
      device,
      surface,
      target,
      width: dimensions.width,
      height: dimensions.height,
      lyricScale: scale,
      ...(selectedRegion !== undefined ? {selectedRegion} : {}),
      ...(onSelectRegion ? {onSelectRegion} : {}),
      ...(buttonBindingEditing ? {buttonBindingEditing: true} : {}),
      ...(buttonBindingEditing && selectedButtonPosition !== undefined ? {selectedButtonPosition} : {}),
      ...(buttonBindingEditing && onSelectButtonPosition ? {onSelectButtonPosition} : {})
    }),
    [page, buttonBindingEditing, device, dimensions.height, dimensions.width, onSelectButtonPosition, onSelectRegion, scale, selectedButtonPosition, selectedRegion, surface, target]
  )
  const layoutSignature = useMemo(() => (buttonBindingEditing ? JSON.stringify({composition: state.composition, target, device, scale, revision: snapshot.revision}) : ''), [buttonBindingEditing, state.composition, target, device, scale, snapshot.revision])
  const frameProps = {
    device,
    surface,
    dimensions,
    scale,
    fittedScale: fitted.scale,
    frameRef,
    buttonBindingEditing,
    selectedButtonPosition,
    highlightedButtonPositions,
    onSelectButtonPosition,
    buttonBindings,
    layoutSignature
  }
  if (surface === FLOATING_LAYOUT_SURFACE) {
    const model = buildFloatingLayoutModel(snapshot, state.composition)
    if (!model) {
      return (
        <PreviewFrame {...frameProps}>
          <div className="composition-preview-empty">
            <Palette size={26} aria-hidden="true" />
            <strong>内置悬浮歌词</strong>
            <small>选择外部只读布局后，这里会按真实布局树渲染预览。</small>
          </div>
        </PreviewFrame>
      )
    }
    const params = floatingWindowParams(snapshot, state)
    return (
      <PreviewFrame {...frameProps}>
        <VisualPreviewContext.Provider value={contextValue}>
          <FloatingLyricsLayoutPreview layout={model} params={params} lyrics={lyrics} width={dimensions.width} />
        </VisualPreviewContext.Provider>
      </PreviewFrame>
    )
  }
  const resolution = resolveVisualSurfaceLayout(snapshot, state.composition, surface)
  if (!resolution) {
    return (
      <PreviewFrame {...frameProps}>
        <div className="composition-preview-empty">
          <Palette size={26} aria-hidden="true" />
          <strong>内置播放页</strong>
          <small>当前设备不支持该内置布局。</small>
        </div>
      </PreviewFrame>
    )
  }
  const builtinPage = isBuiltinLayoutSurface(resolution)
  const hostClasses = previewHostClasses(device, surface, builtinPage)
  const lyricsContent = resolvePreviewLyricsContent(surface, state.composition, {snapshot, catalog, lyrics, sampleQueue, page})
  const slots = buildPreviewSlots(builtinPage, surface, lyricsContent, buttonBindingEditing ? buttonBindings : undefined)
  const nodeClasses = builtinPage ? builtinNodeClassesFor(surface) : undefined
  const nodeAttributes =
    builtinPage && surface !== 'large-screen' && surface !== 'mini-player-window'
      ? {
          'player.dock_track_group': {'data-dock-track': 'lyrics'},
          'player.dock': {'data-tablet-lyrics-dock': device === 'tablet' && surface === 'compact-player' ? true : undefined}
        }
      : undefined
  const largeBuiltinSurface = surface === 'large-screen' && builtinPage
  const layoutView = (
    <VisualLayoutView
      snapshot={resolution.snapshot ?? snapshot}
      layout={resolution.layout}
      layoutRef={resolution.layoutRef}
      layoutEntry={resolution.entry}
      origin={resolution.origin}
      surface={surface}
      params={resolution.params}
      appearance={resolution.appearance}
      composition={state.composition}
      override={resolution.override}
      slots={slots}
      nodeClasses={nodeClasses}
      nodeAttributes={nodeAttributes}
      previewWidth={dimensions.width}
      preview
      playback={playback}
      previewManifestFor={entry => previewExtensionManifest(entry, catalog)}
      callbacks={PREVIEW_HOST_CALLBACKS}
      lyrics={lyricsContent}
      selectedRegion={selectedRegion}
      onSelectRegion={onSelectRegion}
      selectedButtonPosition={selectedButtonPosition}
      onSelectButtonPosition={onSelectButtonPosition}
      buttonBindingEditing={buttonBindingEditing}
      {...(editScope ? {buttonScope: editScope} : {})}
      className={hostClasses.surfaceClass}
    />
  )
  return (
    <PreviewFrame {...frameProps}>
      <VisualPreviewContext.Provider value={contextValue}>
        {largeBuiltinSurface ? (
          <div className="composition-preview-surface builtin-large-layout" style={{padding: 0, borderRadius: 'inherit'}}>
            <div className={hostClasses.wrapper}>{layoutView}</div>
          </div>
        ) : (
          <div className={hostClasses.wrapper}>{layoutView}</div>
        )}
      </VisualPreviewContext.Provider>
    </PreviewFrame>
  )
}

function floatingWindowParams(snapshot: VisualSelectionSnapshot, state: VisualCompositionState) {
  // Keep the floating preview on the same window-scoped parameter resolution
  // as the live standalone window.
  const windowSnapshot = floatingWindowSnapshot(snapshot)
  return resolveEffectiveVisualParams(windowSnapshot, state.composition)
}

import {useMemo, type PointerEventHandler, type ReactNode} from 'react'
import {VisualLayoutViewReadOnly, type VisualReadOnlySlots, type VisualReadOnlyWidget} from '../visual/VisualLayoutViewReadOnly'
import type {VisualLayoutDocument} from '../visual/layout'
import {useViewportWidth} from '../visual/layoutViewHooks'
import {FLOATING_LAYOUT_SURFACE, floatingLayoutRendersRole, isFloatingBuiltinLayout, isFloatingLayoutCompact, type FloatingLyricsLayout} from './floatingLyricsLayout'

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values.filter(Boolean).join(' ')
}

export type FloatingLyricsLayoutViewProps = {
  readonly layout: FloatingLyricsLayout
  readonly title: string
  readonly artist: string
  readonly lyrics: ReactNode
  readonly originalLyrics?: ReactNode
  readonly translation?: string
  readonly decoration?: ReactNode
  readonly params?: Readonly<Record<string, unknown>>
  readonly preview?: boolean
  readonly width?: number
  readonly className?: string
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
}

/** Read-only standalone lyrics layout. The tree, breakpoints, region roles,
 * hidden regions and surface contract are all owned by the shared
 * VisualLayoutView; this adapter only supplies the trusted window content slots
 * and window affordances. */
export function FloatingLyricsLayoutView({layout, title, artist, lyrics, originalLyrics, translation, decoration, params = {}, preview = false, width, className, onPointerDown}: FloatingLyricsLayoutViewProps) {
  const viewportWidth = useViewportWidth()
  const layoutWidth = width ?? viewportWidth
  const compact = !isFloatingBuiltinLayout(layout) && isFloatingLayoutCompact(layoutWidth)
  const useOriginalLyrics = floatingLayoutRendersRole(layout, 'translation', layoutWidth)
  const document = useMemo<VisualLayoutDocument>(
    () => ({
      schema: 1,
      surface: FLOATING_LAYOUT_SURFACE,
      root: layout.root,
      ...(layout.breakpoints ? {breakpoints: layout.breakpoints} : {}),
      ...(layout.presentation ? {presentation: layout.presentation} : {})
    }),
    [layout.breakpoints, layout.presentation, layout.root]
  )
  const widgets = useMemo<readonly VisualReadOnlyWidget[]>(() => layout.widgets.map(widget => ({target: widget.target, reference: widget.reference, accessibleName: widget.accessibleName, root: widget.root})), [layout.widgets])
  const slots: VisualReadOnlySlots = {
    title: () => (
      <span className="visual-host-title floating-layout-title">
        <strong>{title || '尚未播放'}</strong>
        {artist ? <small>{artist}</small> : null}
      </span>
    ),
    lyrics: () => {
      const content = useOriginalLyrics && originalLyrics !== undefined ? originalLyrics : lyrics
      return <div className="floating-layout-lyrics">{content ?? null}</div>
    },
    translation: ({node}) => {
      const text = translation?.trim()
      if (text) return <span className="floating-layout-translation">{text}</span>
      if (node.optional) return undefined
      return (
        <span className="floating-layout-translation" aria-hidden="true">
          &nbsp;
        </span>
      )
    },
    decoration: ({decorationContent}) => (
      <div className="floating-layout-decoration" aria-hidden="true">
        {decorationContent ?? <span className="floating-layout-decoration-mark" />}
      </div>
    ),
    widget: ({node, widget}) => {
      if (!widget) return node.optional ? undefined : <div className="floating-layout-widget" />
      return (
        <div className="floating-layout-widget" role="group" aria-label={widget.accessibleName} data-widget-ref={widget.reference}>
          {widget.content}
        </div>
      )
    }
  }
  return (
    <VisualLayoutViewReadOnly
      layout={document}
      layoutRef={layout.reference}
      surface={FLOATING_LAYOUT_SURFACE}
      params={params}
      {...(layout.styles ? {styleOverrides: layout.styles} : {})}
      preview={preview}
      previewWidth={width}
      readOnlySlots={slots}
      readOnlyWidgets={widgets}
      readOnlyDecoration={decoration}
      className={classNames('floating-layout-surface', preview && 'composition-preview-surface', className)}
      surfaceAttributes={{'data-floating-layout': layout.reference, 'data-compact': compact || undefined}}
      onPointerDown={onPointerDown}
    />
  )
}

function PreviewLyrics() {
  return (
    <div className="floating-lyric-lines">
      <div className="floating-lyric-line current" data-slot="0">
        <span>清梦测试曲 · 第一句</span>
      </div>
      <div className="floating-lyric-line upcoming" data-slot="1">
        <span>让歌词陪着你</span>
      </div>
    </div>
  )
}

export function FloatingLyricsLayoutPreview({layout, params, lyrics, width}: Readonly<{layout: FloatingLyricsLayout; params?: Readonly<Record<string, unknown>>; lyrics?: ReactNode; width?: number}>) {
  const previewLyrics = lyrics ?? <PreviewLyrics />
  return <FloatingLyricsLayoutView layout={layout} title="清梦测试曲" artist="测试歌手" lyrics={previewLyrics} originalLyrics={previewLyrics} translation="测试翻译 · 让歌词陪着你" params={params} preview width={width} className="floating-layout-preview" />
}

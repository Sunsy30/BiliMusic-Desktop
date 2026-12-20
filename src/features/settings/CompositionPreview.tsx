import type {ReactNode} from 'react'
import {Palette} from '../../shared/icons'
import {VisualLayoutView} from '../visual/VisualLayoutView'
import {getVisualLayoutOverride, resolveEffectiveVisualParams, resolveVisualSurfaceLayout, type VisualCatalogListing, type VisualCompositionState, type VisualSelectionSnapshot} from '../visual/index'
import {FloatingLyricsLayoutPreview} from '../lyrics/FloatingLyricsLayoutView'
import {buildFloatingLayoutModel, FLOATING_LAYOUT_SURFACE, floatingWindowSnapshot} from '../lyrics/floatingLyricsLayout'
import {usePreviewVisualPlayback} from '../visual/visualPlayback'
import {previewExtensionManifest, previewWidthFor} from './compositionEditorData'

export type CompositionPreviewProps = {
  readonly snapshot: VisualSelectionSnapshot
  readonly state: VisualCompositionState
  readonly device: string
  readonly catalog?: VisualCatalogListing
  readonly target: string
  readonly lyrics?: ReactNode
}

export function CompositionPreview({snapshot, state, device, catalog, target, lyrics}: CompositionPreviewProps) {
  const playback = usePreviewVisualPlayback()
  const surface = target.slice('layout:'.length)
  const width = previewWidthFor(device, surface)
  if (surface === FLOATING_LAYOUT_SURFACE) {
    const model = buildFloatingLayoutModel(snapshot, state.composition)
    if (!model) {
      return (
        <div className="composition-preview-frame" data-preview-device={device} data-preview-target={surface} aria-label="搭配预览">
          <div className="composition-preview-empty">
            <Palette size={26} aria-hidden="true" />
            <strong>内置悬浮歌词</strong>
            <small>选择外部只读布局后，这里会按真实布局树渲染预览。</small>
          </div>
        </div>
      )
    }
    const params = resolveEffectiveVisualParams(floatingWindowSnapshot(snapshot), state.composition)
    return (
      <div className="composition-preview-frame" data-preview-device={device} data-preview-target={surface} aria-label="搭配预览">
        <FloatingLyricsLayoutPreview layout={model} params={params} lyrics={lyrics} width={width} />
      </div>
    )
  }
  const resolution = resolveVisualSurfaceLayout(snapshot, state.composition, [target], surface)
  if (!resolution) {
    return (
      <div className="composition-preview-frame" data-preview-device={device} data-preview-target={surface} aria-label="搭配预览">
        <div className="composition-preview-empty">
          <Palette size={26} aria-hidden="true" />
          <strong>内置播放页</strong>
          <small>当前设备不支持该内置布局。</small>
        </div>
      </div>
    )
  }
  const override = getVisualLayoutOverride(state.composition, target, device, snapshot.window)
  const params = resolveEffectiveVisualParams(snapshot, state.composition)
  return (
    <div className="composition-preview-frame" data-preview-device={device} data-preview-target={surface} aria-label="搭配预览">
      <VisualLayoutView
        snapshot={resolution.snapshot ?? snapshot}
        layout={resolution.layout}
        layoutRef={resolution.layoutRef}
        layoutEntry={resolution.entry}
        origin={resolution.origin}
        surface={surface}
        params={params}
        override={override?.layoutRef === resolution.layoutRef ? override : undefined}
        previewWidth={width}
        preview
        playback={playback}
        previewManifestFor={entry => previewExtensionManifest(entry, catalog)}
        callbacks={{onBack: () => undefined, onExpand: () => undefined}}
        lyrics={lyrics}
        className="composition-preview-surface"
      />
    </div>
  )
}

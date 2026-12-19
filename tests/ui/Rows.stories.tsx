import {useLayoutEffect} from 'react'
import type {StorageOverview_Serialize as StorageOverview} from '../../src/services/bindings.gen'
import {CardItem, CardList, CompactRow, MediaRow, PageHeader, RowGroup} from '../../src/shared/Rows'
import {StorageOverviewContent} from '../../src/features/settings/StorageOverviewContent'
import '../../src/styles/global.css'
import '../../src/styles/theme.css'
import '../../src/styles/mobile.css'
import '../../src/styles/controls.css'
import '../../src/styles/extension-theme.css'
import '../../src/styles/theme-material.css'
import '../../src/styles/material-roles.css'
import '../../src/styles/safe-area.css'
import '../../src/shared/viewport.css'
import '../../src/styles/editor-polish.css'
import {createExtensionTheme} from '../../src/features/plugins/theme'
import glass from '../../docs/plugin-platform/examples/material-glass.json'
import flat from '../../docs/plugin-platform/examples/material-flat.json'
import {ViewportProvider} from '../../src/shared/ViewportProvider'
import './preview.css'

type Theme = 'dark' | 'light' | 'plugin' | 'glass' | 'flat'
type StorageState = 'ready' | 'low' | 'multiError' | 'long' | 'loading' | 'error' | 'empty'
const GiB = 1024 ** 3
const MiB = 1024 ** 2

const ready: StorageOverview = {
  volumes: [{id: 'C:', totalBytes: 512 * GiB, availableBytes: 180 * GiB, state: 'ok', errorKind: null}],
  totalBytes: 27_304_126_464,
  consumers: [
    {id: 'playback_cache', bytes: 1 * GiB, limitBytes: 1 * GiB, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'plugin_artwork', bytes: 648 * 1024, limitBytes: 100 * MiB, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'downloads', bytes: 24 * GiB, limitBytes: null, reclaimable: false, volumeIds: ['C:'], errorKind: null},
    {id: 'updates', bytes: 200 * MiB, limitBytes: null, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'hot_search', bytes: 12 * MiB, limitBytes: null, reclaimable: true, volumeIds: ['C:'], errorKind: null},
    {id: 'sync_cache', bytes: 4 * MiB, limitBytes: 128 * MiB, reclaimable: true, volumeIds: ['C:'], errorKind: null}
  ]
}

const low: StorageOverview = {
  volumes: [{id: 'C:', totalBytes: 256 * GiB, availableBytes: 120 * MiB, state: 'danger', errorKind: null}],
  totalBytes: 27_304_126_464,
  consumers: ready.consumers.slice(0, 4)
}

const multiError: StorageOverview = {
  volumes: [
    {id: 'C:', totalBytes: 512 * GiB, availableBytes: 16 * GiB, state: 'warning', errorKind: null},
    {id: 'D:', totalBytes: null, availableBytes: null, state: 'ok', errorKind: 'permission_denied'},
    {id: '\\\\file-server\\music', totalBytes: null, availableBytes: null, state: 'ok', errorKind: 'path_unavailable'}
  ],
  totalBytes: 27_304_126_464,
  consumers: [...ready.consumers.slice(0, 3), {id: 'diagnostics', bytes: 0, limitBytes: null, reclaimable: false, volumeIds: [], errorKind: 'permission_denied'}]
}

const long: StorageOverview = {
  volumes: [{id: '\\\\file-server\\an-exceptionally-long-audio-library-share-name', totalBytes: 9_000_000_000_000_000, availableBytes: 7_000_000_000_000_000, state: 'warning', errorKind: null}],
  totalBytes: 9_000_000_000_000_000,
  consumers: [{id: 'plugin_data_with_an_exceptionally_long_identifier_for_a_narrow_screen', bytes: 9_000_000_000_000_000, limitBytes: 9_000_000_000_000_000, reclaimable: true, volumeIds: ['\\\\file-server\\an-exceptionally-long-audio-library-share-name'], errorKind: null}, ...ready.consumers.slice(0, 3)]
}

const empty: StorageOverview = {volumes: [], consumers: [], totalBytes: 0}

function storageFor(state: StorageState) {
  if (state === 'low') return {data: low}
  if (state === 'multiError') return {data: multiError}
  if (state === 'long') return {data: long}
  if (state === 'empty') return {data: empty}
  if (state === 'loading') return {loading: true}
  if (state === 'error') return {error: '读取存储信息失败：没有访问权限'}
  return {data: ready}
}

function RowsDemo() {
  const items = [
    {title: 'The Psychology of Your 20s', subtitle: '英语博客 · 第 42 期', duration: '36:18'},
    {title: '群青', subtitle: 'YOASOBI · 专辑《THE BOOK》', duration: '04:02'},
    {title: '一个很长的标题用来检查行尾操作是否仍然保持在同一尾线且不会挤掉按钮', subtitle: '创作者名称也可能很长需要省略显示', duration: '12:30'}
  ]
  return (
    <div className="preview-rows">
      <PageHeader
        title="英语博客"
        subtitle="标题左侧可收缩，主操作与更多操作保持右侧尾线"
        leading={
          <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="返回">
            ‹
          </button>
        }
        actions={
          <>
            <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="搜索">
              搜索
            </button>
            <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="排序">
              排序
            </button>
            <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="更多操作">
              ⋯
            </button>
          </>
        }
      />
      <section className="preview-section" aria-label="连续行">
        <h3 className="preview-section-title">连续行</h3>
        <RowGroup>
          {items.map(item => (
            <MediaRow
              key={item.title}
              title={item.title}
              subtitle={item.subtitle}
              duration={item.duration}
              actions={
                <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="更多操作">
                  ⋯
                </button>
              }
            />
          ))}
        </RowGroup>
      </section>
      <section className="preview-section" aria-label="媒体行">
        <h3 className="preview-section-title">媒体行</h3>
        <RowGroup>
          {items.map((item, index) => (
            <MediaRow
              key={item.title}
              media={
                <span className="preview-art" aria-hidden="true">
                  {'封面' + (index + 1)}
                </span>
              }
              title={item.title}
              subtitle={item.subtitle}
              meta="已关注 · 3 个视频"
              duration={item.duration}
              actions={
                <>
                  <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="关注">
                    关注
                  </button>
                  <button type="button" className="ui-btn ui-btn-ghost preview-icon-button" aria-label="更多操作">
                    ⋯
                  </button>
                </>
              }
            />
          ))}
        </RowGroup>
      </section>
      <section className="preview-section" aria-label="紧凑设置行">
        <h3 className="preview-section-title">紧凑设置行</h3>
        <RowGroup>
          <CompactRow title="播放缓存" description="上限 1.0 GB · 可回收" tail="1.0 GB" />
          <CompactRow title="插件封面缓存" description="上限 100 MB · 可回收" tail="648 KB" />
          <CompactRow title="下载文件" description="无固定上限" tail="24.0 GB" />
          <CompactRow title="一个长度很长的缓存名称用于检查说明换行" description="上限 9999999.9 GB · 可回收，说明在窄屏可以换行而容量仍然完整显示" tail="9999999.9 GB" />
        </RowGroup>
      </section>
      <section className="preview-section" aria-label="卡片列表">
        <h3 className="preview-section-title">卡片列表</h3>
        <CardList label="歌单卡片">
          <CardItem
            media={
              <span className="preview-art" aria-hidden="true">
                歌
              </span>
            }
            title="我的歌单"
            description="24 首歌曲 · 上周更新"
            ariaLabel="打开 我的歌单"
            onClick={() => undefined}
          />
          <CardItem
            media={
              <span className="preview-art" aria-hidden="true">
                藏
              </span>
            }
            title="收藏文件夹"
            description="8 个合集"
            ariaLabel="打开 收藏文件夹"
            onClick={() => undefined}
          />
          <CardItem
            media={
              <span className="preview-art" aria-hidden="true">
                关
              </span>
            }
            title="关注的 UP 主"
            description="12 位创作者"
            ariaLabel="打开 关注的 UP 主"
            onClick={() => undefined}
          />
        </CardList>
      </section>
    </div>
  )
}

function RowsPreview({variant = 'rows', theme = 'dark', state = 'ready', width, scale = 1}: {variant?: 'rows' | 'storage'; theme?: Theme; state?: StorageState; width?: number; scale?: number}) {
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme === 'light' || theme === 'glass' ? 'light' : 'dark'
    root.toggleAttribute('data-extension-theme', theme === 'plugin')
    const viewport = width ?? window.innerWidth
    root.dataset.layout = viewport <= 600 ? 'mobile' : 'desktop'
    root.style.setProperty('--text-scale', String(scale))
    if (theme !== 'glass' && theme !== 'flat') return () => root.style.removeProperty('--text-scale')
    const controller = createExtensionTheme(root, document)
    controller.apply({plugin: 'preview.' + theme, version: '1.0.0', theme: {id: theme, document: theme === 'glass' ? glass : flat, assets: {}}}, false, true)
    return () => {
      root.style.removeProperty('--text-scale')
      controller.clear()
    }
  }, [scale, theme, width])
  return (
    <ViewportProvider>
      <div className="preview preview-rows" style={width ? {width, maxWidth: '100%'} : undefined} data-variant={variant} data-state={state}>
        {variant === 'storage' ? <StorageOverviewContent {...storageFor(state)} /> : <RowsDemo />}
      </div>
    </ViewportProvider>
  )
}

export default {title: 'Rows/Shared layout', component: RowsPreview, parameters: {layout: 'fullscreen'}}
export const AllRows = {args: {variant: 'rows'}}
export const AllRowsLight = {args: {variant: 'rows', theme: 'light'}}
export const AllRowsNarrow = {args: {variant: 'rows', width: 320}}
export const StorageReady = {args: {variant: 'storage', state: 'ready'}}
export const StorageReadyLight = {args: {variant: 'storage', state: 'ready', theme: 'light'}}
export const StorageNarrow320 = {args: {variant: 'storage', state: 'ready', width: 320}}
export const StorageLargeText = {args: {variant: 'storage', state: 'ready', scale: 1.3}}
export const StorageNarrowLargeText = {args: {variant: 'storage', state: 'ready', width: 320, scale: 1.3}}
export const StorageLowSpace = {args: {variant: 'storage', state: 'low'}}
export const StorageMultiVolumeError = {args: {variant: 'storage', state: 'multiError'}}
export const StorageLongValues = {args: {variant: 'storage', state: 'long'}}
export const StorageNarrowLongValues = {args: {variant: 'storage', state: 'long', width: 320}}
export const StorageLoading = {args: {variant: 'storage', state: 'loading'}}
export const StorageError = {args: {variant: 'storage', state: 'error'}}
export const StorageEmpty = {args: {variant: 'storage', state: 'empty'}}
export const StoragePlugin = {args: {variant: 'storage', state: 'ready', theme: 'plugin'}}

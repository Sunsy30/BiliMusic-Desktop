import {CollectionDialog} from '../../src/shared/CollectionDialog'
import {useLayoutEffect, useState} from 'react'
import {ActionMenu} from '../../src/shared/ActionMenu'
import {SegmentedTabs} from '../../src/shared/SegmentedTabs'
import {ListSkeleton} from '../../src/shared/ListSkeleton'
import '../../src/styles/interaction-motion.css'
import {ListSearch} from '../../src/shared/ListSearch'
import {Select} from '../../src/shared/Select'
import {SearchHistoryStrip} from '../../src/features/search/SearchHistoryStrip'
import {installWindowShortcuts} from '../../src/app/windowShortcuts'
import {installOverlayBack} from '../../src/shared/overlayStack'
import '../../src/styles/global.css'
import '../../src/styles/theme.css'
import '../../src/styles/mobile.css'
import '../../src/styles/collections.css'
import '../../src/styles/mobile-pages.css'
import '../../src/styles/list-toolbar.css'
import '../../src/styles/controls.css'
import '../../src/styles/extension-theme.css'
import {createExtensionTheme} from '../../src/features/plugins/theme'
import glass from '../../docs/plugin-platform/examples/material-glass.json'
import flat from '../../docs/plugin-platform/examples/material-flat.json'
import '../../src/styles/theme-material.css'
import '../../src/styles/material-roles.css'
import './preview.css'

type State = 'ready' | 'disabled' | 'loading' | 'error' | 'long' | 'empty' | 'selected'
installOverlayBack()
function Tools({state = 'ready', theme = 'dark'}: {state?: State; theme?: 'light' | 'dark' | 'plugin' | 'glass' | 'flat'}) {
  const [section, setSection] = useState('music')
  useLayoutEffect(installWindowShortcuts, [])
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState(state === 'selected' ? 'title' : 'recent')
  const [cleared, setCleared] = useState(false)
  const [retry, setRetry] = useState(false)
  const locked = state === 'disabled' || state === 'loading'
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme === 'light' || theme === 'glass' ? 'light' : 'dark'
    root.toggleAttribute('data-extension-theme', theme === 'plugin')
    root.dataset.layout = window.innerWidth <= 600 ? 'mobile' : 'desktop'
    if (theme !== 'glass' && theme !== 'flat') return
    const controller = createExtensionTheme(root, document)
    controller.apply({plugin: 'preview.' + theme, version: '1.0.0', theme: {id: theme, document: theme === 'glass' ? glass : flat, assets: {}}}, false, true)
    return () => controller.clear()
  }, [theme])
  const history = Array.from({length: 30}, (_, index) => ['孙燕姿', 'YOASOBI', '陈奕迅', '周杰伦'][index % 4] + ' · ' + (index + 1))
  return (
    <ViewportProvider>
      <section className="preview" aria-label="音乐库" data-state={state}>
        <SegmentedTabs
          className="library-tabs"
          label="内容"
          idPrefix="preview"
          panelId="preview-panel"
          tabs={[
            {id: 'music', label: '歌曲'},
            {id: 'playlist', label: '歌单'}
          ]}
          value={section}
          onChange={setSection}
        />
        <div id="preview-panel" role="tabpanel" aria-labelledby={'preview-' + section}>
          <div className="library-list-toolbar library-list-toolbar-compact">
            <Select
              label="歌曲排序"
              value={order}
              disabled={locked}
              options={[
                {value: 'recent', label: '最近添加'},
                {value: 'title', label: '按歌名'},
                {value: 'artist', label: '按歌手'}
              ]}
              onChange={setOrder}
            />
            <div className="library-toolbar-icons">
              <ListSearch query={query} count={1} onChange={setQuery} disabled={locked} />
              <ActionMenu label="列表操作" disabled={locked}>
                {close => (
                  <button
                    type="button"
                    onClick={() => {
                      setOrder('title')
                      close()
                    }}
                  >
                    按标题排列
                  </button>
                )}
              </ActionMenu>
            </div>
          </div>
          {state === 'loading' && <ListSkeleton immediate label="正在加载" />}
          {state === 'empty' && <p role="status">暂无搜索记录</p>}
          {state === 'long' && <p className="preview-long">{'YOASOBI・群青 / '.repeat(12)}</p>}
          {state === 'error' && !retry && (
            <button className="ui-btn" onClick={() => setRetry(true)}>
              重试
            </button>
          )}
          {!cleared && (state === 'ready' || state === 'selected' || retry) && <SearchHistoryStrip history={history} clearing={false} onSearch={setQuery} onClear={async () => setCleared(true)} />}
        </div>
      </section>
    </ViewportProvider>
  )
}
export default {title: 'Library/Tools', component: Tools, parameters: {layout: 'fullscreen'}}
export const Ready = {args: {state: 'ready'}}
export const Light = {args: {theme: 'light'}}
export const Glass = {args: {theme: 'glass'}}
export const Flat = {args: {theme: 'flat'}}
export const Plugin = {args: {theme: 'plugin'}}
export const Loading = {args: {state: 'loading'}}
export const Empty = {args: {state: 'empty'}}
export const Long = {args: {state: 'long'}}
export const ErrorState = {args: {state: 'error'}}
export const Disabled = {args: {state: 'disabled'}}
export const Selected = {args: {state: 'selected'}}

import '../../src/styles/safe-area.css'

import {ViewportProvider} from '../../src/shared/ViewportProvider'
import '../../src/shared/viewport.css'

function NavigationPreview() {
  useLayoutEffect(() => {
    document.documentElement.dataset.layout = 'mobile'
  }, [])
  return (
    <button type="button" className="rail-button">
      音乐库
    </button>
  )
}
export const Navigation = {render: NavigationPreview}

function DialogPreview({mode}: {readonly mode: 'light' | 'dark'}) {
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = mode
    root.dataset.layout = 'desktop'
    const controller = createExtensionTheme(root, document)
    const theme = {...glass, light: {...glass.light, danger: '#5a130f'}, dark: {...glass.dark, danger: '#ffc1bb'}}
    controller.apply({plugin: 'preview.glass', version: '1.0.0', theme: {id: 'glass', document: theme, assets: {}}}, false, true)
    return () => controller.clear()
  }, [mode])
  const [open, setOpen] = useState(false)
  useLayoutEffect(installWindowShortcuts, [])
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        编辑搭配
      </button>
      <button type="button" className="ui-btn ui-btn-danger">
        普通操作
      </button>
      {open && (
        <CollectionDialog title="放弃未保存的修改？" presentation="auto" trusted onClose={() => setOpen(false)}>
          <button type="button" className="ui-btn ui-btn-danger">
            放弃修改
          </button>
        </CollectionDialog>
      )}
    </>
  )
}
export const ResponsiveDialog = {render: () => <DialogPreview mode="light" />}
export const DarkDialog = {render: () => <DialogPreview mode="dark" />}

import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {SearchField} from '../../src/features/search/SearchField'
import '../../src/styles/search-suggestions.css'
import '../../src/shared/video-result.css'

function SearchLayerPreview() {
  const [query, setQuery] = useState('')
  const [client] = useState(() => {
    const cache = new QueryClient()
    cache.setQueryData(['search-suggestions', '音乐'], ['音乐现场', '音乐合集', '音乐推荐'])
    return cache
  })
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.layout = 'desktop'
    root.dataset.theme = 'dark'
    const theme = createExtensionTheme(root, document)
    theme.apply({plugin: 'preview.glass', version: '1', theme: {id: 'glass', document: glass, assets: {}}}, false, true)
    return () => theme.clear()
  }, [])
  return (
    <QueryClientProvider client={client}>
      <div className="stage-route-frame">
        <form className="topbar searching">
          <span>搜索</span>
          <SearchField value={query} focused history={['历史记录', '上次搜索']} onFocus={() => {}} onBlur={() => {}} onChange={setQuery} onSearch={setQuery} onClear={() => setQuery('')} onClearHistory={async () => {}} />
        </form>
        <div className="stage-scroll">
          <section className="search-results video-result-layout">
            <button className="video-result-play" type="button">
              <span className="video-result-cover">
                <span className="video-result-duration">03:20</span>
              </span>
              测试视频
            </button>
          </section>
        </div>
      </div>
    </QueryClientProvider>
  )
}

export const SearchLayer = {render: () => <SearchLayerPreview />}

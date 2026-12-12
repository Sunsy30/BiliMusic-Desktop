import {useLayoutEffect, useState} from 'react'
import {ListSearch} from '../../src/shared/ListSearch'
import {Select} from '../../src/shared/Select'
import {SearchHistoryStrip} from '../../src/features/search/SearchHistoryStrip'
import {installOverlayBack} from '../../src/shared/overlayStack'
import '../../src/styles/global.css'
import '../../src/styles/theme.css'
import '../../src/styles/mobile.css'
import '../../src/styles/collections.css'
import '../../src/styles/mobile-pages.css'
import '../../src/styles/list-toolbar.css'
import '../../src/styles/controls.css'
import '../../src/styles/extension-theme.css'
import './preview.css'

type State = 'ready' | 'disabled' | 'loading' | 'error' | 'long' | 'empty' | 'selected'
installOverlayBack()
function Tools({state = 'ready', theme = 'dark'}: {state?: State; theme?: 'light' | 'dark' | 'plugin'}) {
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState(state === 'selected' ? 'title' : 'recent')
  const [cleared, setCleared] = useState(false)
  const [retry, setRetry] = useState(false)
  const locked = state === 'disabled' || state === 'loading'
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme === 'light' ? 'light' : 'dark'
    root.toggleAttribute('data-extension-theme', theme === 'plugin')
    root.dataset.layout = window.innerWidth <= 600 ? 'mobile' : 'desktop'
  }, [theme])
  const history = Array.from({length: 30}, (_, index) => ['孙燕姿', 'YOASOBI', '陈奕迅', '周杰伦'][index % 4] + ' · ' + (index + 1))
  return (
    <ViewportProvider>
      <section className="preview" aria-label="音乐库" data-state={state}>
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
          </div>
        </div>
        {state === 'loading' && <div role="status" className="preview-loading" aria-label="正在加载" />}
        {state === 'empty' && <p role="status">暂无搜索记录</p>}
        {state === 'long' && <p className="preview-long">{'YOASOBI・群青 / '.repeat(12)}</p>}
        {state === 'error' && !retry && (
          <button className="ui-btn" onClick={() => setRetry(true)}>
            重试
          </button>
        )}
        {!cleared && (state === 'ready' || state === 'selected' || retry) && <SearchHistoryStrip history={history} clearing={false} onSearch={setQuery} onClear={async () => setCleared(true)} />}
      </section>
    </ViewportProvider>
  )
}
export default {title: 'Library/Tools', component: Tools, parameters: {layout: 'fullscreen'}}
export const Ready = {args: {state: 'ready'}}
export const Light = {args: {theme: 'light'}}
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

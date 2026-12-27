import {type InfiniteData, type QueryClient, type QueryKey} from '@tanstack/react-query'
import type {CreatorVideoOrder} from '../../domain/bilibili'

const orders = [
  ['pubdate', '最新发布'],
  ['click', '最多播放']
] as const

export function resetCreatorVideoPages(client: QueryClient, queryKey: QueryKey) {
  void client.cancelQueries({queryKey, exact: true})
  client.setQueryData<InfiniteData<unknown>>(queryKey, cached => (cached && cached.pages.length > 1 ? {pages: cached.pages.slice(0, 1), pageParams: cached.pageParams.slice(0, 1)} : cached))
}

export function CreatorVideoSort({order, onChange, themeVariant}: {readonly order: CreatorVideoOrder; readonly onChange: (order: CreatorVideoOrder) => void; readonly themeVariant?: 'toolbar'}) {
  return (
    <div className="creator-video-sort inline-action-group" role="group" aria-label="投稿排序">
      {orders.map(([value, label]) => (
        <button key={value} type="button" className="ui-btn ui-btn-ghost inline-action" {...(themeVariant ? {'data-theme-part': 'button', 'data-theme-variant': themeVariant} : {})} data-focus={`creator-sort-${value}`} aria-pressed={order === value} onClick={() => order !== value && onChange(value)}>
          {label}
        </button>
      ))}
    </div>
  )
}

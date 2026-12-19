// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {CardItem, CardList, CompactRow, MediaRow, PageHeader, RowGroup} from '../src/shared/Rows'

afterEach(cleanup)

describe('shared row primitives', () => {
  test('PageHeader keeps the title and trailing actions on one tail line', () => {
    const {container} = render(
      <PageHeader
        title="英语博客"
        subtitle="第 42 期"
        leading={
          <button type="button" aria-label="返回">
            ‹
          </button>
        }
        actions={<button type="button">更多</button>}
      />
    )
    expect(screen.getByRole('heading', {name: '英语博客'}).tagName).toBe('H2')
    expect(screen.getByText('第 42 期')).toBeTruthy()
    const actions = container.querySelector('.ui-page-header-actions')
    expect(actions?.classList.contains('ui-tail-actions')).toBe(true)
    expect(actions?.querySelector('button')?.textContent).toBe('更多')
    expect(container.querySelector('.ui-page-header-lead button')?.getAttribute('aria-label')).toBe('返回')
  })

  test('RowGroup and CompactRow expose consecutive rows without clipping the tail', () => {
    const {container} = render(
      <RowGroup as="ul" aria-label="占用明细">
        <CompactRow as="li" title="播放缓存" description="上限 1.0 GB · 可回收" tail="1.0 GB" />
        <CompactRow as="li" title="插件封面缓存" description="上限 100 MB · 可回收" tail="648 KB" />
      </RowGroup>
    )
    const group = screen.getByRole('list', {name: '占用明细'})
    expect(group.tagName).toBe('UL')
    expect(group.hasAttribute('data-divided')).toBe(false)
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    const row = container.querySelector('.ui-compact-row') as HTMLElement
    expect(row.querySelector('.ui-compact-row-copy')?.textContent).toContain('播放缓存')
    expect(row.querySelector('.ui-compact-row-description')?.textContent).toBe('上限 1.0 GB · 可回收')
    expect(row.querySelector('.ui-compact-row-tail')?.textContent).toBe('1.0 GB')
    expect(container.querySelectorAll('.ui-row-group[data-divided="false"]')).toHaveLength(0)
  })

  test('RowGroup can disable dividers for card-like groups', () => {
    const {container} = render(
      <RowGroup divided={false} className="cards">
        <span>一</span>
        <span>二</span>
      </RowGroup>
    )
    expect(container.querySelector('.ui-row-group[data-divided="false"]')).toBeTruthy()
  })

  test('MediaRow separates row playback from trailing actions', () => {
    const play = vi.fn()
    const more = vi.fn()
    const {container} = render(
      <MediaRow
        media={<span>封</span>}
        title="群青"
        subtitle="YOASOBI"
        meta="已关注"
        duration="04:02"
        ariaLabel="播放 群青"
        focusId="row-play"
        current
        actions={
          <button type="button" onClick={more}>
            更多
          </button>
        }
        onClick={play}
      />
    )
    const row = container.querySelector('.ui-media-row') as HTMLElement
    expect(row.dataset.materialRole).toBe('row')
    expect(row.getAttribute('data-current-row')).toBe('true')
    const main = screen.getByRole('button', {name: '播放 群青'})
    expect(main.getAttribute('data-focus')).toBe('row-play')
    fireEvent.click(main)
    expect(play).toHaveBeenCalledTimes(1)
    expect(more).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', {name: '更多'}))
    expect(more).toHaveBeenCalledTimes(1)
    expect(play).toHaveBeenCalledTimes(1)
  })

  test('CardList and CardItem expose list semantics and separate actions', () => {
    const open = vi.fn()
    const more = vi.fn()
    const {container} = render(
      <CardList label="歌单卡片">
        <CardItem
          media={<span>歌</span>}
          title="我的歌单"
          description="24 首歌曲"
          ariaLabel="打开 我的歌单"
          onClick={open}
          actions={
            <button type="button" onClick={more}>
              更多
            </button>
          }
        />
      </CardList>
    )
    expect(screen.getByRole('list', {name: '歌单卡片'})).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', {name: '打开 我的歌单'}))
    expect(open).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', {name: '更多'}))
    expect(more).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.ui-card-item-title')?.textContent).toBe('我的歌单')
  })
})

import {useLayoutEffect, useRef, type PointerEvent, type RefObject} from 'react'
import {accountEpoch} from '../../services/accountScope'
import type {Track} from '../../domain/track'
import {startListDrag, type DragPoint, type ListDrop} from '../../shared/listDrag'
import {usePlayerStore} from './playerStore'
import type {QueueReorderScope} from './queueGroups'

type Drop = ListDrop & {id: string}
type Drag = {
  controller: NonNullable<ReturnType<typeof startListDrag<Drop>>>
  scope: QueueReorderScope
  ids: string[]
  order: string[]
}

function findDrop(list: HTMLElement, source: HTMLElement, block: HTMLElement, scope: QueueReorderScope, {x, y}: DragPoint): Drop | undefined {
  const part = scope === 'part'
  const selector = part ? '[data-queue-part]' : '[data-queue-block]'
  const hit = document.elementFromPoint(x, y)
  let row = hit?.closest<HTMLElement>(selector)
  if (!row && !part && hit === list && list.lastElementChild instanceof HTMLElement && y >= list.lastElementChild.getBoundingClientRect().bottom) {
    const blocks = list.querySelectorAll<HTMLElement>(selector)
    row = blocks[blocks.length - 1]
  }
  if (!row || !list.contains(row) || row === (part ? source : block)) return
  if (part && row.closest('[data-queue-block]') !== block) return
  const id = row.dataset.queuePart ?? row.dataset.queueBlock
  if (!id) return
  const rect = row.getBoundingClientRect()
  return {row, id, position: y < rect.top + rect.height / 2 ? 'before' : 'after'}
}

export function useQueueDrag(root: RefObject<HTMLDivElement | null>, open: boolean, groups: {tracks: Track[]}[]) {
  const current = useRef<Drag | undefined>(undefined)
  useLayoutEffect(() => {
    const cancel = () => current.current?.controller.finish()
    window.addEventListener('bilimusic-account-changing', cancel)
    return () => {
      window.removeEventListener('bilimusic-account-changing', cancel)
      cancel()
    }
  }, [open])

  const cancelPointer = (event: PointerEvent<HTMLDivElement>) => {
    const drag = current.current?.controller
    if (drag?.pointer === event.pointerId) drag.finish()
  }

  return {
    start(event: PointerEvent<HTMLButtonElement>, ids: string[], scope: QueueReorderScope) {
      const list = root.current
      const row = event.currentTarget.closest<HTMLElement>('.queue-entry')
      const block = row?.closest<HTMLElement>('[data-queue-block]')
      if (!open || !list || !row || !block || current.current || event.button !== 0 || !event.isPrimary) return
      const account = accountEpoch()
      const controller = startListDrag({
        list,
        row,
        scroller: list,
        pointer: event.pointerId,
        start: {x: event.clientX, y: event.clientY},
        kind: 'queue',
        valid: () => root.current === list && accountEpoch() === account,
        hitTest: point => findDrop(list, row, block, scope, point),
        onEnd: () => {
          current.current = undefined
        }
      })
      if (!controller) return
      event.preventDefault()
      event.stopPropagation()
      // WindowedRows keeps the focused row mounted during drag auto-scroll.
      if (row.closest('.queue-window')) event.currentTarget.focus({preventScroll: true})
      current.current = {controller, scope, ids, order: usePlayerStore.getState().queue.map(track => track.id)}
    },
    events: {
      onPointerMove(event: PointerEvent<HTMLDivElement>) {
        const drag = current.current?.controller
        if (drag?.pointer === event.pointerId) drag.move({x: event.clientX, y: event.clientY})
      },
      onPointerUp(event: PointerEvent<HTMLDivElement>) {
        const drag = current.current
        if (drag?.controller.pointer !== event.pointerId) return
        const drop = drag.controller.finish({x: event.clientX, y: event.clientY})
        if (!drop) return
        const state = usePlayerStore.getState()
        if (state.queue.length !== drag.order.length || state.queue.some((track, index) => track.id !== drag.order[index])) return
        const {id, position} = drop
        const target = drag.scope === 'group' ? groups.find(group => group.tracks[0].id === id)?.tracks.map(track => track.id) : [id]
        if (target) state.reorderQueueRows(drag.ids, target, position, drag.scope)
      },
      onPointerCancel: cancelPointer,
      onLostPointerCapture: cancelPointer
    }
  }
}

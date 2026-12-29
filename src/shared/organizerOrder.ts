import type {DragPoint, DropSide, ListDrop} from './listDrag'

export type OrganizeItem = {id: string; name: string; group?: string}

export function moveOrderItem(items: OrganizeItem[], id: string, target: string, side: DropSide): OrganizeItem[] {
  if (id === target) return items
  const source = items.find(item => item.id === id)
  const destination = items.find(item => item.id === target)
  if (!source || !destination || source.group !== destination.group) return items
  const group = items.filter(item => item.group === source.group)
  const from = group.indexOf(source)
  const index = group.indexOf(destination) + Number(side === 'after')
  const to = index > from ? index - 1 : index
  if (from === to) return items
  group.splice(from, 1)
  group.splice(to, 0, source)
  let next = 0
  return items.map(item => (item.group === source.group ? group[next++] : item))
}

type Drop = ListDrop & {id: string}
type Bounds = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>

export function dropPlacement(point: DragPoint, rect: Bounds, sameLine: boolean, rtl: boolean) {
  const horizontal = sameLine && point.y >= rect.top && point.y < rect.bottom
  const before = horizontal ? point.x < (rect.left + rect.right) / 2 !== rtl : point.y < (rect.top + rect.bottom) / 2
  const position: DropSide = before ? 'before' : 'after'
  const axis = horizontal ? (rtl ? 'rtl' : 'x') : undefined
  return {position, axis} as const
}

function isGap(list: HTMLElement, element: Element | null) {
  return element?.parentElement === list && (element.hasAttribute?.('data-gallery-line') || element.hasAttribute?.('data-window-spacer'))
}

function edgeCard(list: HTMLElement, last: boolean) {
  let child = last ? list.lastElementChild : list.firstElementChild
  while (child?.hasAttribute?.('data-window-spacer')) child = last ? child.previousElementSibling : child.nextElementSibling
  if (child?.hasAttribute?.('data-gallery-line')) return last ? child.lastElementChild : child.firstElementChild
  return child
}

function directChild(list: HTMLElement, element: Element | null): HTMLElement | undefined {
  if (!element || element === list || isGap(list, element) || !list.contains(element)) return
  for (let child = element; child.parentElement; child = child.parentElement) {
    if (child.parentElement.hasAttribute?.('data-gallery-line') && child.parentElement.parentElement === list) return child as HTMLElement
    if (child.parentElement === list) return child instanceof HTMLElement ? child : undefined
  }
}

// Use the visible hit and a few neighboring points for the gaps in a wrapping gallery.
export function organizerDrop(list: HTMLElement, source: HTMLElement, point: DragPoint, origin: Bounds, grid: boolean, rtl: boolean, accepts: (id: string, side: DropSide) => boolean): Drop | undefined {
  const hit = document.elementFromPoint(point.x, point.y)
  let row = directChild(list, hit)
  if (!row) {
    // Never probe through a sticky control, overlay, or the dragged row's original slot.
    if ((!hit?.contains(list) && !isGap(list, hit)) || (point.x >= origin.left && point.x < origin.right && point.y >= origin.top && point.y < origin.bottom)) return
    const offsets = grid
      ? [
          [-12, 0],
          [12, 0],
          [0, -16],
          [0, 16]
        ]
      : [
          [0, -12],
          [0, 12]
        ]
    for (const [x, y] of offsets) {
      row = directChild(list, document.elementFromPoint(point.x + x, point.y + y))
      if (row) break
    }
    if (!row) {
      const edge = [edgeCard(list, false), edgeCard(list, true)]
      for (const [index, element] of edge.entries()) {
        if (!(element instanceof HTMLElement) || element === source || !element.dataset.orderRow) continue
        const rect = element.getBoundingClientRect()
        if (index === 0 && point.y < rect.top && rect.top - point.y <= 40 && point.x >= rect.left && point.x < rect.right) row = element
        if (index === 1 && point.y >= rect.bottom && point.y - rect.bottom <= 40 && point.x >= rect.left && point.x < rect.right) row = element
      }
    }
  }
  const id = row?.dataset.orderRow
  if (!row || row === source || !id) return
  const rect = row.getBoundingClientRect()
  const sameLine =
    grid &&
    [row.previousElementSibling, row.nextElementSibling].some(peer => {
      if (!peer) return false
      const bounds = peer === source ? origin : peer.getBoundingClientRect()
      return Math.abs(bounds.top - rect.top) < 2 && Math.abs(bounds.left - rect.left) > 1
    })
  const placement = dropPlacement(point, rect, sameLine, rtl)
  if (accepts(id, placement.position)) return {row, id, ...placement}
}

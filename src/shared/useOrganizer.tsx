import {useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent} from 'react'
import {Check, GripVertical, ListFilter, LoaderCircle, X} from './icons'
import {accountEpoch} from '../services/accountScope'
import {useListPreferences, useSaveListPreferences} from '../services/listPreferences'
import {rankChanges, type ListPreference} from '../services/listOrdering'
import {commandErrorMessage} from '../services/desktopApi'
import {startListDrag, verticalScrollContainer, type DropSide, type ListDrop} from './listDrag'
import {moveOrderItem, organizerDrop, type OrganizeItem} from './organizerOrder'
import {registerBackMode} from './overlayStack'
import '../styles/list-organizer.css'

type SaveOrder = (expected: string[], ordered: string[]) => Promise<void>
type Draft = {items: OrganizeItem[]; expected: string[]; epoch: number; scope: string}
type Drop = ListDrop & {id: string}

export function manualOrderChanges(beforeItems: readonly OrganizeItem[], afterItems: readonly OrganizeItem[], preferences: ListPreference[], entity?: string, manualSortGroup?: string) {
  const beforeByGroup = new Map<string | undefined, string[]>()
  const afterByGroup = new Map<string | undefined, string[]>()
  for (const item of beforeItems) {
    const ids = beforeByGroup.get(item.group) ?? []
    ids.push(item.id)
    beforeByGroup.set(item.group, ids)
  }
  for (const item of afterItems) {
    const ids = afterByGroup.get(item.group) ?? []
    ids.push(item.id)
    afterByGroup.set(item.group, ids)
  }
  const changes: ListPreference[] = []
  const changedGroups = new Set<string | undefined>()
  for (const [group, afterIds] of afterByGroup) {
    const beforeIds = beforeByGroup.get(group) ?? []
    const changed = beforeIds.length !== afterIds.length || beforeIds.some((id, index) => id !== afterIds[index])
    if (!changed) continue
    changedGroups.add(group)
    changes.push(...rankChanges(afterIds, preferences))
  }
  const resetRule = manualSortGroup !== undefined ? changedGroups.has(manualSortGroup) : changedGroups.size > 0
  const rule = entity && preferences.find(row => row.entity === entity)?.sortRule
  // Persist the visible order and its rule together even if the old ranks already match.
  if (entity && resetRule && rule && rule !== 'source:asc') changes.push({entity, sortRule: 'source:asc'})
  return changes
}

export function useOrganizer(items: OrganizeItem[], label: string, options: {saveOrder?: SaveOrder; expected?: string[]; layout?: 'grid' | 'list'; scope?: string; manualSortEntity?: string; manualSortGroup?: string; themeVariant?: 'toolbar'} = {}) {
  const query = useListPreferences(),
    savePreferences = useSaveListPreferences()
  const scope = options.scope ?? ''
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const operation = useRef<Draft | undefined>(undefined)
  const saving = useRef(false)
  const scopeRef = useRef(scope)
  const drag = useRef<ReturnType<typeof startListDrag<Drop>>>(undefined)
  const draggedId = useRef<string | undefined>(undefined)
  const [pinnedKey, pin] = useState<string>()
  const controls = useRef<HTMLSpanElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const keyboardFocus = useRef<{button: HTMLButtonElement; id: string; list: HTMLElement | null} | undefined>(undefined)
  const canEdit = items.length >= 2 && (Boolean(options.saveOrder) || !query.isPending)
  const cancel = () => {
    const restore = operation.current && operation.current.epoch === accountEpoch() && operation.current.scope === scopeRef.current && controls.current?.contains(document.activeElement)
    if (restore)
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) opener.current?.focus({preventScroll: true})
      })
    operation.current = undefined
    saving.current = false
    drag.current?.finish()
    keyboardFocus.current = undefined
    setDraft(undefined)
    setError('')
    setBusy(false)
  }
  useEffect(() => {
    if (scopeRef.current === scope) return
    scopeRef.current = scope
    cancel()
  }, [scope])
  useEffect(() => {
    // Activity disconnects effects while a covered draft remains mounted.
    // Keep its token until cancellation, scope change or a completed save.
    if (operation.current && operation.current.epoch !== accountEpoch()) cancel()
    window.addEventListener('bilimusic-account-changing', cancel)
    return () => {
      drag.current?.finish()
      window.removeEventListener('bilimusic-account-changing', cancel)
    }
  }, [])
  useLayoutEffect(() => {
    const target = keyboardFocus.current
    keyboardFocus.current = undefined
    if (!target) return
    const button = target.button.isConnected ? target.button : Array.from(target.list?.querySelectorAll<HTMLButtonElement>('.order-drag-handle') ?? []).find(el => el.closest<HTMLElement>('[data-order-row]')?.dataset.orderRow === target.id)
    if (!button?.isConnected) return
    if (document.activeElement !== button) button.focus({preventScroll: true})
    button.scrollIntoView({block: 'nearest', inline: 'nearest'})
  }, [draft])
  const start = () => {
    const next = {items, expected: options.expected ?? items.map(item => item.id), epoch: accountEpoch(), scope}
    operation.current = next
    saving.current = false
    setDraft(next)
    setError('')
  }
  const activeDraft = draft?.scope === scope ? draft : undefined
  const editing = Boolean(activeDraft)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const cancelRef = useRef(cancel)
  cancelRef.current = cancel
  useEffect(() => {
    if (!editing) return
    return registerBackMode(
      () => {
        const element = controls.current
        if (!element) return true
        if (!element.isConnected || element.closest('[hidden],[inert]')) return false
        return typeof getComputedStyle !== 'function' || getComputedStyle(element).display !== 'none'
      },
      () => {
        if (!busyRef.current) cancelRef.current()
      }
    )
  }, [editing])
  const finish = async () => {
    const token = operation.current
    if (!activeDraft || !token || busy || drag.current || saving.current) return
    const current = () => operation.current === token && token.epoch === accountEpoch() && token.scope === scopeRef.current && token.scope === scope
    const before = options.expected ?? items.map(item => item.id)
    if (!current() || before.length !== token.expected.length || !token.expected.every((id, index) => id === before[index])) {
      setError('列表已变化，请取消后重新整理')
      return
    }
    if (activeDraft === token) {
      cancel()
      return
    }
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const ordered = activeDraft.items.map(item => item.id)
      if (options.saveOrder) await options.saveOrder(token.expected, ordered)
      else {
        const changes = manualOrderChanges(token.items, activeDraft.items, query.data?.preferences || [], options.manualSortEntity, options.manualSortGroup)
        if (changes.length) await savePreferences(changes)
      }
      if (current()) cancel()
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (operation.current === token) {
        saving.current = false
        setBusy(false)
      }
    }
  }
  const move = (id: string, target: string, side: DropSide) => {
    if (!activeDraft) return
    const next = moveOrderItem(activeDraft.items, id, target, side)
    if (next !== activeDraft.items) setDraft({...activeDraft, items: next})
  }
  const {draftById, groupIds} = useMemo(() => {
    const draftById = new Map<string, {group?: string; index: number; name: string}>()
    const groupIds = new Map<string | undefined, string[]>()
    for (const {id, group, name} of activeDraft?.items ?? []) {
      const peers = groupIds.get(group) ?? []
      draftById.set(id, {group, name, index: peers.length})
      peers.push(id)
      groupIds.set(group, peers)
    }
    return {draftById, groupIds}
  }, [activeDraft])
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const pointer = drag.current
    const id = draggedId.current
    if (pointer?.pointer !== event.pointerId || !id) return
    const drop = pointer.finish({x: event.clientX, y: event.clientY})
    if (drop) move(id, drop.id, drop.position)
  }
  const cancelPointer = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerId === drag.current?.pointer) drag.current.finish()
  }
  const themeAttributes = options.themeVariant ? {'data-theme-part': 'button', 'data-theme-variant': options.themeVariant} : {}
  return {
    editing: Boolean(activeDraft),
    pinnedKey,
    canEdit,
    start,
    cancel,
    error,
    // Preserve slots of fixed entries (e.g. linked folders between folders and collections).
    order: <T,>(rows: T[], key: (row: T) => string): T[] => {
      if (!activeDraft) return rows
      const byId = new Map(rows.map(row => [key(row), row]))
      const byGroup = new Map([...groupIds].map(([group, ids]) => [group, ids.filter(id => byId.has(id))]))
      const indices = new Map<string | undefined, number>()
      return rows.map(row => {
        const item = draftById.get(key(row))
        if (!item) return row
        const index = indices.get(item.group) ?? 0
        indices.set(item.group, index + 1)
        const id = byGroup.get(item.group)?.[index]
        return id === undefined ? row : (byId.get(id) ?? row)
      })
    },
    listProps: {
      'data-order-list': activeDraft ? '' : undefined,
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        if (event.pointerId === drag.current?.pointer) drag.current.move({x: event.clientX, y: event.clientY})
      },
      onPointerUp,
      onPointerCancel: cancelPointer,
      onLostPointerCapture: cancelPointer
    },
    rowProps: (id: string) => ({'data-order-row': draftById.has(id) ? id : undefined}),
    handle: (id: string, className = 'action-menu-trigger') => {
      const item = draftById.get(id)
      if (!item || !activeDraft) return
      const peers = groupIds.get(item.group)!
      const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault()
          event.stopPropagation()
          drag.current.finish()
          return
        }
        const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : 0
        if (!step) return
        event.preventDefault()
        event.stopPropagation()
        const destination = peers[item.index + step]
        if (destination && !drag.current && !busy) {
          keyboardFocus.current = {button: event.currentTarget, id, list: event.currentTarget.closest('[data-order-list]')}
          move(id, destination, step < 0 ? 'before' : 'after')
        }
      }
      return (
        <button
          type="button"
          className={`${className} order-drag-handle`}
          disabled={busy || peers.length < 2}
          title="拖动调整顺序"
          aria-label={`调整 ${item.name} 的顺序`}
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
          onKeyDown={onKeyDown}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0 || drag.current || busy) return
            const list = event.currentTarget.closest<HTMLElement>('[data-order-list]')
            const row = event.currentTarget.closest<HTMLElement>('[data-order-row]')
            const token = operation.current
            if (!list || !row || !token || token.scope !== scopeRef.current || token.epoch !== accountEpoch()) return
            const grid = options.layout === 'grid'
            const rtl = grid && getComputedStyle(list).direction === 'rtl'
            const scroller = verticalScrollContainer(list)
            drag.current = startListDrag({
              list,
              row,
              scroller,
              header: list.closest('.library-view')?.querySelector<HTMLElement>('.playlist-sticky-toolbar'),
              pointer: event.pointerId,
              start: {x: event.clientX, y: event.clientY},
              kind: 'order',
              moveX: grid,
              valid: () => operation.current === token && token.epoch === accountEpoch() && token.scope === scopeRef.current,
              hitTest: (point, origin) =>
                organizerDrop(list, row, point, origin, grid, rtl, (target, side) => {
                  const peer = draftById.get(target)
                  if (!peer || peer.group !== item.group) return false
                  return side === 'before' ? peer.index !== item.index + 1 : peer.index !== item.index - 1
                }),
              onEnd: () => {
                drag.current = undefined
                draggedId.current = undefined
                pin(undefined)
              }
            })
            if (drag.current) {
              draggedId.current = id
              pin(id)
            }
          }}
        >
          <GripVertical size={18} />
        </button>
      )
    },
    controls: (
      <span ref={controls} className="organizer-controls" data-editing={Boolean(activeDraft)}>
        {activeDraft ? (
          <>
            <button type="button" title="取消整理" aria-label="取消整理" {...themeAttributes} disabled={busy} onClick={cancel}>
              <X size={17} />
            </button>
            <button type="button" className="organizer-done" title="完成整理" aria-label="完成整理" {...themeAttributes} disabled={busy} onClick={() => void finish()}>
              {busy ? <LoaderCircle className="spin" size={17} /> : <Check size={17} />}
            </button>
          </>
        ) : (
          <button type="button" ref={opener} title={label} aria-label={label} {...themeAttributes} disabled={!canEdit} onClick={start}>
            <ListFilter size={18} />
          </button>
        )}
      </span>
    )
  }
}
export type Organizer = ReturnType<typeof useOrganizer>

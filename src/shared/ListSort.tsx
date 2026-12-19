import {ArrowUpDown, CalendarDays, ChartNoAxesColumnIncreasing, Check, ChevronDown, ListOrdered, Type} from './icons'
import {useEffect, useRef, useState} from 'react'
import {ActionMenu} from './ActionMenu'
import {useCompactLayout} from './useCompactLayout'
import {useListPreferences, useSaveListPreferences} from '../services/listPreferences'
import type {SortRule} from '../services/listOrdering'
import {commandErrorMessage} from '../services/desktopApi'
import {accountEpoch} from '../services/accountScope'
import '../styles/list-sorting.css'

const emptySortValues: Record<string, number> = {}

export function useListSort(entity: string) {
  const query = useListPreferences()
  return {rule: query.data?.preferences.find(p => p.entity === entity)?.sortRule || 'source:asc', dates: query.data?.dates || emptySortValues, playCounts: query.data?.playCounts || emptySortValues}
}

export function ListSort({entity, customOrder = false, disabled}: {readonly entity: string; readonly customOrder?: boolean; readonly disabled?: boolean}) {
  const {rule} = useListSort(entity),
    save = useSaveListPreferences(),
    compact = useCompactLayout()
  const [operationState, setOperationState] = useState({entity, busy: false, error: ''})
  const busy = operationState.entity === entity && operationState.busy
  const error = operationState.entity === entity ? operationState.error : ''
  const operation = useRef(0)
  const entityRef = useRef(entity)
  useEffect(() => {
    entityRef.current = entity
    operation.current++
  }, [entity])
  useEffect(() => {
    const reset = () => {
      operation.current++
      setOperationState(previous => ({...previous, busy: false, error: ''}))
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => window.removeEventListener('bilimusic-account-changing', reset)
  }, [])
  const [mode, direction] = rule.split(':')
  const modes = [
    {id: 'source', label: customOrder ? '自定义顺序' : '默认顺序', Icon: ListOrdered},
    {id: 'name', label: '名称顺序', Icon: Type},
    {id: 'date', label: '发布日期', Icon: CalendarDays},
    {id: 'plays', label: '播放量', Icon: ChartNoAxesColumnIncreasing}
  ]
  const orderLabel = mode === 'date' ? (direction === 'desc' ? '从新到旧' : '从旧到新') : mode === 'plays' ? (direction === 'desc' ? '从高到低' : '从低到高') : direction === 'desc' ? '倒序' : '正序'
  const change = async (next: string) => {
    const epoch = accountEpoch()
    const request = ++operation.current
    setOperationState({entity, busy: true, error: ''})
    try {
      const reverse = mode === next ? (direction === 'asc' ? 'desc' : 'asc') : ['date', 'plays'].includes(next) ? 'desc' : 'asc'
      await save([{entity, sortRule: `${next}:${reverse}` as SortRule}])
    } catch (cause) {
      if (request === operation.current && epoch === accountEpoch() && entity === entityRef.current) setOperationState(previous => (previous.entity === entity ? {...previous, error: commandErrorMessage(cause)} : previous))
    } finally {
      if (request === operation.current && epoch === accountEpoch() && entity === entityRef.current) setOperationState(previous => (previous.entity === entity ? {...previous, busy: false} : previous))
    }
  }
  return (
    <span className="list-sort-control">
      <ActionMenu
        label="列表排序"
        panelClassName="list-sort-menu"
        touchSheet={compact}
        disabled={disabled}
        icon={
          <>
            <ArrowUpDown size={16} />
            <span className="sort-current-label">{modes.find(item => item.id === mode)?.label}</span>
            <ChevronDown size={14} className="sort-trigger-chevron" />
          </>
        }
      >
        {close => (
          <>
            {modes.map(({id, label, Icon}) => (
              <button
                type="button"
                key={id}
                role="menuitemradio"
                aria-checked={id === mode}
                disabled={busy}
                onClick={() => {
                  close()
                  void change(id)
                }}
              >
                <Icon size={17} />
                <span>{label}</span>
                {mode === id && (
                  <>
                    <small>{orderLabel}</small>
                    <Check size={16} />
                  </>
                )}
              </button>
            ))}
            <small className="sort-menu-note">再次选择当前规则可切换正反序</small>
          </>
        )}
      </ActionMenu>
      {error && (
        <span className="inline-error" role="alert">
          {error}
        </span>
      )}
    </span>
  )
}

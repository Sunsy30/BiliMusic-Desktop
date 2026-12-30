import {syncErrorMessage} from '../../services/userErrors'
import {useEffect, useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {Check} from '../../shared/icons'
import type {SyncConflict} from '../../services/sync'
import {conflictEntityLabel, conflictFieldLabel, conflictManualHint, conflictObjectTitle, conflictText, type CandidateOption, type Cell} from './syncConflictLabels'

type Menu = {token: string; options: Record<string, CandidateOption[]>}

export {conflictText}

export function SyncConflicts({conflicts, busy, onMerge}: {readonly conflicts: SyncConflict[]; readonly busy: boolean; readonly onMerge: (resolution: string) => void}) {
  const [menu, setMenu] = useState<Menu | null>(null)
  const [choices, setChoices] = useState<Record<string, Cell>>({})
  const [bulkSide, setBulkSide] = useState<'' | '本机' | '云端'>('')
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setMenu(null)
    setChoices({})
    setBulkSide('')
    setError('')
    void invoke<Menu>('sync_conflict_options')
      .then(value => {
        if (!alive) return
        if (conflicts.every(c => value.options[JSON.stringify([c.key, c.field])]?.length)) setMenu(value)
        else setError('冲突内容已有变化，请刷新后重新选择。')
      })
      .catch(e => {
        if (alive) setError(syncErrorMessage(e))
      })
    return () => {
      alive = false
    }
  }, [conflicts])
  const chooseAll = (side: '本机' | '云端') => {
    if (!menu) return
    const selected: Record<string, Cell> = {}
    for (const [key, values] of Object.entries(menu.options)) {
      const candidates = values.filter(option => option.label.startsWith(side))
      if (candidates.length === 1) selected[key] = candidates[0].cell
    }
    setBulkSide(side)
    setChoices(previous => ({...previous, ...selected}))
  }
  const remainingCount = conflicts.filter(c => !(JSON.stringify([c.key, c.field]) in choices)).length
  const ready = Boolean(menu) && remainingCount === 0
  const hasMultipleCloudVersions = Boolean(menu && Object.values(menu.options).some(values => values.filter(option => option.label.startsWith('云端')).length > 1))
  const hasLocalUnavailable = Boolean(menu && Object.values(menu.options).some(values => !values.some(option => option.label.startsWith('本机'))))
  return (
    <div className="sync-conflicts">
      <p className="sync-note">
        逐项选择要保留的内容。
        {hasMultipleCloudVersions && '存在多个云端版本的条目需单独选择。'}
        {hasLocalUnavailable && '部分条目没有可保留的本机版本，需单独确认。'}
      </p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !menu ? (
        <p role="status">正在读取修改…</p>
      ) : (
        <>
          <div className="sync-actions">
            <button disabled={busy} onClick={() => chooseAll('本机')}>
              全部保留本机
            </button>
            <button disabled={busy} onClick={() => chooseAll('云端')}>
              全部保留云端
            </button>
          </div>
          {bulkSide && remainingCount > 0 && (
            <p className="sync-note" role="status">
              仍有 {remainingCount} 项无法通过“全部保留{bulkSide}”自动选中，请在下方手动选择后再合并。
            </p>
          )}
          {conflicts.map(c => {
            const key = JSON.stringify([c.key, c.field])
            const rowOptions = menu.options[key]
            const subtitle = conflictObjectTitle(c, rowOptions)
            const isChosen = key in choices
            const hint = isChosen ? '' : conflictManualHint(c.field, rowOptions, bulkSide)
            return (
              <fieldset className="sync-conflict" key={key} disabled={busy}>
                <legend>
                  {conflictEntityLabel(c.key)} · {conflictFieldLabel(c.field)}
                  {subtitle && <small>{subtitle}</small>}
                </legend>
                {hint && <p className="sync-note">{hint}</p>}
                <div className="sync-conflict-options">
                  {rowOptions?.map((option, i) => {
                    const selected = JSON.stringify(choices[key]) === JSON.stringify(option.cell)
                    return (
                      <button key={i} type="button" aria-pressed={selected} onClick={() => setChoices(previous => ({...previous, [key]: option.cell}))}>
                        <span className="sync-conflict-label">
                          {option.label}
                          {selected && <Check size={15} />}
                        </span>
                        <span>{conflictText(option.cell, c.field)}</span>
                      </button>
                    )
                  })}
                </div>
              </fieldset>
            )
          })}
          {!ready && (
            <p className="sync-note" role="status">
              还有 {remainingCount} 项冲突未选择，完成全部选择后即可合并并同步。
            </p>
          )}
          <button
            className="sync-primary"
            disabled={busy || !ready}
            onClick={() => {
              if (menu && ready) onMerge(JSON.stringify({token: menu.token, choices}))
            }}
          >
            按选择合并并同步
          </button>
        </>
      )}
    </div>
  )
}

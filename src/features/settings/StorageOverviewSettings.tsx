import {useQuery, useQueryClient} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import {useEffect, useRef, useState} from 'react'
import {HardDrive} from '../../shared/icons'
import {SharedDialog} from '../../shared/SharedDialog'
import type {StorageOverview_Serialize as StorageOverview} from '../../services/bindings.gen'
import {accountEpoch} from '../../services/accountScope'
import {accountQueryKey} from '../../services/queryKeys'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {DiagnosticsViewer} from './DiagnosticsSettings'
import {clearPlaybackCache} from './playbackCache'
import {cacheOptions, canClear, cleanupResult, storageSize, type CacheItem} from './storageCleanup'
import {SettingsDisclosure} from './SettingsDisclosure'
import {StorageOverviewContent} from './StorageOverviewContent'

function CacheCleanupDialog({items, onClose, onClean}: {readonly items: CacheItem[]; readonly onClose: () => void; readonly onClean: (items: CacheItem[], current: () => boolean) => Promise<void>}) {
  const [selected, setSelected] = useState(() => items.filter(item => item.id !== 'playback_cache'))
  const [busy, setBusy] = useState(false)
  const session = useRef(accountEpoch())
  const mounted = useRef(true)
  const pending = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const current = () => mounted.current && session.current === accountEpoch()
  const clean = async () => {
    if (pending.current || !selected.length || !current()) return
    pending.current = true
    setBusy(true)
    await onClean(selected, current)
    if (current()) onClose()
  }
  return (
    <SharedDialog
      title="清理缓存"
      className="storage-cleanup-dialog"
      presentation="auto"
      trusted
      scroll="body"
      canClose={() => !pending.current}
      initialFocus={panel => panel.querySelector('[data-focus="storage-cancel"]')}
      fallbackFocus={() => document.querySelector('[data-focus="storage-refresh"]')}
      onClose={onClose}
      footer={
        <>
          <span className="storage-selected" role="status">
            已选 {selected.length} 项 · 约 {storageSize(selected.reduce((sum, item) => sum + item.bytes, 0))}
          </span>
          <button type="button" className="ui-btn ui-btn-secondary" data-focus="storage-cancel" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="ui-btn ui-btn-primary" data-focus="storage-confirm" disabled={busy || !selected.length} onClick={() => void clean()}>
            {busy ? '清理中…' : '清理所选'}
          </button>
        </>
      }
    >
      <p className="storage-cleanup-note">所选缓存会从本机所有账号中清理，联网后按需重新获取。下载文件、歌单、插件数据和云端内容都会保留。</p>
      {items.map(item => (
        <label key={item.id} className="storage-cleanup-item">
          <input type="checkbox" data-focus={`storage-${item.id}`} aria-label={cacheOptions[item.id].title} aria-describedby={`hint-${item.id}`} disabled={busy} checked={selected.includes(item)} onChange={event => setSelected(event.target.checked ? [...selected, item] : selected.filter(other => other !== item))} />
          <strong>{cacheOptions[item.id].title}</strong>
          <span>{storageSize(item.bytes)}</span>
          <small id={`hint-${item.id}`}>{cacheOptions[item.id].hint}</small>
        </label>
      ))}
    </SharedDialog>
  )
}

export function StorageOverviewSettings() {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<CacheItem[] | 'diagnostics'>()
  const [notice, setNotice] = useState<ReturnType<typeof cleanupResult>>()
  const query = useQuery({
    queryKey: accountQueryKey('storage-overview'),
    queryFn: () => invoke<StorageOverview>('storage_overview'),
    enabled: open && inDesktopShell,
    networkMode: 'always',
    staleTime: 0,
    retry: false
  })
  useEffect(() => {
    const reset = () => {
      setDialog(undefined)
      setNotice(undefined)
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => window.removeEventListener('bilimusic-account-changing', reset)
  }, [])
  async function clean(items: CacheItem[], current: () => boolean) {
    const failures: string[] = []
    let retained = false
    for (const item of items) {
      if (!current()) break
      try {
        if (item.id === 'playback_cache') retained = (await clearPlaybackCache(client)).usedBytes > 0
        else await invoke('storage_clear_cache', {cache: item.id})
      } catch (error) {
        failures.push(`${cacheOptions[item.id].title}未完成。${commandErrorMessage(error)}`)
      }
    }
    if (!current()) {
      void client.invalidateQueries({queryKey: ['storage-overview']})
      return
    }
    const updated = await query.refetch()
    if (current()) setNotice(cleanupResult(items, updated.isError ? undefined : updated.data, failures, retained))
  }
  return (
    <SettingsDisclosure icon={<HardDrive />} title="存储空间" description="查看占用，清理缓存和诊断记录" summaryFocus="storage-overview" onToggle={setOpen}>
      <StorageOverviewContent
        data={query.data}
        loading={query.isPending}
        error={query.error ? commandErrorMessage(query.error) : undefined}
        refreshing={query.isFetching}
        notice={notice}
        onRefresh={() => {
          setNotice(undefined)
          void query.refetch()
        }}
        onClean={() => setDialog(query.data?.consumers.filter(canClear))}
        onDiagnostics={() => setDialog('diagnostics')}
      />
      {dialog === 'diagnostics' ? <DiagnosticsViewer onClose={() => setDialog(undefined)} /> : dialog && <CacheCleanupDialog items={dialog} onClose={() => setDialog(undefined)} onClean={clean} />}
    </SettingsDisclosure>
  )
}

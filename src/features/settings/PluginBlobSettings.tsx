import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import {useState} from 'react'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {HardDrive, LoaderCircle, Trash2} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {notifyPluginBlobChanged} from '../plugins/host'
import {usePluginStore} from '../../services/pluginRegistry'
import {SettingsDisclosure} from './SettingsDisclosure'
import './plugin-blob-settings.css'

type BlobUsage = {limitBytes: number; usedBytes: number; objectCount: number; physicalBytes: number}
type PluginBlobUsage = BlobUsage & {pluginId: string}

const MIB = 1024 * 1024
const tiers = [50 * MIB, 100 * MIB, 200 * MIB, 512 * MIB]

function size(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(bytes % MIB ? 1 : 0)} MB`
  return `${Math.ceil(Math.max(0, bytes) / 1024)} KB`
}

// A grant can only come from this entry today, but keep the stored value
// selectable in case a future host or build wrote another byte count.
function tierOptions(limitBytes: number) {
  const options = tiers.map(bytes => ({value: String(bytes), label: size(bytes)}))
  return tiers.includes(limitBytes) ? options : [{value: String(limitBytes), label: `${size(limitBytes)}（当前）`}, ...options]
}

export function PluginBlobSettings() {
  const client = useQueryClient()
  const snapshot = usePluginStore(state => state.snapshot)
  const [selected, setSelected] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState('')
  const overview = useQuery({
    queryKey: ['plugin-blob-overview'],
    queryFn: () => invoke<PluginBlobUsage[]>('plugin_blob_overview'),
    enabled: inDesktopShell,
    networkMode: 'always',
    refetchInterval: 15000,
    staleTime: 0
  })
  const grant = useMutation({
    networkMode: 'always',
    mutationFn: (input: {id: string; limitBytes: number}) => invoke<BlobUsage>('plugin_blob_grant', input),
    onSuccess: (_, input) => {
      void notifyPluginBlobChanged(input.id, 'quota')
      return client.invalidateQueries({queryKey: ['plugin-blob-overview']})
    }
  })
  const clear = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) => invoke<BlobUsage>('plugin_blob_clear', {id}),
    onSuccess: (_, id) => {
      void notifyPluginBlobChanged(id, 'cleanup')
      return client.invalidateQueries({queryKey: ['plugin-blob-overview']})
    }
  })
  const rows = overview.data
  // No plugin stores Blob objects: show neither the entry nor an empty state.
  if (!rows?.length) return null
  const total = rows.reduce((sum, row) => sum + row.usedBytes, 0)
  const name = (id: string) => snapshot?.installed.find(item => item.package.id === id)?.entry.name ?? id
  // A cleared plugin leaves the overview; show the placeholder again instead
  // of keeping a selection that no longer has a row.
  const current = rows.find(row => row.pluginId === selected)
  const busy = grant.isPending || clear.isPending
  const error = overview.error || grant.error
  return (
    <>
      <SettingsDisclosure icon={<HardDrive />} summaryFocus="plugin-blob-storage" title="插件存储" description={`${rows.length} 个插件 · 已用 ${size(total)}`}>
        <ul className="plugin-blob-rows">
          {rows.map(row => (
            <li key={row.pluginId}>
              <div className="plugin-blob-copy">
                <strong>{name(row.pluginId)}</strong>
                <small>
                  {row.objectCount} 个对象 · {size(row.usedBytes)} / {size(row.limitBytes)}
                </small>
                <progress aria-label={`${name(row.pluginId)} 插件存储使用量`} max={Math.max(1, row.limitBytes)} value={Math.min(row.usedBytes, row.limitBytes)} />
              </div>
              <Select
                data-focus={`plugin-blob-grant-${row.pluginId}`}
                label={`${name(row.pluginId)} 的存储额度`}
                value={String(row.limitBytes)}
                options={tierOptions(row.limitBytes)}
                disabled={busy}
                onChange={value => {
                  setMessage('')
                  grant.mutate({id: row.pluginId, limitBytes: Number(value)})
                }}
              />
            </li>
          ))}
        </ul>
        <div className="plugin-blob-clear">
          <Select
            data-focus="plugin-blob-select"
            label="选择要清理的插件"
            placeholder="选择插件"
            value={current ? selected : ''}
            options={rows.map(row => ({value: row.pluginId, label: `${name(row.pluginId)} · ${size(row.usedBytes)}`}))}
            disabled={busy}
            onChange={value => {
              setMessage('')
              setSelected(value)
            }}
          />
          <button type="button" data-focus="plugin-blob-clear" className="ui-btn ui-btn-danger" disabled={!current || busy} onClick={() => setConfirm(true)}>
            {clear.isPending ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <Trash2 size={16} aria-hidden="true" />}
            清理插件数据
          </button>
        </div>
        {message && (
          <p className="plugin-blob-message" role="status">
            {message}
          </p>
        )}
        {error && (
          <p className="inline-error" role="alert">
            {commandErrorMessage(error)}
          </p>
        )}
      </SettingsDisclosure>
      {confirm && current && (
        <ConfirmRemovalDialog
          title="清理插件数据"
          confirmLabel="清理数据"
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            await clear.mutateAsync(current.pluginId)
            setMessage(`已清理「${name(current.pluginId)}」的插件数据。`)
            setSelected('')
          }}
        >
          <>
            将删除「{name(current.pluginId)}」保存的全部插件数据（{size(current.usedBytes)}，{current.objectCount} 个对象），包括缓存对象、未完成的上传和等待回收的数据块。
            <br />
            清理后该插件需要重新生成这些数据，正在进行的读取会中断；已授予的存储额度（{size(current.limitBytes)}）会保留。此操作不可撤销。
          </>
        </ConfirmRemovalDialog>
      )}
    </>
  )
}

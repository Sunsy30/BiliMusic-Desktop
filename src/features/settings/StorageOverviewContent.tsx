import {LoaderCircle, RefreshCw} from '../../shared/icons'
import {CompactRow, RowGroup} from '../../shared/Rows'
import type {StorageErrorKind, StorageOverview_Serialize as StorageOverview} from '../../services/bindings.gen'
import './storage-overview-settings.css'

const MIB = 1024 * 1024

const labels: Record<string, string> = {
  playback_cache: '播放缓存',
  plugin_artwork: '插件封面缓存',
  hot_search: '热搜缓存',
  sync_cache: '同步缓存',
  updates: '安装包缓存',
  music_lexicon: '音乐词库',
  diagnostics: '诊断记录',
  plugin_data: '插件数据',
  plugin_blobs: '插件 Blob',
  main_database: '主数据库',
  recommendations: '推荐数据库',
  downloads: '下载文件'
}

function size(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(bytes % MIB ? 1 : 0)} MB`
  return `${Math.ceil(Math.max(0, bytes) / 1024)} KB`
}

function errorLabel(kind: StorageErrorKind) {
  switch (kind) {
    case 'disk_full':
      return '磁盘空间不足'
    case 'quota_exceeded':
      return '超出存储配额'
    case 'permission_denied':
      return '没有访问权限'
    case 'path_unavailable':
      return '路径不可用'
    default:
      return '读取失败'
  }
}

function volumeLabel(id: string, index: number, count: number) {
  const drive = /^([A-Z]):$/.exec(id)
  if (drive) return `${drive[1]} 盘`
  if (id.startsWith('\\\\')) return '网络位置'
  return count > 1 ? `存储卷 ${index + 1}` : '应用存储卷'
}

function levelLabel(volume: StorageOverview['volumes'][number]) {
  if (volume.errorKind) return errorLabel(volume.errorKind)
  if (volume.state === 'danger') return '空间严重不足'
  if (volume.state === 'warning') return '空间偏低'
  return '空间充足'
}

function consumerDetail(consumer: StorageOverview['consumers'][number]) {
  if (consumer.errorKind) return `无法读取占用（${errorLabel(consumer.errorKind)}）`
  let limit: string
  if (consumer.limitBytes == null) limit = '无固定上限'
  else if (consumer.limitBytes > 0) limit = `上限 ${size(consumer.limitBytes)}`
  else limit = '未启用'
  return consumer.reclaimable ? `${limit} · 可回收` : limit
}

export function StorageOverviewContent({data, loading = false, error, refreshing = false, onRefresh}: {readonly data?: StorageOverview; readonly loading?: boolean; readonly error?: string; readonly refreshing?: boolean; readonly onRefresh?: () => void}) {
  const volumes = data?.volumes ?? []
  const consumers = data?.consumers.filter(consumer => consumer.bytes > 0 || consumer.errorKind) ?? []
  return (
    <div className="storage-overview">
      {loading && (
        <p className="storage-overview-state" role="status">
          <LoaderCircle size={16} className="spin" />
          正在读取存储信息…
        </p>
      )}
      {error && (
        <p className="inline-error storage-overview-error" role="alert">
          {error}
        </p>
      )}
      {data && (
        <>
          {volumes.length > 0 ? (
            <RowGroup as="ul" divided={false} className="storage-volumes" aria-label="存储卷摘要">
              {volumes.map((volume, index) => {
                const total = volume.totalBytes ?? 0
                const available = volume.availableBytes ?? 0
                const label = volumeLabel(volume.id, index, volumes.length)
                return (
                  <li key={volume.id} className="storage-volume" data-state={volume.state} data-error={volume.errorKind || undefined}>
                    <div className="storage-volume-head">
                      <strong>{label}</strong>
                      <span className="storage-volume-state">{levelLabel(volume)}</span>
                    </div>
                    {total > 0 ? (
                      <>
                        <progress aria-label={`${label} 使用量`} max={total} value={Math.max(0, total - available)} />
                        <small>
                          可用 {size(available)} / 共 {size(total)}
                        </small>
                      </>
                    ) : (
                      <small className="storage-volume-note">{volume.errorKind ? '无法读取容量信息' : '容量未知'}</small>
                    )}
                  </li>
                )
              })}
            </RowGroup>
          ) : (
            <p className="storage-overview-state">无法读取磁盘剩余空间。</p>
          )}
          <CompactRow className="storage-total" title="应用占用合计" tail={<strong>{size(data.totalBytes)}</strong>} />
          {consumers.length > 0 ? (
            <RowGroup as="ul" className="storage-consumers" aria-label="应用占用明细">
              {consumers.map(consumer => (
                <CompactRow
                  as="li"
                  key={consumer.id}
                  title={labels[consumer.id] ?? consumer.id}
                  description={consumerDetail(consumer)}
                  tail={
                    <span className="storage-consumer-size" data-error={consumer.errorKind || undefined}>
                      {consumer.errorKind ? '—' : size(consumer.bytes)}
                    </span>
                  }
                />
              ))}
            </RowGroup>
          ) : (
            <p className="storage-overview-state">暂未发现应用占用的存储空间。</p>
          )}
          <div className="storage-overview-actions">
            <button type="button" className="ui-btn ui-btn-secondary" disabled={refreshing} onClick={() => onRefresh?.()}>
              {refreshing ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
              刷新
            </button>
            <small>仅统计，不会修改或删除任何文件。</small>
          </div>
        </>
      )}
    </div>
  )
}

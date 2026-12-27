import {LoaderCircle, RefreshCw} from '../../shared/icons'
import {CompactRow, RowGroup} from '../../shared/Rows'
import type {StorageErrorKind, StorageOverview_Serialize as StorageOverview} from '../../services/bindings.gen'
import {cacheOptions, canClear, isCache, storageSize as size, type Consumer} from './storageCleanup'
import './storage-overview-settings.css'

const otherData: Record<string, [string, string]> = {
  music_lexicon: ['音乐词库', '用于识别歌曲'],
  plugin_data: ['插件数据', '已安装的插件与配置'],
  plugin_blobs: ['插件文件', '可在「插件存储」中单独管理'],
  main_database: ['主数据库', '歌单、收藏与本机设置'],
  recommendations: ['推荐数据库', '推荐来源与偏好'],
  local_music: ['本地音乐', '导入的音频副本，请在本地音乐中管理'],
  downloads: ['下载文件', '请在下载列表中逐首管理']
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

function consumerDetail(item: Consumer) {
  if (item.errorKind) return `无法读取占用（${errorLabel(item.errorKind)}）`
  if (item.id === 'diagnostics') return '占用包含所有账号，清空仅影响当前账号和设备公共记录'
  if (!isCache(item) && Object.hasOwn(otherData, item.id)) return otherData[item.id][1]
  if (isCache(item) && !item.reclaimable) return '暂无可清理内容'
  if (item.id === 'playback_cache') return item.limitBytes ? `上限 ${size(item.limitBytes)} · 清理影响离线播放` : '清理影响离线播放'
  if (item.limitBytes == null) return isCache(item) ? null : '无固定上限'
  return item.limitBytes > 0 ? `上限 ${size(item.limitBytes)}` : '未启用'
}

function consumerTitle(item: Consumer) {
  if (isCache(item)) return cacheOptions[item.id].title
  if (item.id === 'diagnostics') return '诊断记录'
  return Object.hasOwn(otherData, item.id) ? otherData[item.id][0] : item.id
}

function ConsumerRows({items, label}: {readonly items: Consumer[]; readonly label: string}) {
  return (
    <RowGroup as="ul" className="storage-consumers" aria-label={label}>
      {items.map(item => (
        <CompactRow
          as="li"
          key={item.id}
          title={consumerTitle(item)}
          description={consumerDetail(item)}
          tail={
            <span className="storage-consumer-size" data-error={item.errorKind || undefined}>
              {item.errorKind ? '—' : size(item.bytes)}
            </span>
          }
        />
      ))}
    </RowGroup>
  )
}

type OverviewProps = {
  readonly data?: StorageOverview
  readonly loading?: boolean
  readonly error?: string
  readonly refreshing?: boolean
  readonly notice?: {text: string; error: boolean}
  readonly onRefresh?: () => void
  readonly onClean?: () => void
  readonly onDiagnostics?: () => void
}

export function StorageOverviewContent({data, loading = false, error, refreshing = false, onRefresh, onClean, onDiagnostics, notice}: OverviewProps) {
  const volumes = data?.volumes ?? []
  const consumers = data?.consumers.filter(consumer => consumer.bytes > 0 || consumer.errorKind) ?? []
  const caches = consumers.filter(isCache)
  const records = consumers.filter(item => item.id === 'diagnostics')
  const other = consumers.filter(item => !isCache(item) && item.id !== 'diagnostics')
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
          <div className="storage-overview-actions">
            <CompactRow className="storage-total" title="应用占用合计" tail={<strong>{size(data.totalBytes)}</strong>} />
            <button type="button" className="ui-btn ui-btn-ghost" aria-label="刷新" title="刷新" data-focus="storage-refresh" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
            </button>
          </div>
          {(caches.length > 0 || notice) && (
            <div className="storage-section">
              <div className="storage-section-head">
                <strong>本机缓存</strong>
                <button type="button" className="ui-btn ui-btn-primary" disabled={!caches.some(canClear) || refreshing || !!error} data-focus="storage-clean" onClick={onClean}>
                  清理缓存
                </button>
              </div>
              {notice && (
                <p className="storage-overview-state" role={notice.error ? 'alert' : 'status'}>
                  {notice.text}
                </p>
              )}
              {caches.length > 0 && <ConsumerRows label="缓存占用" items={caches} />}
            </div>
          )}
          {records.length > 0 && (
            <div className="storage-section">
              <div className="storage-section-head">
                <strong>不可恢复</strong>
                <button type="button" className="ui-btn ui-btn-secondary" data-focus="storage-diagnostics" aria-label="查看与清空诊断记录" disabled={refreshing || !!error || !!records[0].errorKind} onClick={onDiagnostics}>
                  查看与清空
                </button>
              </div>
              <ConsumerRows label="本机记录" items={records} />
            </div>
          )}
          {other.length > 0 && (
            <div className="storage-section">
              <strong>清理时保留</strong>
              <ConsumerRows label="其他应用占用" items={other} />
            </div>
          )}
          {consumers.length === 0 && <p className="storage-overview-state">暂未发现应用占用的存储空间。</p>}
        </>
      )}
    </div>
  )
}

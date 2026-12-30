import {applicationRoutes} from './serviceRoutes'

export type ScopeLine = {label: string; value: string; unrestricted?: boolean}

const scopeLabels = new Map(
  Object.entries({
    actions: '操作',
    providers: '服务',
    kinds: '内容',
    routes: '服务功能',
    targets: '目标',
    fields: '字段',
    types: '类型',
    origins: '网站',
    commands: '命令',
    contracts: '接口',
    renderers: '页面渲染方式'
  })
)

const scopeValues = new Map<string, Map<string, string>>(
  Object.entries({
    providers: {bilibili: 'B 站', netease: '网易云音乐', qq: 'QQ 音乐', kugou: '酷狗音乐', kuwo: '酷我音乐', migu: '咪咕音乐'},
    routes: Object.fromEntries([...applicationRoutes].map(([id, route]) => [id, route.label])),
    kinds: {video: '视频', recording: '歌曲', lyrics: '歌词', saved: '已保存的歌曲', favorites: '我喜欢', recent: '最近播放', playlist: '歌单'},
    targets: {local: '本地歌单', linked: '关联收藏夹', collection: '收藏', favorite: '我喜欢', recent: '最近播放'},
    fields: {title: '歌名', artist: '歌手', album: '专辑', artwork: '封面', lines: '歌词正文', offsetMs: '歌词偏移'},
    renderers: {standard: '标准页面', webview: 'WebView 页面'},
    actions: {
      play: '播放指定歌曲',
      resume: '继续播放',
      pause: '暂停播放',
      seek: '调整播放进度',
      skip: '切歌',
      setVolume: '调整音量',
      setSpeed: '调整倍速',
      setMode: '切换播放模式',
      add: '添加到队列',
      reorder: '调整顺序',
      clear: '清空',
      remove: '移除',
      retry: '重试',
      select: '选择歌词',
      replace: '替换歌词',
      offset: '调整歌词偏移',
      'playlist.create': '创建歌单',
      'playlist.rename': '重命名歌单',
      'playlist.delete': '删除歌单',
      'playlist.add': '添加歌曲到歌单',
      'playlist.remove': '从歌单移除歌曲',
      'playlist.reorder': '调整歌单顺序',
      'collection.bookmark': '更改收藏',
      'track.favorite': '更改「我喜欢」',
      'history.remove': '删除播放记录',
      'track.metadata': '修改歌曲信息',
      'track.lyrics': '修改歌词',
      'track.enrich': '补全歌曲信息或歌词'
    }
  }).map(([key, values]) => [key, new Map(Object.entries(values))])
)

// Permissions that accept optional scope restrictions in packages/plugin-sdk/contract.mjs.
// Omitting scope grants unrestricted access across all actions/fields/types/targets/durations.
const SCOPABLE_PERMISSIONS = new Set([
  'player.control',
  'player.queue.write',
  'catalog.search',
  'library.read',
  'library.write',
  'metadata.read',
  'metadata.write',
  'lyrics.read',
  'lyrics.write',
  'downloads.manage',
  'files.read',
  'files.write',
  'clipboard.read',
  'clipboard.write',
  'audio.capture',
  'audio.current',
  'audio.decode'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function resolveRouteLabel(routeId: string, pluginId?: string): string | undefined {
  if (typeof applicationRoutes.resolve === 'function') {
    return applicationRoutes.resolve(routeId, pluginId)?.label
  }
  return applicationRoutes.get(routeId)?.label
}

export function describePluginPermissionScope(scope: unknown, permissionName?: string, pluginId?: string): ScopeLine[] {
  const lines = isRecord(scope)
    ? Object.entries(scope).flatMap(([key, value]): ScopeLine[] => {
        if (key === 'allow' && Array.isArray(value)) {
          return value.flatMap(rule => {
            if (!isRecord(rule) || typeof rule.origin !== 'string' || typeof rule.pathPrefix !== 'string' || !Array.isArray(rule.methods)) return []
            return [{label: rule.methods.join(' / '), value: rule.origin + rule.pathPrefix}]
          })
        }
        if (key === 'maxDurationMs' && typeof value === 'number') {
          return [{label: '最长时长', value: `${value / 1000} 秒`}]
        }
        if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
          const labels = scopeValues.get(key)
          return [
            {
              label: scopeLabels.get(key) ?? key,
              value: value
                .map(item => {
                  const routeLabel = key === 'routes' ? resolveRouteLabel(item, pluginId) : undefined
                  return routeLabel ?? labels?.get(item) ?? item
                })
                .join('、')
            }
          ]
        }
        return []
      })
    : []
  if (!lines.length && permissionName && SCOPABLE_PERMISSIONS.has(permissionName)) {
    return [{label: '作用范围', value: '无范围限制', unrestricted: true}]
  }
  return lines
}

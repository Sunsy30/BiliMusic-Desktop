import {collectLayoutRegions, type VisualLayoutRegionTemplate} from '../visual/index'

type LayoutRegion = ReturnType<typeof collectLayoutRegions>[number]

const REGION_LABELS: Readonly<Record<string, string>> = {
  'player.back': '返回',
  'player.actions': '顶部操作',
  'player.cover': '封面',
  'player.title': '歌曲信息',
  'player.lyrics': '歌词',
  'player.overlay': '浮层',
  'player.collapse': '收起',
  'player.favorite': '喜欢',
  'player.mode': '播放模式',
  'player.transport': '播放控制',
  'player.lyrics_toggle': '歌词切换',
  'player.queue': '播放队列',
  'player.progress': '播放进度',
  'player.accessory': '小组件区域',
  'player.toolbar': '工具栏',
  'player.volume': '音量',
  'player.commands': '扩展命令',
  'player.meta_actions': '信息区操作',
  'player.previous': '上一首',
  'player.primary': '播放',
  'player.next': '下一首',
  'lyrics.title': '歌词标题',
  'lyrics.content': '歌词内容',
  'lyrics.translation': '翻译歌词',
  'lyrics.background': '装饰区域',
  'lyrics.accessory': '只读小组件'
}

export function compositionRegionLabel(id: string) {
  const direct = REGION_LABELS[id]
  if (direct) return direct
  const tail = id.includes('.') ? id.slice(id.lastIndexOf('.') + 1) : id
  return tail || id
}

/** Public-facing region name for import confirmation copy. Unknown ids stay
 * hidden instead of leaking internal region identifiers into the dialog. */
export function compositionRegionPublicLabel(id: string) {
  return REGION_LABELS[id] ?? '布局区域'
}

function acceptsWidget(accept: string | readonly string[]) {
  return typeof accept === 'string' ? accept === 'widget' : accept.includes('widget')
}

export function isWidgetRegion(region: Pick<LayoutRegion, 'id' | 'accept'>) {
  return acceptsWidget(region.accept) || region.id.includes('accessory') || region.id.includes('widget')
}

export function isWidgetTemplate(template: VisualLayoutRegionTemplate) {
  return isWidgetRegion({id: template.id, accept: template.node.accept ?? ''})
}

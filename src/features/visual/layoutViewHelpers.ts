import type {CSSProperties} from 'react'
import {layoutHostCapabilities, type LayoutHostCapability, type VisualLayoutNode} from './layout'
import type {VisualEffectiveEntry} from './rules'

export const SAFETY_ORDER: readonly {readonly capability: LayoutHostCapability; readonly control: string; readonly label: string}[] = [
  {capability: 'back', control: 'back', label: '返回完整播放页'},
  {capability: 'previous', control: 'previous', label: '上一首'},
  {capability: 'play', control: 'playPause', label: '播放或暂停'},
  {capability: 'next', control: 'next', label: '下一首'},
  {capability: 'favorite', control: 'favorite', label: '喜欢当前歌曲'},
  {capability: 'lyrics', control: 'lyrics', label: '切换歌词与封面'},
  {capability: 'queue', control: 'queue', label: '播放队列'}
]

const CONTAINER_TYPES = new Set(['row', 'column', 'stack', 'grid', 'absolute', 'canvas'])
const REGION_CONTROL: Readonly<Record<string, string>> = {
  'player.favorite': 'favorite',
  'player.lyrics_toggle': 'lyrics',
  'player.display_toggle': 'lyrics',
  'player.queue': 'queue',
  'player.back': 'back',
  'player.cover': 'cover',
  'player.title': 'title'
}

export function isContainerType(type: VisualLayoutNode['type']): boolean {
  return CONTAINER_TYPES.has(type)
}

export function regionControlFor(id: string): string | undefined {
  return REGION_CONTROL[id]
}

function spacingValue(value: VisualLayoutNode['gap']): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number') return `${value}px`
  if (value === 'small') return '8px'
  if (value === 'medium') return '14px'
  if (value === 'large') return '22px'
  return '0px'
}

function alignment(value: VisualLayoutNode['align']): string | undefined {
  if (!value) return undefined
  if (value === 'start') return 'flex-start'
  if (value === 'end') return 'flex-end'
  return value
}

function justification(value: VisualLayoutNode['justify']): string | undefined {
  if (!value) return undefined
  if (value === 'start') return 'flex-start'
  if (value === 'end') return 'flex-end'
  if (value === 'between') return 'space-between'
  return value
}

export function nodeStyle(node: VisualLayoutNode): CSSProperties {
  const style: Record<string, string | number> = {}
  if (node.grow !== undefined) {
    style.flexGrow = node.grow
    style.flexShrink = 1
    style.flexBasis = 0
    style.minWidth = 0
    style.minHeight = 0
  }
  for (const key of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const) {
    const value = node[key]
    if (value !== undefined) style[key] = `${value}px`
  }
  const gap = spacingValue(node.gap)
  if (gap !== undefined) style.gap = gap
  const padding = spacingValue(node.padding)
  if (padding !== undefined) style.padding = padding
  const align = alignment(node.align)
  if (align !== undefined) style.alignItems = align
  const justify = justification(node.justify)
  if (justify !== undefined) style.justifyContent = justify
  if (node.wrap) style.flexWrap = 'wrap'
  if (node.type === 'grid') {
    if (node.columns) style.gridTemplateColumns = `repeat(${node.columns},minmax(0,1fr))`
    else if (node.minColumnWidth) style.gridTemplateColumns = `repeat(auto-fit,minmax(${node.minColumnWidth}px,1fr))`
  }
  return style
}

export function acceptRoles(accept: VisualLayoutNode['accept']): readonly string[] {
  if (!accept) return []
  return typeof accept === 'string' ? [accept] : accept
}

export function hasRegionRole(root: VisualLayoutNode, id: string, role: string): boolean {
  const visit = (node: VisualLayoutNode): boolean => {
    if (node.type === 'region' && node.id && (node.id === id || acceptRoles(node.accept).includes(role))) return true
    return (node.children ?? []).some(visit)
  }
  return visit(root)
}

export function safetyStatus(root: VisualLayoutNode, entries: Readonly<Record<string, VisualEffectiveEntry>>) {
  const capabilities = layoutHostCapabilities(root, entries)
  const missingControls = SAFETY_ORDER.filter(item => !capabilities.has(item.capability))
  const missingSeek = !capabilities.has('seek')
  const missingVolume = !capabilities.has('volume')
  return {missingControls, missingSeek, missingVolume, hasSafetyControls: missingControls.length > 0 || missingSeek || missingVolume}
}

export function isWidgetEntry(entry: VisualEffectiveEntry | undefined): entry is VisualEffectiveEntry {
  return Boolean(entry && entry.kind === 'plugin' && entry.category === 'widgets' && entry.document)
}

export function hostControlOf(entry: VisualEffectiveEntry | undefined): string | undefined {
  if (!entry || entry.kind !== 'host') return undefined
  return typeof entry.hostControl === 'string' && entry.hostControl ? entry.hostControl : undefined
}

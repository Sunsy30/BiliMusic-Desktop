import type {Platform, PluginManifest} from '@bilimusic/plugin-sdk'
import {contract} from '../dist/sdk-source.js'
import {COMPONENT_CATALOG, queryComponentCatalog} from './component-catalog.mjs'
import type {ComponentCatalogEntry, ComponentCatalogQuery} from './component-catalog.mjs'

const {HOST_API_VERSION, VISUAL_OPTIONS_MIN_APP, getVisualBuiltinLayout, validateManifest, visualVersionAtLeast} = contract

const joinOrNone = (items: readonly string[]): string => (items.length ? items.join(', ') : '无')

export function formatComponentEntry(entry: ComponentCatalogEntry): string {
  const kindLabel = entry.selectable ? '控件 / 可引用' : '仅区域 / 宿主受控'
  const reference = entry.reference ?? '无（仅区域，不可作为 host/controls 引用）'
  const surfaces = entry.surfaces.length ? entry.surfaces.join(', ') : '无（未出现在内置 layout 固定槽位）'
  return [
    `[${kindLabel}] ${entry.id}`,
    `  引用: ${reference}`,
    `  用途: ${entry.purpose}`,
    `  surface: ${surfaces}`,
    `  状态: 输入=${joinOrNone(entry.inputStates)}；主题=${joinOrNone(entry.themeStates)}`,
    `  主题部件: ${joinOrNone(entry.themeParts)}`,
    `  布局部件: ${joinOrNone(entry.layoutParts)}`,
    `  降级: ${entry.fallback}`
  ].join('\n')
}

export function formatComponentCatalog(entries: readonly ComponentCatalogEntry[]): string {
  return entries.map(formatComponentEntry).join('\n\n')
}

function allSurfaces(): string[] {
  const seen = new Set<string>()
  for (const entry of COMPONENT_CATALOG) {
    for (const surface of entry.surfaces) seen.add(surface)
  }
  return [...seen].sort()
}

function entryHaystack(entry: ComponentCatalogEntry): string[] {
  const values = [entry.id, entry.purpose, entry.description, ...entry.aliases, ...entry.regions]
  if (entry.reference) values.push(entry.reference)
  return values.map(value => value.toLowerCase())
}

function editDistance(a: string, b: string): number {
  const rows = a.length + 1
  const cols = b.length + 1
  const table = Array.from({length: rows}, () => new Array<number>(cols).fill(0))
  for (let i = 0; i < rows; i += 1) table[i][0] = i
  for (let j = 0; j < cols; j += 1) table[0][j] = j
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      table[i][j] = Math.min(table[i - 1][j] + 1, table[i][j - 1] + 1, table[i - 1][j - 1] + cost)
    }
  }
  return table[a.length][b.length]
}

function suggestionScore(entry: ComponentCatalogEntry, needle: string): number {
  const lastSegment = needle.split('/').at(-1) ?? needle
  let best = Number.POSITIVE_INFINITY
  for (const candidate of entryHaystack(entry)) {
    if (candidate === needle || candidate === lastSegment) return 0
    if (candidate.includes(needle) || needle.includes(candidate)) best = Math.min(best, 1)
    const distance = editDistance(lastSegment, candidate)
    best = Math.min(best, 2 + distance)
  }
  return best
}

export function suggestEntries(text: string | undefined, surface: string | undefined): string[] {
  const pool = surface ? COMPONENT_CATALOG.filter(entry => entry.surfaces.includes(surface)) : COMPONENT_CATALOG
  const source = pool.length ? pool : COMPONENT_CATALOG
  if (!text) return source.slice(0, 5).map(formatSuggestionLabel)
  const needle = text.trim().toLowerCase()
  const ranked = source
    .map(entry => ({entry, score: suggestionScore(entry, needle)}))
    .filter(item => item.score <= 6)
    .sort((left, right) => left.score - right.score)
  const picked = ranked.length ? ranked : source.map(entry => ({entry, score: 0})).slice(0, 3)
  return picked.slice(0, 5).map(item => formatSuggestionLabel(item.entry))
}

function formatSuggestionLabel(entry: ComponentCatalogEntry): string {
  return entry.reference ?? `${entry.id}（仅区域）`
}

export function missingComponentError(text: string | undefined, surface: string | undefined): Error {
  const locationParts: string[] = []
  if (text !== undefined) locationParts.push(`text="${text}"`)
  if (surface !== undefined) locationParts.push(`surface="${surface}"`)
  const location = locationParts.length ? locationParts.join(', ') : '未指定条件'
  const surfaces = allSurfaces()
  if (surface !== undefined && !surfaces.includes(surface)) {
    return new Error(`未找到匹配的组件引用（${location}）。可用 surface：${surfaces.join(', ')}。建议运行 bilimusic-plugin components 查看全部条目。`)
  }
  const suggestions = suggestEntries(text, surface)
  return new Error(`未找到匹配的组件引用（${location}）。建议参考：${suggestions.join(', ')}；也可运行 bilimusic-plugin components 查看完整目录。`)
}

export function listComponents(query: ComponentCatalogQuery): readonly ComponentCatalogEntry[] {
  const trimmed = query.text?.trim()
  const isControlReference = trimmed !== undefined && trimmed.startsWith('host/controls/')
  const entries = isControlReference ? queryComponentCatalog({...query, text: undefined}).filter(entry => entry.reference === trimmed) : queryComponentCatalog(query)
  if (!entries.length) throw missingComponentError(query.text, query.surface)
  return entries
}

export type PlayerLayoutSurface = 'player' | 'compact-player'

function templateNameForSurface(surface: PlayerLayoutSurface): 'player-layout' | 'compact-player-layout' {
  return surface === 'compact-player' ? 'compact-player-layout' : 'player-layout'
}

export function validatePlayerLayoutOptions(platforms: Platform[] | undefined, minAppVersion: string | undefined, surface: PlayerLayoutSurface = 'player'): {platforms: Platform[]; minAppVersion: string} {
  const builtin = getVisualBuiltinLayout(surface, 1)
  if (!builtin) throw new Error(`Missing builtin/${surface}@1 layout definition in SDK`)
  const templateName = templateNameForSurface(surface)
  const allowed = builtin.platforms as readonly Platform[]
  const resolvedPlatforms = platforms ? [...platforms] : [...allowed]
  const unsupported = resolvedPlatforms.filter(platform => !allowed.includes(platform))
  if (unsupported.length) {
    throw new Error(`${templateName} template does not support platform(s): ${unsupported.join(', ')}. Supported platforms: ${allowed.join(', ')}`)
  }
  const resolvedMinApp = minAppVersion ?? VISUAL_OPTIONS_MIN_APP
  if (!visualVersionAtLeast(resolvedMinApp, VISUAL_OPTIONS_MIN_APP)) {
    throw new Error(`${templateName} template requires --min-app-version >= ${VISUAL_OPTIONS_MIN_APP} (got ${resolvedMinApp})`)
  }
  return {platforms: resolvedPlatforms, minAppVersion: resolvedMinApp}
}

export function buildPlayerLayoutManifest(id: string, platforms: Platform[], minAppVersion: string): PluginManifest {
  return validateManifest({
    id,
    platforms,
    minAppVersion,
    format: 'bmplugin/1',
    hostApiVersion: HOST_API_VERSION,
    version: '1.0.0',
    entry: null,
    permissions: [],
    contributes: {
      layouts: [{id: 'player', title: '播放页布局', entry: 'layouts/player.json'}],
      presets: [{id: 'player', title: '播放页预设', entry: 'presets/player.json'}]
    }
  })
}

export function createPlayerLayoutDocument(platforms: readonly Platform[], surface: PlayerLayoutSurface = 'player'): Record<string, unknown> {
  return {
    schema: 1,
    surface,
    base: `builtin/${surface}@1`,
    adjustments: [],
    platforms: [...platforms],
    capabilities: ['visual.layout']
  }
}

export function createPlayerPresetDocument(id: string, platforms: readonly Platform[], surface: PlayerLayoutSurface = 'player'): Record<string, unknown> {
  const layoutRef = `${id}/layouts/player`
  return {
    schema: 1,
    layout: layoutRef,
    bindings: {
      'player.primary': 'host/controls/playPause'
    },
    params: {},
    capabilities: ['visual.presets'],
    platforms: [...platforms],
    options: [
      {
        id: 'play_button_background',
        type: 'color',
        label: '播放按钮背景色',
        default: '#2563EB',
        group: '外观',
        order: 10,
        bindings: [
          {
            type: 'style',
            target: `layout:${surface}`,
            instancePath: 'player.page',
            contributionRef: layoutRef,
            part: 'playPause',
            property: 'background'
          }
        ]
      }
    ]
  }
}

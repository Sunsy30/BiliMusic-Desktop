import type {VisualOptionDeclaration} from '../../../packages/plugin-sdk/contract.mjs'
import type {VisualSelectionSnapshot} from './rules'

export const BUILTIN_PLAYER_COMPOSITION_REF = 'builtin/player'

const NON_CAR_PLATFORMS = Object.freeze(['macos', 'windows', 'linux', 'ios', 'android', 'harmony'] as const)
const ALL_PLATFORMS = Object.freeze(['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'] as const)

/** Built-in player options declared through the same M13 contract types as
 * plugin presets. Region and style bindings target the published built-in
 * layout trees and resolve through `resolveVisualEffectiveAppearance`, while
 * `lyric_scale` drives the existing host-wide `resolveVisualLyricScale` path
 * without inventing a fixed pixel font-size override. */
export const BUILTIN_PLAYER_OPTIONS: readonly VisualOptionDeclaration[] = Object.freeze([
  Object.freeze({
    id: 'lyric_scale',
    type: 'number' as const,
    label: '歌词字号',
    min: 1,
    max: 1.3,
    step: 0.05,
    unit: 'ratio' as const,
    group: '基础',
    order: 10,
    advanced: false,
    platforms: ALL_PLATFORMS,
    bindings: Object.freeze([])
  }),
  Object.freeze({
    id: 'show_cover',
    type: 'boolean' as const,
    label: '显示封面',
    default: true,
    group: '基础',
    order: 20,
    advanced: false,
    platforms: ALL_PLATFORMS,
    bindings: Object.freeze([
      Object.freeze({type: 'region' as const, target: 'layout:player', instancePath: 'player.page/player.view/player.album/player.cover', contributionRef: 'builtin/player', region: 'player.cover'}),
      Object.freeze({type: 'region' as const, target: 'layout:compact-player', instancePath: 'player.page/player.view/player.album/player.cover', contributionRef: 'builtin/compact-player', region: 'player.cover'}),
      Object.freeze({type: 'region' as const, target: 'layout:lyrics', instancePath: 'player.page/player.view/player.album/player.cover', contributionRef: 'builtin/lyrics', region: 'player.cover'}),
      Object.freeze({type: 'region' as const, target: 'layout:large-screen', instancePath: 'large.player/large.body/large.info/player.cover', contributionRef: 'builtin/large-screen', region: 'player.cover'})
    ])
  }),
  Object.freeze({
    id: 'show_mode',
    type: 'boolean' as const,
    label: '显示播放模式',
    default: true,
    group: '布局',
    order: 30,
    advanced: true,
    platforms: ALL_PLATFORMS,
    bindings: Object.freeze([
      Object.freeze({type: 'region' as const, target: 'layout:player', instancePath: 'player.page/player.dock/player.dock_center/player.dock_controls/player.mode', contributionRef: 'builtin/player', region: 'player.mode'}),
      Object.freeze({type: 'region' as const, target: 'layout:compact-player', instancePath: 'player.page/player.dock/player.dock_center/player.dock_controls/player.mode', contributionRef: 'builtin/compact-player', region: 'player.mode'}),
      Object.freeze({type: 'region' as const, target: 'layout:lyrics', instancePath: 'player.page/player.dock/player.dock_center/player.dock_controls/player.mode', contributionRef: 'builtin/lyrics', region: 'player.mode'}),
      Object.freeze({type: 'region' as const, target: 'layout:large-screen', instancePath: 'large.player/large.footer/large.extras/player.mode', contributionRef: 'builtin/large-screen', region: 'player.mode'})
    ])
  }),
  Object.freeze({
    id: 'lyric_align',
    type: 'enum' as const,
    label: '歌词对齐',
    values: Object.freeze(['start', 'center', 'end']),
    valueLabels: Object.freeze({start: '左对齐', center: '居中', end: '右对齐'}),
    group: '歌词',
    order: 40,
    advanced: true,
    platforms: NON_CAR_PLATFORMS,
    bindings: Object.freeze([
      Object.freeze({type: 'style' as const, target: 'layout:player', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/player', part: 'lyrics.line', property: 'text-align'}),
      Object.freeze({type: 'style' as const, target: 'layout:compact-player', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/compact-player', part: 'lyrics.line', property: 'text-align'}),
      Object.freeze({type: 'style' as const, target: 'layout:lyrics', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/lyrics', part: 'lyrics.line', property: 'text-align'})
    ])
  }),
  Object.freeze({
    id: 'lyric_opacity',
    type: 'number' as const,
    label: '非当前歌词透明度',
    min: 0.2,
    max: 1,
    step: 0.05,
    unit: 'ratio' as const,
    group: '歌词',
    order: 50,
    advanced: true,
    platforms: NON_CAR_PLATFORMS,
    bindings: Object.freeze([
      Object.freeze({type: 'style' as const, target: 'layout:player', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/player', part: 'lyrics.inactive', property: 'opacity'}),
      Object.freeze({type: 'style' as const, target: 'layout:compact-player', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/compact-player', part: 'lyrics.inactive', property: 'opacity'}),
      Object.freeze({type: 'style' as const, target: 'layout:lyrics', instancePath: 'player.page/player.view/player.lyrics', contributionRef: 'builtin/lyrics', part: 'lyrics.inactive', property: 'opacity'})
    ])
  })
])

/** True when the snapshot resolves to the built-in player instead of an active
 * plugin preset (unavailable presets that fell back to built-in also match). */
export function isBuiltinCompositionSnapshot(snapshot: VisualSelectionSnapshot | undefined): boolean {
  if (!snapshot) return false
  if (snapshot.preset) return false
  return snapshot.byTarget.preset?.kind !== 'plugin'
}

export function builtinPlayerOptions(): readonly VisualOptionDeclaration[] {
  return BUILTIN_PLAYER_OPTIONS
}

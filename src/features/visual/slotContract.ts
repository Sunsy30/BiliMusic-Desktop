/** Explicit DOM slot and composition contract shared by VisualLayoutView,
 * VisualLayoutViewReadOnly, LayoutPresentationBoundary and visual-composition.css. */

export const VISUAL_NODE_SLOTS: Readonly<Record<string, string>> = Object.freeze({
  'player.page': 'page.root',
  'player.bar': 'bar.root',
  'player.mini': 'mini.root',
  'player.topbar': 'topbar',
  'player.actions': 'topbar.actions',
  'lyrics.actions': 'topbar.actions',
  'player.lyrics': 'lyrics.stage',
  'player.display': 'lyrics.display',
  'lyrics.content': 'lyrics.content',
  'player.overlay': 'lyrics.overlay',
  'player.cover': 'media.cover',
  'player.title': 'track.title',
  'lyrics.title': 'track.title',
  'player.accessory': 'player.accessory',
  'player.volume': 'player.volume',
  'player.dock': 'dock.root',
  'player.dock_center': 'dock.center',
  'player.dock_controls': 'dock.controls',
  'player.dock_tools': 'dock.tools',
  'player.dock_track_group': 'dock.track-group',
  'player.bar_track_group': 'bar.track-group',
  'player.bar_track_group_lyrics': 'bar.track-lyrics',
  'player.bar_center': 'bar.center',
  'player.bar_controls': 'bar.controls',
  'player.bar_tools': 'bar.tools',
  'player.meta_action_row': 'meta.actions',
  'player.back': 'control.back',
  'lyrics.back': 'control.back',
  'player.favorite': 'control.favorite',
  'lyrics.favorite': 'control.favorite',
  'player.mode': 'control.mode',
  'lyrics.mode': 'control.mode',
  'player.previous': 'control.previous',
  'player.primary': 'control.primary',
  'player.next': 'control.next',
  'player.transport': 'control.transport',
  'player.queue': 'control.queue',
  'lyrics.queue': 'control.queue',
  'player.lyrics_toggle': 'control.lyrics-toggle',
  'player.display_toggle': 'control.lyrics-toggle',
  'lyrics.lyrics_toggle': 'control.lyrics-toggle',
  'player.collapse': 'control.collapse'
})

export const VISUAL_LAYOUT_TOKEN_PARAM_KEYS: readonly string[] = Object.freeze(['accent', 'accent_alt', 'face', 'face_alt', 'rim', 'ink', 'surface_alpha', 'glow', 'blur'])

export const VISUAL_SURFACE_OVERRIDE_CSS_VARS: readonly string[] = Object.freeze([
  '--layout-toolbar-face',
  '--layout-toolbar-ink',
  '--layout-accent-soft',
  '--layout-face-soft',
  '--layout-rim-soft',
  '--layout-ink-soft',
  '--layout-accent',
  '--layout-accent-alt',
  '--layout-face',
  '--layout-face-alt',
  '--layout-rim',
  '--layout-ink',
  '--layout-glow',
  '--layout-blur'
])

export const VISUAL_SURFACE_OVERRIDE_DATA_ATTRS: readonly string[] = Object.freeze(['data-composition-customized', 'data-composition-dynamic-dock', 'data-composition-palette', 'data-composition-styled', 'data-dynamic-dock', 'data-layout-palette', 'data-layout-recovery'])

export function visualSlotForNodeId(nodeId: string | undefined): string | undefined {
  if (!nodeId) return undefined
  return Object.prototype.hasOwnProperty.call(VISUAL_NODE_SLOTS, nodeId) ? VISUAL_NODE_SLOTS[nodeId] : undefined
}

export function hasExplicitVisualLayoutTokens(params: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!params) return false
  for (const key of VISUAL_LAYOUT_TOKEN_PARAM_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue
    const value = params[key]
    if (typeof value === 'string' && value.trim()) return true
    if (typeof value === 'number' && Number.isFinite(value)) return true
  }
  return false
}

export type VisualSurfaceContractInput = {
  readonly surface: string
  readonly isBuiltin: boolean
  readonly surfaceActive: boolean
  readonly hasLayoutOverride: boolean
  readonly hasUserAdjustments: boolean
  readonly hasButtonBindingOverrides: boolean
  readonly hasPresentation: boolean
  readonly hasStyleOverrides: boolean
  readonly hasExplicitTokens: boolean
  readonly explicitPalette?: string
  readonly dynamicDock: boolean
}

export type VisualSurfaceContractAttributes = {
  readonly 'data-composition-surface': string
  readonly 'data-composition-mode': 'builtin' | 'custom'
  readonly 'data-composition-customized'?: 'true'
  readonly 'data-composition-dynamic-dock'?: 'true'
  readonly 'data-composition-palette'?: string
  readonly 'data-composition-styled'?: 'true'
}

export function visualSurfaceContractAttributes(input: VisualSurfaceContractInput): VisualSurfaceContractAttributes {
  const styled = input.surfaceActive && (input.hasPresentation || input.hasStyleOverrides)
  const palette = input.surfaceActive ? input.explicitPalette : undefined
  const customized = !input.isBuiltin || input.hasLayoutOverride || input.hasUserAdjustments || input.hasButtonBindingOverrides || styled || Boolean(palette) || (input.surfaceActive && input.hasExplicitTokens) || input.dynamicDock
  return {
    'data-composition-surface': input.surface,
    'data-composition-mode': input.isBuiltin ? 'builtin' : 'custom',
    ...(customized ? {'data-composition-customized': 'true'} : {}),
    ...(input.dynamicDock ? {'data-composition-dynamic-dock': 'true'} : {}),
    ...(palette ? {'data-composition-palette': palette} : {}),
    ...(styled ? {'data-composition-styled': 'true'} : {})
  }
}

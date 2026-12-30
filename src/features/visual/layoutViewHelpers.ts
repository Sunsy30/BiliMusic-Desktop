import type {CSSProperties} from 'react'
import type {LayoutHostCapability, VisualLayoutNode} from './layout'
import type {VisualEffectiveEntry} from './rules'
import {SAFETY_ORDER, regionControlFor, requiredCapabilitiesForPlayerBarHost, requiredCapabilitiesForSurface, resolveHostControlId, resolveVisualRegionPlan, safetyStatus, type PlayerBarHostProfile} from './controlRegistry'

export {regionControlFor, SAFETY_ORDER, safetyStatus}

const CONTAINER_TYPES = new Set(['row', 'column', 'stack', 'grid', 'absolute', 'canvas'])

export function isContainerType(type: VisualLayoutNode['type']): boolean {
  return CONTAINER_TYPES.has(type)
}

export function stableNodeKey(node: VisualLayoutNode, parentKey: string, index: number): string {
  if (node.id) return `${parentKey}/id:${node.id}`
  if (node.ref) return `${parentKey}/ref:${node.ref}`
  return `${parentKey}/${node.type}:${index}`
}

export function walkLayoutTree(root: VisualLayoutNode, visit: (node: VisualLayoutNode) => void, options: {readonly includeHidden?: boolean} = {}): void {
  if (!options.includeHidden && root.hidden) return
  visit(root)
  for (const child of root.children ?? []) walkLayoutTree(child, visit, options)
}

function spacingValue(value: VisualLayoutNode['gap']): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number') return `${value}px`
  if (value === 'small') return '8px'
  if (value === 'medium') return '14px'
  if (value === 'large') return '22px'
  return '0px'
}

let flexGapSupportCache: boolean | undefined

export function resetFlexGapSupportCacheForTest(): void {
  flexGapSupportCache = undefined
}

/** Detect native Flexbox `gap` support once per document. Car Chrome 66 and
 * Safari 13.0–14.0 parse `gap` (for Grid) yet ignore it on Flex containers, so
 * flex layouts fall back to CSS child margins on those engines. */
export function supportsFlexGap(): boolean {
  if (flexGapSupportCache !== undefined) return flexGapSupportCache
  if (typeof document === 'undefined' || !document.body) return true
  const flex = document.createElement('div')
  flex.style.position = 'absolute'
  flex.style.visibility = 'hidden'
  flex.style.pointerEvents = 'none'
  flex.style.display = 'flex'
  flex.style.flexDirection = 'column'
  flex.style.rowGap = '1px'
  flex.appendChild(document.createElement('div'))
  flex.appendChild(document.createElement('div'))
  document.body.appendChild(flex)
  const supported = flex.scrollHeight === 1
  flex.parentNode?.removeChild(flex)
  if (supported) {
    flexGapSupportCache = true
    return true
  }
  const probe = document.createElement('div')
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  probe.style.height = '1px'
  document.body.appendChild(probe)
  const hasLayout = probe.scrollHeight === 1
  probe.parentNode?.removeChild(probe)
  flexGapSupportCache = !hasLayout
  return flexGapSupportCache
}

export function nodeGapValue(node: VisualLayoutNode): string | undefined {
  const gap = spacingValue(node.gap)
  return gap && gap !== '0px' ? gap : undefined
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
  if (gap !== undefined) {
    if (node.type === 'grid' || node.type === 'stack') style.gridGap = gap
    style.gap = gap
  }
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

export function hasRegionRole(root: VisualLayoutNode, id: string, role: string, options: {readonly includeHidden?: boolean} = {}): boolean {
  let found = false
  walkLayoutTree(
    root,
    node => {
      if (found) return
      if (node.type === 'region' && node.id && (node.id === id || acceptRoles(node.accept).includes(role))) found = true
    },
    options
  )
  return found
}

export function hasDedicatedCoverAndLyrics(root: VisualLayoutNode): boolean {
  // Match displayContentFor: a dedicated artwork region suppresses the
  // compact fallback even when hidden. Hiding it must not introduce a
  // switch to an empty cover or leave the lyrics in a stale cover mode.
  return hasRegionRole(root, 'player.cover', 'artwork', {includeHidden: true}) && hasRegionRole(root, 'player.lyrics', 'text.line')
}

export function layoutRequiresLyricsToggle(root: VisualLayoutNode): boolean {
  let required = false
  walkLayoutTree(root, node => {
    if (required || node.type !== 'region' || !node.id || node.optional) return
    const plan = resolveVisualRegionPlan(node.id, acceptRoles(node.accept), node.requiredAction)
    if (plan?.kind === 'control' && plan.control === 'lyrics') required = true
  })
  return required
}

export function layoutHasLyricsToggle(root: VisualLayoutNode, options: {readonly hostSlotProvided?: boolean; readonly hostSlotOmitted?: boolean} = {}): boolean {
  if (options.hostSlotProvided) return true
  let found = false
  walkLayoutTree(root, node => {
    if (found || node.type !== 'region') return
    const plan = resolveVisualRegionPlan(node.id, acceptRoles(node.accept), node.requiredAction)
    if (plan?.kind !== 'control' || plan.control !== 'lyrics') return
    if (node.optional && options.hostSlotOmitted) return
    found = true
  })
  return found
}

/** Required capabilities follow what the active layout can actually display.
 * A layout with separate cover and lyrics regions has no exclusive display
 * to switch unless the host supplied a real switch or the document requires
 * one. In that case the lyrics toggle capability stays required so the safety
 * rail can restore a missing or clipped switch without faking a mounted
 * control. */
export function requiredCapabilitiesForLayout(root: VisualLayoutNode | undefined, surface: string, options: {readonly hostDisplayToggle?: boolean; readonly playerBarHost?: PlayerBarHostProfile} = {}): readonly LayoutHostCapability[] {
  const required = surface === 'player-bar' && options.playerBarHost ? requiredCapabilitiesForPlayerBarHost(options.playerBarHost) : requiredCapabilitiesForSurface(surface)
  if (!root || options.hostDisplayToggle || layoutRequiresLyricsToggle(root) || !hasDedicatedCoverAndLyrics(root)) return required
  return required.filter(capability => capability !== 'lyrics')
}

export function isWidgetEntry(entry: VisualEffectiveEntry | undefined): entry is VisualEffectiveEntry {
  return Boolean(entry && entry.kind === 'plugin' && entry.category === 'widgets' && entry.document)
}

type ExplicitRegionChoice = 'host' | 'builtin' | 'off'

/** Only a resolved, hosted selection is an explicit user choice.
 * Automatic built-in defaults and missing/revoked fallback entries keep
 * `source: 'builtin'` (or carry a fallback reason), so they continue to use
 * the host's default content without being treated as explicit bindings.
 * Explicit `builtin` ("宿主内置") deliberately resolves back to that same
 * default host content, while `host/controls/*` and `off` replace it. */
export function explicitRegionChoice(entry: VisualEffectiveEntry | undefined): ExplicitRegionChoice | undefined {
  if (!entry || entry.source === 'builtin') return undefined
  if (entry.kind === 'builtin' && entry.reason) return undefined
  if (entry.kind === 'off') return 'off'
  if (entry.kind === 'host') return 'host'
  if (entry.kind === 'builtin') return 'builtin'
  return undefined
}

export function hostControlOf(entry: VisualEffectiveEntry | undefined): string | undefined {
  if (!entry || (entry.kind !== 'host' && entry.kind !== 'builtin')) return undefined
  // Only host-origin entries can bind a host control. A plugin document or
  // arbitrary declaration field can never impersonate a host control entry.
  if (entry.reference && !entry.reference.startsWith('host/controls/')) return undefined
  const fromReference = entry.reference ? resolveHostControlId(entry.reference) : undefined
  if (entry.kind === 'host') return fromReference
  return resolveHostControlId(entry.hostControl) ?? fromReference
}

import type {LayoutPage} from '../../../packages/plugin-sdk/contract.mjs'
import {validateIconThemeDocument, validateThemeDocument, type IconThemeDocument} from '../../../packages/plugin-sdk/theme.mjs'
import type {InstalledTheme} from '../plugins/theme'
import {resolveVisualDeviceContext} from '../visual/device'
import {emptyVisualComposition} from '../visual/compositionModel'
import {resolveVisualSurfaceLayout} from '../visual/layoutSurface'
import {buildVisualCatalog, emptyVisualIntents, resolveCatalogSelection, type VisualContribution, type VisualManifest} from '../visual/rules'
import type {CompositionPreviewProps} from './CompositionPreview'

// Use local artwork and a fixed queue, never the listener's music library.
const sampleQueue = ['星河入梦', '夜色渐渐温柔', '暮色山间', '远方的灯塔'].map((title, index) => ({
  id: 'preview:gallery:' + index,
  artist: 'BiliMusic',
  title,
  durationSeconds: 120,
  liked: false,
  coverUrl: '/gallery-cover.svg'
}))

export type StylePackage = {
  manifest: VisualManifest & {contributes?: {themes?: VisualContribution[]; iconThemes?: VisualContribution[]}}
  documents: Record<string, unknown>
}
export type PreviewTheme = InstalledTheme & {hasAssets?: boolean}
type Page = {title: string} & ({kind: 'theme'; theme: PreviewTheme; mode: 'light' | 'dark'} | {kind: 'icons'; id: string; theme: IconThemeDocument} | {kind: 'layout'; props: CompositionPreviewProps})
const captions: Record<LayoutPage, string> = {track: '曲目', lyrics: '歌词', queue: '队列'}

function layoutPages({manifest, documents}: StylePackage, platform: string): Page[] {
  const device = resolveVisualDeviceContext({platform}).deviceClass
  const context = {platform, device, reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false}
  // Model the layout as declared. No grant is written or forwarded to the host.
  const catalog = buildVisualCatalog({
    extensions: [{manifest, grants: manifest.permissions?.filter(request => request.required !== false) ?? []}],
    documents: new Map(Object.entries(documents).map(([ref, document]) => [ref, {document}])),
    context
  })
  const pages: Page[] = []
  const covered = new Set<string>()
  const composition = emptyVisualComposition()
  const mirroredSurfaces = new Map<string, string>()
  function add(target: string, reference: string, title: string) {
    const intents = {...emptyVisualIntents(), global: {[target]: {kind: 'plugin' as const, ref: reference}}}
    const snapshot = resolveCatalogSelection(catalog, intents)
    const entry = snapshot.entries.find(item => item.kind === 'plugin' && item.category === 'layouts')
    if (!entry?.reference) return
    const surface = entry.target.slice('layout:'.length)
    const resolved = resolveVisualSurfaceLayout(snapshot, composition, surface)
    if (!resolved || resolved.entry.reference !== entry.reference) return
    const props = {snapshot, state: {intents, composition}, target: entry.target, device, sampleQueue, catalog: {available: [...catalog.records.values()], unavailable: []}}
    const nav = resolved.layout.presentation?.navigation
    // A player may expose the same navigable tree through the separate
    // lyrics entry point. Keep each preset and distinct standalone layout.
    if (surface === 'player' || surface === 'lyrics') {
      const {root, breakpoints, presentation} = resolved.layout
      const key = JSON.stringify([root, breakpoints, nav ?? presentation])
      const other = mirroredSurfaces.get(key)
      if (target !== 'preset' && other && other !== surface) return
      mirroredSurfaces.set(key, surface)
    }
    if (!nav) {
      pages.push({kind: 'layout', title, props})
    } else {
      for (const page of new Set([nav.initial, ...(Object.keys(captions) as LayoutPage[])])) {
        if (nav.pages[page]) pages.push({kind: 'layout', title: title + ' · ' + captions[page], props: {...props, page}})
      }
    }
    covered.add(entry.reference)
  }
  for (const preset of manifest.contributes?.presets ?? []) add('preset', manifest.id + '/presets/' + preset.id, preset.title)
  for (const layout of manifest.contributes?.layouts ?? []) {
    const ref = manifest.id + '/layouts/' + layout.id
    if (covered.has(ref)) continue
    const result = catalog.assess(ref)
    if (result.ok) add('layout:' + String(result.record.document.surface), ref, layout.title)
  }
  return pages
}

export function stylePages(bundle: StylePackage, platform: string, preferDark: boolean): Page[] {
  const {manifest, documents} = bundle
  const pages: Page[] = []
  const modes = preferDark ? (['dark', 'light'] as const) : (['light', 'dark'] as const)
  for (const item of manifest.contributes?.themes ?? []) {
    const theme = documents[manifest.id + '/themes/' + item.id] as PreviewTheme | undefined
    if (!theme || theme.id !== item.id) continue
    try {
      validateThemeDocument(theme.document)
      for (const mode of modes) pages.push({kind: 'theme', theme, mode, title: item.title + (mode === 'light' ? ' · 浅色' : ' · 深色')})
    } catch {
      /* An invalid variant must not suppress its siblings. */
    }
  }
  for (const item of manifest.contributes?.iconThemes ?? []) {
    try {
      const theme = validateIconThemeDocument(documents[manifest.id + '/iconThemes/' + item.id])
      pages.push({kind: 'icons', id: item.id, theme, title: item.title})
    } catch {
      /* Skip unsupported icon documents. */
    }
  }
  return manifest.contributes?.layouts?.length ? pages.concat(layoutPages(bundle, platform)) : pages
}

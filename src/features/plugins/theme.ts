import {center, defaultsFor, selectedPhoto, type Orientation, type Preferences, type Values} from './themePersonalization'
import {staticWallpaper} from './staticWallpaper'
export {themePalette} from './themeMaterial'
import {themePalette, defaults, defaultShade, hexColor, mix, opacity, renderTheme, type MaterialProfile} from './themeMaterial'
import {THEME_ASSET_SLOTS, THEME_LIMITS, renderThemeStyles, validateThemeDocument, validThemeAsset, type ThemeDocument, type ThemePalette} from '../../../packages/plugin-sdk/theme.mjs'

export type InstalledTheme = {id: string; document: unknown; assets: Record<string, string>}
export type ThemeCandidate = {plugin: string; version: string; theme: InstalledTheme; title?: string}
export type ThemeDeclaration = {id: string; title: string; entry: string}
export type ExtensionThemeSelection = {plugin: string; themeId: string}
const bootSnapshotKey = 'bilimusic-extension-theme-boot'
const appBackdrop = '--extension-theme-app-backdrop'
const appCanvasColor = '--extension-theme-app-color'
const appBackground = '--extension-theme-backgrounds-app'
export const EXTENSION_THEME_PREFERENCE_KEY = 'bilimusic-extension-theme'
export const DEFAULT_EXTENSION_THEME = 'default'
export const THEME_SELECTION_EVENT = 'bilimusic-extension-theme-selected'
type Mode = 'light' | 'dark'
type FontSlot = (typeof THEME_ASSET_SLOTS.fonts)[number]

const variables: Record<keyof ThemePalette, string> = {
  background: '--base',
  surface: '--panel',
  surfaceRaised: '--panel-raised',
  textPrimary: '--ink',
  textMuted: '--muted',
  border: '--line',
  accent: '--cyan',
  accentForeground: '--extension-theme-accent-text',
  brand: '--brand',
  brandForeground: '--brand-foreground',
  shadow: '--shadow-color',
  selection: '--extension-theme-selection',
  focus: '--extension-theme-focus',
  danger: '--extension-theme-danger',
  warning: '--extension-theme-warning',
  success: '--extension-theme-success'
}

function paletteTokens(declaration: ThemeDocument, mode: Mode, enabled: MaterialProfile = 'off', values?: Values) {
  const {palette, material, parts} = renderTheme(declaration, mode, {profile: enabled, overrides: values})
  const appShade = material.shade
  const tokens: Record<string, string> = {
    ...Object.fromEntries(Object.entries(palette).map(([name, value]) => [variables[name as keyof ThemePalette], value])),
    '--extension-theme-app-shade': appShade === 1 ? palette.background : opacity(palette.background, appShade),
    '--extension-theme-player-shade': opacity(palette.surface, 0.84),
    '--extension-theme-lyrics-shade': opacity(palette.background, 0.88)
  }
  return {tokens, material, parts}
}

function saveBootTheme(candidate?: ThemeCandidate, declaration?: ThemeDocument, backdrop?: string, enabled: MaterialProfile = 'off') {
  try {
    if (candidate && declaration) {
      localStorage.setItem(bootSnapshotKey, JSON.stringify({v: 1, plugin: candidate.plugin, themeId: candidate.theme.id, appBackdrop: backdrop, light: paletteTokens(declaration, 'light', enabled).tokens, dark: paletteTokens(declaration, 'dark', enabled).tokens}))
    } else {
      localStorage.removeItem(bootSnapshotKey)
    }
  } catch {
    // Theme application also works with storage disabled.
  }
}

export function selectExtensionTheme<T extends {plugin: string; theme: {id: string}}>(candidates: T[], preferred?: string, themeId?: string) {
  return candidates.find(candidate => candidate.plugin === preferred && candidate.theme.id === themeId) ?? candidates.find(candidate => candidate.plugin === preferred) ?? candidates[0]
}

export function themeDeclarations(input: ThemeDeclaration[] | undefined) {
  if (!Array.isArray(input)) return []
  return input.filter(theme => typeof theme?.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(theme.id) && typeof theme.title === 'string' && theme.title.length <= 120)
}

export function isPureTheme(manifest: {entry: string | null; contributes?: {themes?: ThemeDeclaration[]}}) {
  return manifest.entry === null && Object.keys(manifest.contributes ?? {}).length === 1 && Boolean(manifest.contributes?.themes?.length)
}

export function requestExtensionTheme(choice?: ExtensionThemeSelection) {
  window.dispatchEvent(new CustomEvent(THEME_SELECTION_EVENT, {detail: choice ?? {plugin: DEFAULT_EXTENSION_THEME, themeId: ''}}))
}

function decodeAsset(raw: unknown, maximum: number) {
  if (typeof raw !== 'string' || raw.length > Math.ceil(maximum / 3) * 4 || raw.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(raw)) return
  try {
    return Uint8Array.from(atob(raw), letter => letter.charCodeAt(0))
  } catch {
    return undefined
  }
}

export function sampleAppBackground(document: Document, source: string) {
  return new Promise<{backdrop?: string} | undefined>(resolve => {
    const image = document.createElement('img')
    image.onerror = () => resolve(undefined)
    image.onload = () => {
      const size = 16
      try {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        const context = canvas.getContext('2d')
        if (context) {
          context.drawImage(image, 0, 0, size, size)
          const {data} = context.getImageData(0, 0, size, size)
          const channels = [0, 0, 0]
          let weight = 0
          for (let index = 0; index < data.length; index += 4) {
            const alpha = data[index + 3]
            weight += alpha
            for (let channel = 0; channel < 3; channel++) channels[channel] += data[index + channel] * alpha
          }
          if (weight) return resolve({backdrop: hexColor(channels.map(sum => sum / weight))})
        }
      } catch {
        // A browser can block canvas reads even when the image is usable.
      }
      resolve({})
    }
    image.src = source
  })
}

type WallpaperSelection = {prefs: Preferences; serial: number; owner: ThemeCandidate; doc: ThemeDocument}
// Only the app canvas belongs to the wallpaper. The chosen theme retains its
// palette, local styles, fonts, icons, player artwork and all material recipes.
function composeWallpaper(original: ThemeDocument, mode: Mode, {prefs, doc}: WallpaperSelection) {
  const {values} = prefs
  const photo = selectedPhoto(prefs, mode)
  const background = {...doc.material?.background, ...doc.material?.[mode]?.background, source: 'app' as const}
  if (values.blur !== undefined) background.blur = values.blur
  if (values.saturation !== undefined) background.saturation = values.saturation / 100
  const declaration: ThemeDocument = {...original, customization: doc.customization, material: {...original.material, background, [mode]: {...original.material?.[mode], background}}}
  const accent = values.accentFromImage && photo?.accent
  if (accent) declaration[mode] = {...original[mode], accent}
  const overrides: Values = {...values}
  const defaults = defaultsFor(doc, mode)
  for (const key of ['chromeOpacity', 'panelOpacity'] as const) {
    if (doc.customization?.controls?.includes(key)) overrides[key] ??= defaults[key]
  }
  return {declaration, photo, accent, overrides, blur: background.blur ?? 0}
}

export function createExtensionTheme(root: HTMLElement, document: Document, {preview = false} = {}) {
  const paletteKeys = new Set(Object.keys(paletteTokens({}, 'dark').tokens))
  const appProperties = [appBackdrop, appCanvasColor, appBackground]
  const properties = new Set<string>()
  const samples = new WeakMap<InstalledTheme, ReturnType<typeof sampleAppBackground>>()
  const themeColor = (color: string) => document.querySelector?.('meta[name="theme-color"]')?.setAttribute('content', color)
  const typefaces = new Map<FontSlot, FontFace>()
  let styleElement: HTMLStyleElement | undefined
  let staticUrl: string | undefined
  let staticTimer: ReturnType<typeof setTimeout> | undefined
  let active: {theme?: InstalledTheme; doc: ThemeDocument; key: string; source?: string; values: Values; render: ReturnType<typeof paletteTokens>} | undefined
  const images = new WeakMap<InstalledTheme, string | undefined>()
  function packagedImage(theme: InstalledTheme, declaration: ThemeDocument) {
    if (!images.has(theme)) {
      const path = declaration.backgrounds?.app
      const raw = path && theme.assets[path]
      images.set(theme, validThemeAsset('backgrounds', decodeAsset(raw, THEME_LIMITS.backgrounds)) ? 'data:image/png;base64,' + raw : undefined)
    }
    return images.get(theme)
  }
  let current = ''
  let revision = 0
  let shade = defaultShade
  let backdropSource: 'app' | 'nowPlaying' | undefined

  function set(name: string, value: string) {
    root.style.setProperty(name, value)
    properties.add(name)
  }

  function clear(preservePalette = false) {
    active = undefined
    revision++
    clearTimeout(staticTimer)
    if (staticUrl) {
      URL.revokeObjectURL(staticUrl)
      staticUrl = undefined
    }
    delete root.dataset.wallpaper
    if (root.dataset.extensionTheme) for (const key of [...paletteKeys, ...appProperties]) properties.add(key)
    for (const property of properties) {
      if (preservePalette && (paletteKeys.has(property) || appProperties.includes(property))) continue
      root.style.removeProperty(property)
      properties.delete(property)
    }
    if (styleElement) {
      styleElement.remove()
      styleElement = undefined
    }
    for (const face of typefaces.values()) document.fonts.delete(face)
    typefaces.clear()
    backdropSource = undefined
    delete root.dataset.themeTabFill
    delete root.dataset.themePaint
    delete root.dataset.themeMaterial
    delete root.dataset.extensionThemeIcons
    backgroundSlots(preservePalette && hasAppBackground() ? ['app'] : [])
    delete root.dataset.extensionThemeFonts
    if (!preservePalette) {
      delete root.dataset.extensionTheme
      themeColor(root.dataset.theme === 'light' ? '#f4f6fa' : '#071019')
    }
    current = ''
  }

  function hasAppBackground() {
    return Boolean(root.dataset.extensionThemeBackgrounds?.split(' ').includes('app'))
  }

  function backgroundSlots(slots: string[]) {
    if (slots.length) root.dataset.extensionThemeBackgrounds = slots.join(' ')
    else delete root.dataset.extensionThemeBackgrounds
  }

  function setAppBackground(source: string | undefined, base: string, backdrop?: string) {
    const slots = root.dataset.extensionThemeBackgrounds?.split(' ').filter(slot => slot !== 'app') ?? []
    if (source) {
      set(appBackground, `url("${source}")`)
      slots.push('app')
    } else {
      root.style.removeProperty(appBackground)
      properties.delete(appBackground)
    }
    backgroundSlots(slots)
    if (backdrop) {
      set(appBackdrop, backdrop)
      const color = mix(base, backdrop, shade)
      set(appCanvasColor, color)
      themeColor(color)
    } else {
      for (const property of [appBackdrop, appCanvasColor]) {
        root.style.removeProperty(property)
        properties.delete(property)
      }
      themeColor(base)
    }
  }

  function installPalette(plugin: string | undefined, mode: Mode, palette: Record<string, string>, material: ReturnType<typeof renderTheme>['material'], parts: string) {
    const host = themePalette({}, mode)
    for (const [name, value] of Object.entries({ink: host.textPrimary, muted: host.textMuted, base: host.background, panel: host.surface, raised: host.surfaceRaised, accent: host.accent, line: host.border, danger: host.danger, 'action-text': host.accentForeground})) set('--trusted-' + name, value)
    if (plugin) root.dataset.extensionTheme = plugin
    backdropSource = material.source
    if (parts) root.dataset.themePaint = parts
    else delete root.dataset.themePaint
    if (material.zones) root.dataset.themeMaterial = material.zones
    else delete root.dataset.themeMaterial
    for (const [name, value] of Object.entries({...palette, ...material.tokens})) set(name, value)
  }
  function profileFor(allow: boolean | MaterialProfile): MaterialProfile {
    if (typeof allow === 'string') return allow
    if (!allow) return 'off'
    return root.dataset.platform === 'android' ? 'android' : 'standard'
  }
  function paintStatic(source: string, base: string, settings: Parameters<typeof staticWallpaper>[1]) {
    const expected = revision
    staticTimer = setTimeout(async () => {
      try {
        const blob = await staticWallpaper(source, settings)
        if (revision !== expected) return
        if (staticUrl) URL.revokeObjectURL(staticUrl)
        staticUrl = blob ? URL.createObjectURL(blob) : undefined
        setAppBackground(staticUrl, base)
      } catch {
        if (revision === expected) setAppBackground(undefined, base)
      }
    }, 90)
  }

  function clearMissingTokens(previous: Record<string, string>, next: Record<string, string>) {
    for (const key of Object.keys(previous)) {
      if (!(key in next)) {
        root.style.removeProperty(key)
        properties.delete(key)
      }
    }
  }

  function applyWallpaper(candidate: ThemeCandidate | undefined, doc: ThemeDocument, args: {mode: Mode; profile: MaterialProfile; orientation: Orientation; selection: WallpaperSelection; key: string}) {
    const {mode, profile, orientation, selection, key} = args
    const {prefs, owner} = selection
    const {declaration, photo, accent, overrides, blur} = composeWallpaper(doc, mode, selection)
    const source = photo?.url ?? packagedImage(owner.theme, selection.doc)
    const crop = photo?.crops[orientation] ?? center
    const flat = profile === 'static'
    const previous = active && active.theme === candidate?.theme && active.key === key ? active : undefined
    const sameImage = previous && previous.source === source
    const samePaint = sameImage && previous.values === prefs.values
    const render = samePaint ? previous.render : paletteTokens(declaration, mode, flat ? 'android' : profile, overrides)
    const {tokens, material, parts} = render
    const base = tokens['--base']
    if (!previous) {
      clear()
      if (candidate) {
        applyAssets(candidate.theme, doc)
        applyStyles(doc)
      }
      // Only the original theme is allowed into the public boot cache.
      saveBootTheme(candidate, doc, undefined, profile)
    } else {
      revision++
      clearTimeout(staticTimer)
    }
    active = {theme: candidate?.theme, doc, key, source, values: prefs.values, render}
    if (!samePaint) {
      if (previous) clearMissingTokens(previous.render.material.tokens, material.tokens)
      shade = material.shade
      const roles = parts.split(' ').includes('canvas') ? parts : ('canvas ' + parts).trim()
      // With no theme selected, keep the host's own CSS variables and selectors.
      const palette = candidate ? tokens : {}
      if (!candidate) {
        for (const name of ['--cyan', '--extension-theme-accent-text']) {
          if (accent) palette[name] = tokens[name]
          else {
            root.style.removeProperty(name)
            properties.delete(name)
          }
        }
      }
      installPalette(candidate?.plugin, mode, palette, material, roles)
      set('--bm-canvas-fill', 'transparent')
    }
    const filter = material.tokens['--material-filter'] + ' brightness(' + (prefs.values.brightness ?? 100) + '%)'
    const strength = (prefs.values.opacity ?? 100) / 100
    root.dataset.wallpaper = flat ? 'static' : 'live'
    set('--wallpaper-position', crop.x * 100 + '% ' + crop.y * 100 + '%')
    set('--wallpaper-zoom', String(crop.zoom))
    set('--wallpaper-opacity', String(strength))
    set('--material-filter', filter)
    if (flat && source) {
      const wash = opacity(base, 1 - strength)
      set('--wallpaper-wash', 'linear-gradient(' + wash + ', ' + wash + ')')
      paintStatic(source, base, {crop, filter, blur})
    } else if (!sameImage) setAppBackground(source, base)
  }

  function apply(candidate: ThemeCandidate | undefined, highContrast: boolean, allow: boolean | MaterialProfile = false, wallpaper?: WallpaperSelection, orientation: Orientation = 'landscape') {
    const profile = profileFor(allow)
    const selection = !preview && !highContrast && profile !== 'off' ? wallpaper : undefined
    if (!candidate && !selection) {
      const hadTheme = Boolean(current || root.dataset.extensionTheme)
      clear()
      if (!preview) saveBootTheme()
      return hadTheme
    }
    const mode = root.dataset.theme === 'light' ? 'light' : 'dark'
    const key = [candidate?.plugin, candidate?.version, candidate?.theme.id, mode, highContrast, profile, selection?.owner.plugin, selection?.owner.version, selection?.owner.theme.id].join(':')
    const size = selection && profile === 'static' ? [window.innerWidth, window.innerHeight].join('x') : ''
    const fingerprint = selection ? [key, selection.serial, orientation, size].join(':') : key
    if (current === fingerprint) return false
    let declaration: ThemeDocument = {}
    try {
      if (candidate) declaration = active?.theme === candidate.theme ? active.doc : validateThemeDocument(candidate.theme.document)
    } catch {
      return false
    }
    if (selection) {
      applyWallpaper(candidate, declaration, {mode, profile, orientation, selection, key})
    } else if (candidate) {
      applyPackaged(candidate, declaration, {profile, mode, highContrast, suppressImage: Boolean(wallpaper && profile === 'off')})
    }
    current = fingerprint
    return true
  }

  function applyPackaged(candidate: ThemeCandidate, declaration: ThemeDocument, {profile, mode, highContrast, suppressImage}: {profile: MaterialProfile; mode: Mode; highContrast: boolean; suppressImage: boolean}) {
    const {theme} = candidate
    const preservePalette = !highContrast && !root.dataset.wallpaper && root.dataset.extensionTheme === candidate.plugin
    clear(preservePalette)
    const {tokens, material, parts} = paletteTokens(declaration, mode, profile)
    shade = material.shade
    const base = tokens['--base'] ?? defaults[mode].background
    if (!highContrast) {
      installPalette(candidate.plugin, mode, tokens, material, parts)
      if (!preservePalette) themeColor(base)
      applyAssets(theme, declaration)
      applyStyles(declaration)
    }
    applyAppBackground(candidate, declaration, base, highContrast || suppressImage, profile)
  }

  function applyAppBackground(candidate: ThemeCandidate, declaration: ThemeDocument, base: string, highContrast: boolean, allowMaterial: MaterialProfile) {
    const {theme} = candidate
    const source = highContrast ? undefined : packagedImage(theme, declaration)
    const finish = (image: string | undefined, backdrop?: string) => {
      if (!highContrast) setAppBackground(image, base, backdrop)
      else if (hasAppBackground()) setAppBackground(undefined, base)
      if (!preview) saveBootTheme(candidate, declaration, backdrop, allowMaterial)
    }
    if (!source || typeof Image === 'undefined') {
      finish(source)
      return
    }
    let sample = samples.get(theme)
    if (!sample) {
      sample = sampleAppBackground(document, source)
      samples.set(theme, sample)
    }
    const expected = revision
    void sample.then(result => {
      if (revision !== expected) return undefined
      return finish(result ? source : undefined, result?.backdrop)
    })
  }

  function applyAssets(theme: InstalledTheme, declaration: ThemeDocument) {
    const backgrounds = {...declaration.backgrounds}
    delete backgrounds.app
    const resources = {backgrounds, icons: declaration.icons}
    const loaded = {backgrounds: hasAppBackground() ? ['app'] : [], icons: [] as string[]}
    for (const kind of ['backgrounds', 'icons'] as const) {
      for (const [slot, path] of Object.entries(resources[kind] ?? {})) {
        const base64 = theme.assets[path]
        if (validThemeAsset(kind, decodeAsset(base64, THEME_LIMITS[kind]))) {
          set(`--extension-theme-${kind}-${slot}`, `url("data:image/png;base64,${base64}")`)
          loaded[kind].push(slot)
        }
      }
    }
    if (loaded.icons.length) root.dataset.extensionThemeIcons = loaded.icons.join(' ')
    backgroundSlots(loaded.backgrounds)
    const resolvedFonts: string[] = []
    for (const slot of THEME_ASSET_SLOTS.fonts) {
      const path = declaration.fonts?.[slot]
      const bytes = path && decodeAsset(theme.assets[path], THEME_LIMITS.fonts)
      if (!validThemeAsset('fonts', bytes) || typeof FontFace === 'undefined') continue
      const family = `BiliMusicExtension-${slot}`
      try {
        const face = new FontFace(family, bytes)
        typefaces.set(slot, face)
        void face.load().then(
          () => {
            if (typefaces.get(slot) !== face) return
            document.fonts.add(face)
            set(`--extension-theme-font-${slot}`, `"${family}"`)
            resolvedFonts.push(slot)
            root.dataset.extensionThemeFonts = resolvedFonts.join(' ')
          },
          () => undefined
        )
      } catch {
        // Platform font validation can reject otherwise well-formed resources.
      }
    }
  }
  function applyStyles(declaration: ThemeDocument) {
    if (!declaration.styles?.length || typeof document.createElement !== 'function') return
    if (!styleElement) {
      styleElement = document.createElement('style')
      styleElement.dataset.extensionThemeStyles = ''
      ;(document.head ?? document.documentElement).append(styleElement)
    }
    styleElement.textContent = renderThemeStyles(declaration.styles)
    // Hover, focus and text-only rules still need the moving host indicator.
    const ownsSelection = declaration.styles.some(rule => rule.part === 'button' && rule.variant === 'tab' && rule.states?.length === 1 && rule.states[0] === 'selected' && rule.declarations['background-color'] && rule.declarations['background-color'] !== 'transparent')
    if (ownsSelection) root.dataset.themeTabFill = ''
  }
  return {
    apply,
    clear,
    get backdropSource() {
      return backdropSource
    }
  }
}

export function extensionAppearance(root: HTMLElement) {
  const style = getComputedStyle(root)
  const radii = new Map([
    ['--radius-panel', '--bm-surface-radius'],
    ['--radius-control', '--bm-control-radius']
  ])
  const aliases: Record<string, string> = {
    '--background': '--base',
    '--surface': '--panel',
    '--surface-raised': '--panel-raised',
    '--text': '--ink',
    '--muted': '--muted',
    '--line': '--line',
    '--accent': '--cyan',
    '--accent-foreground': '--extension-theme-accent-text',
    '--brand': '--brand',
    '--brand-foreground': '--brand-foreground',
    '--shadow': '--shadow-color',
    '--selection': '--extension-theme-selection',
    '--focus': '--extension-theme-focus',
    '--danger': '--extension-theme-danger',
    '--warning': '--extension-theme-warning',
    '--success': '--extension-theme-success',
    '--font-body': '--type-body',
    '--font-control': '--type-control',
    '--text-scale': '--text-scale',
    '--space-xs': '--space-xs',
    '--space-sm': '--space-sm',
    '--space-md': '--space-md',
    '--space-lg': '--space-lg',
    '--radius-control': '--radius-control',
    '--radius-panel': '--radius-panel',
    '--control-height': '--control-height',
    '--motion-feedback': '--motion-feedback',
    '--motion-panel': '--motion-panel'
  }
  return Object.fromEntries(
    Object.entries(aliases).flatMap(([key, property]) => {
      const radius = radii.get(key)
      const value = (radius && style.getPropertyValue(radius).trim()) || style.getPropertyValue(property).trim()
      return value && value.length <= 128 ? [[key, value]] : []
    })
  )
}

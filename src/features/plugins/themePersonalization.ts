import {createStore} from 'zustand/vanilla'
import type {ThemeControl, ThemeDocument} from '../../../packages/plugin-sdk/theme.mjs'
import {readThemePreferences, saveThemePreferences, themePreferenceSignal} from '../../services/themeStorage'
import type {Crop} from '../settings/themeImageCropModel'
import type {ThemeCandidate} from './theme'

export type Mode = 'light' | 'dark'
export type Orientation = 'portrait' | 'landscape'
type PhotoSlot = 'shared' | Mode
type ImageData = {bytes: ArrayBuffer; accent?: string; crops: Partial<Record<Orientation, Crop>>}
export type Photo = ImageData & {url: string}
export type NumericControl = Exclude<ThemeControl, 'accentFromImage'>
export const ranges = {
  opacity: ['图片不透明度', 100, '%'],
  blur: ['背景模糊', 64, 'px'],
  brightness: ['亮度', 200, '%'],
  saturation: ['饱和度', 200, '%'],
  panelOpacity: ['卡片不透明度', 100, '%'],
  chromeOpacity: ['导航栏不透明度', 100, '%']
} as const
export type Values = Partial<Record<NumericControl, number>> & {accentFromImage?: boolean}
export type Preferences = {values: Values; photos: Partial<Record<PhotoSlot, Photo>>}
export const center: Crop = {x: 0.5, y: 0.5, zoom: 1}

export function defaultsFor(doc: ThemeDocument, mode: Mode) {
  const background = {...doc.material?.background, ...doc.material?.[mode]?.background}
  return {opacity: 100, brightness: 100, blur: background.blur ?? 0, saturation: Math.round((background.saturation ?? 1) * 100), panelOpacity: 54, chromeOpacity: 60}
}

function within(n: unknown, max: number, min = 0): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
}
function restorePhoto(img?: ImageData): Photo | undefined {
  if (!(img?.bytes instanceof ArrayBuffer) || img.bytes.byteLength < 4 || img.bytes.byteLength > 24 * 1024 * 1024) return
  // Only restore the JPEG stream created by importThemeImage, never a
  // user-supplied URL, a mislabeled SVG, or a truncated blob.
  const bytes = new DataView(img.bytes)
  if (bytes.getUint16(0) !== 0xffd8 || bytes.getUint8(2) !== 0xff || bytes.getUint16(bytes.byteLength - 2) !== 0xffd9) return
  const crops: Photo['crops'] = {}
  for (const orientation of ['portrait', 'landscape'] as const) {
    const crop = img.crops?.[orientation]
    if (crop && within(crop.x, 1) && within(crop.y, 1) && within(crop.zoom, 4, 1)) crops[orientation] = {x: crop.x, y: crop.y, zoom: crop.zoom}
  }
  const accent = typeof img.accent === 'string' && /^#[0-9a-f]{6}$/i.test(img.accent) ? img.accent : undefined
  return {bytes: img.bytes, accent, crops, url: URL.createObjectURL(new Blob([img.bytes], {type: 'image/jpeg'}))}
}

export function restorePreferences(doc: ThemeDocument, input: unknown): Preferences {
  const raw = input as Partial<Preferences> | undefined
  const values: Values = {}
  const photos: Preferences['photos'] = {}
  for (const key of doc.customization?.controls ?? []) {
    const n = raw?.values?.[key]
    if (key === 'accentFromImage') {
      if (n === true) values[key] = true
    } else if (within(n, ranges[key][1])) values[key] = n
  }
  if (doc.customization?.background === 'user')
    for (const slot of ['shared', 'light', 'dark'] as const) {
      const photo = restorePhoto(raw?.photos?.[slot])
      if (photo) photos[slot] = photo
    }
  return {values, photos}
}

export function selectedPhoto(prefs: Preferences, mode: Mode) {
  return prefs.photos[mode] ?? prefs.photos.shared
}

type Settings = {
  owner: ThemeCandidate
  doc: ThemeDocument
  mode: Mode
  prefs: Preferences
  unavailable: boolean
  error?: string
  save: (prefs: Preferences) => void
  flush: () => void
}
export const activeCustomization = createStore<{current?: Settings}>(() => ({}))

function release(previous: Preferences, next?: Preferences) {
  const keep = Object.values(next?.photos ?? {}).map(photo => photo.url)
  for (const photo of Object.values(previous.photos)) if (!keep.includes(photo.url)) URL.revokeObjectURL(photo.url)
}

// This store is owned by the selected installation. No plugin RPC, paths or
// image data in appearance events. Ignore callbacks from unmounted editors.
export function createThemeEditor(redraw: () => void) {
  const loads = new WeakMap<ThemeCandidate, AbortSignal>()
  let installation: AbortSignal | undefined
  let storedPhotos: Preferences['photos'] | undefined
  let current: Settings | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let serial = 0
  function publish(next?: Settings) {
    current = next
    activeCustomization.setState({current})
  }
  function flush() {
    if (!timer || !current) return
    clearTimeout(timer)
    timer = undefined
    if (installation?.aborted) return
    const {owner, prefs, save} = current
    const rev = serial
    const photos = storedPhotos === prefs.photos ? undefined : Object.fromEntries(Object.entries(prefs.photos).map(([key, {bytes, crops, accent}]) => [key, {bytes, crops, accent}]))
    void saveThemePreferences(owner.plugin, owner.theme.id, {values: prefs.values, photos}).then(
      () => {
        if (current?.save === save && photos) storedPhotos = prefs.photos
        return undefined
      },
      () => {
        if (current?.save === save && serial === rev) publish({...current, error: '本次调整仅在当前会话生效，请检查本机存储空间。'})
      }
    )
  }
  function close() {
    if (!current) return
    flush()
    installation?.removeEventListener('abort', removed)
    installation = undefined
    storedPhotos = undefined
    release(current.prefs)
    publish()
    window.removeEventListener('pagehide', flush)
    document.removeEventListener('visibilitychange', flush)
  }
  function removed() {
    close()
    redraw()
  }
  function activate(owner: ThemeCandidate, doc: ThemeDocument, mode: Mode, raw: unknown, readFailed: boolean) {
    const signal = loads.get(owner) ?? themePreferenceSignal(owner.plugin)
    if (signal.aborted) return
    close()
    if (!doc.customization) return
    function save(prefs: Preferences) {
      if (current?.save !== save || readFailed || signal.aborted) return
      const old = current.prefs
      serial++
      publish({...current, prefs, error: undefined})
      redraw()
      release(old, prefs)
      clearTimeout(timer)
      timer = setTimeout(flush, 155)
    }
    const prefs = restorePreferences(doc, raw)
    storedPhotos = prefs.photos
    installation = signal
    signal.addEventListener('abort', removed)
    publish({owner, doc, mode, flush, unavailable: readFailed, prefs, save, error: readFailed ? '无法读取本机壁纸设置，请重新启用壁纸插件后重试。' : undefined})
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flush)
  }
  return {
    close,
    activate,
    async load(owner: ThemeCandidate) {
      loads.set(owner, themePreferenceSignal(owner.plugin))
      flush()
      return readThemePreferences(owner.plugin, owner.theme.id)
    },
    selection(owner: ThemeCandidate | undefined, mode: Mode) {
      if (!current) return
      if (owner !== current.owner) {
        close()
        return
      }
      if (current.mode !== mode) publish({...current, mode})
      return {prefs: current.prefs, serial, owner: current.owner, doc: current.doc}
    }
  }
}

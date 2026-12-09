import {readFile, readdir} from 'node:fs/promises'
import {join} from 'node:path'

/** Largest marketplace image accepted by the registry. */
export const MARKETPLACE_IMAGE_LIMIT = 3 * 1024 * 1024
/** Largest number of screenshots accepted by the registry. */
export const MARKETPLACE_SCREENSHOT_LIMIT = 8

const iconPattern = /^icon\.(?:png|jpe?g|webp)$/
const screenshotPattern = /^[a-z0-9][a-z0-9-]{0,63}\.(?:png|jpe?g|webp)$/
const pngSignature = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jpegSignature = Object.freeze([0xff, 0xd8, 0xff])

/** One marketplace image, ready to add to a registry submission. */
export interface MarketplaceAsset {
  /** File name inside `marketplace/`, for example `icon.png`. */
  name: string
  /** Registry-relative path stored in `plugin.json`, for example `assets/<id>/icon.png`. */
  url: string
  /** Repository path used in the submission, for example `plugins/assets/<id>/icon.png`. */
  path: string
  contents: Uint8Array
}

/** Icon and screenshots discovered for one plugin. */
export interface MarketplaceAssets {
  icon: MarketplaceAsset
  screenshots: MarketplaceAsset[]
}

type ImageFormat = 'jpeg' | 'png' | 'webp'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end))
}

function imageFormat(bytes: Uint8Array): ImageFormat | undefined {
  if (bytes.length >= pngSignature.length && pngSignature.every((byte, index) => bytes[index] === byte)) return 'png'
  if (bytes.length >= jpegSignature.length && jpegSignature.every((byte, index) => bytes[index] === byte)) return 'jpeg'
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp'
  return undefined
}

function compareNames(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function extensionFormat(name: string): ImageFormat | undefined {
  if (name.endsWith('.png')) return 'png'
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpeg'
  if (name.endsWith('.webp')) return 'webp'
  return undefined
}

async function listFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, {withFileTypes: true})
    return entries
      .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort(compareNames)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function readAsset(directory: string, id: string, name: string): Promise<MarketplaceAsset> {
  const contents = await readFile(join(directory, name))
  check(contents.length <= MARKETPLACE_IMAGE_LIMIT, `Marketplace image exceeds 3 MiB: ${name}`)
  check(imageFormat(contents) === extensionFormat(name), `Marketplace image format does not match its name: ${name}`)
  const url = `assets/${id}/${name}`
  return {name, url, path: `plugins/${url}`, contents}
}

/**
 * Discover and validate the marketplace images of a plugin project.
 *
 * The project stores its icon as `marketplace/icon.{png,jpg,jpeg,webp}` and up
 * to eight screenshots under `marketplace/screenshots/`. Images never enter the
 * `.bmplugin` archive; the returned files are submitted to the registry as
 * binary files next to `plugin.json`.
 */
export async function validateMarketplaceAssets(directory: string, id: string): Promise<MarketplaceAssets> {
  const root = join(directory, 'marketplace')
  const files = await listFiles(root)
  const icons = files.filter(name => iconPattern.test(name))
  check(icons.length === 1, 'Marketplace must contain exactly one icon.png, icon.jpg, icon.jpeg or icon.webp')
  const icon = await readAsset(root, id, icons[0])

  const screenshotNames = await listFiles(join(root, 'screenshots'))
  check(screenshotNames.length <= MARKETPLACE_SCREENSHOT_LIMIT, 'Marketplace supports at most 8 screenshots')
  const screenshots: MarketplaceAsset[] = []
  for (const name of screenshotNames) {
    check(screenshotPattern.test(name), `Invalid screenshot file name: ${name}`)
    screenshots.push(await readAsset(join(root, 'screenshots'), id, name))
  }
  return {icon, screenshots}
}

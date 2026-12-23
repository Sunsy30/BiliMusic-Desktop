import {constants} from 'node:fs'
import {lstat, open, realpath} from 'node:fs/promises'
import {dirname, resolve, sep} from 'node:path'
import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {LIMITS} from '../dist/archive.js'
import {contract} from '../dist/sdk-source.js'
import {assertFragmentInteractions} from './fragment-interactions.mjs'
import {enhanceVisualReferenceError} from './visual-reference-diagnostics.mjs'

export const VISUAL_CATEGORIES = ['effects', 'widgets', 'layouts', 'presets'] as const
export type VisualCategory = (typeof VISUAL_CATEGORIES)[number]

export interface VisualContribution {
  category: VisualCategory
  id: string
  title: string
  entry: string
  reference: string
}

export interface ValidateVisualDocumentInput {
  manifest: PluginManifest
  category: VisualCategory
  document: unknown
  documents: ReadonlyMap<string, unknown>
  expanded?: boolean
  source?: string
}

export function normalizePackageEntry(entry: string): string {
  return entry.replaceAll('\\', '/')
}

export function listVisualContributions(manifest: PluginManifest): VisualContribution[] {
  const list: VisualContribution[] = []
  for (const category of VISUAL_CATEGORIES) {
    for (const item of manifest.contributes?.[category] ?? []) {
      list.push({
        category,
        id: item.id,
        title: item.title,
        entry: normalizePackageEntry(item.entry),
        reference: `${manifest.id}/${category}/${item.id}`
      })
    }
  }
  return list
}

export function resolveSafePackagePath(root: string, entry: string): string | undefined {
  const normalized = normalizePackageEntry(entry)
  if (!contract.isPackagePath(normalized)) return undefined
  const base = resolve(root)
  const target = resolve(base, normalized)
  return target.startsWith(`${base}${sep}`) ? target : undefined
}

async function assertRealParentInsideRoot(root: string, target: string, entry: string): Promise<void> {
  let realRoot: string
  let realParent: string
  try {
    realRoot = await realpath(root)
    realParent = await realpath(dirname(target))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Invalid contribution path: ${entry}`)
  }
}

export async function readSafePackageFile(root: string, entry: string): Promise<string | undefined> {
  const target = resolveSafePackagePath(root, entry)
  if (!target) throw new Error(`Invalid contribution path: ${entry}`)
  await assertRealParentInsideRoot(root, target, entry)
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    if (code === 'ELOOP') throw new Error(`Invalid contribution path: ${entry}`)
    throw error
  }
  try {
    const stat = await file.stat({bigint: true})
    const lentry = await lstat(target, {bigint: true})
    if (!stat.isFile() || !lentry.isFile() || stat.dev !== lentry.dev || stat.ino !== lentry.ino || stat.size > LIMITS.expanded) {
      throw new Error(`Invalid contribution path: ${entry}`)
    }
    return await file.readFile({encoding: 'utf8'})
  } finally {
    await file.close()
  }
}

export function validateResolvedVisualDocument(input: ValidateVisualDocumentInput): void {
  try {
    contract.validateVisualDocument(input.manifest, input.category, input.document, {documents: input.documents})
  } catch (error) {
    throw enhanceVisualReferenceError(error, {
      category: input.category,
      source: input.source,
      document: input.document,
      documents: input.documents
    })
  }
  if (input.category === 'layouts' && input.expanded) {
    assertFragmentInteractions(input.document, {
      documents: input.documents,
      source: input.source,
      pluginId: input.manifest.id
    })
  }
}

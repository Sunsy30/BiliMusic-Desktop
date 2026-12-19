import type {PluginManifest} from '@bilimusic/plugin-sdk'
import type {BudgetHint, BudgetMeasurement, VisualBudgetReport} from '@bilimusic/plugin-sdk/authoring'
import {authoring, limits} from './sdk-source.js'

const visualCategories = ['layouts', 'widgets', 'effects', 'presets'] as const
type VisualCategory = (typeof visualCategories)[number]
const hintRatio = 0.8

function measurement(used: number, limit: number): BudgetMeasurement {
  let ratio = 0
  if (limit <= 0) ratio = used > 0 ? Infinity : 0
  else ratio = used / limit
  return {used, limit, ratio, remaining: Math.max(0, limit - used)}
}

function hint(...args: [code: string, path: string, label: string, value: BudgetMeasurement]): BudgetHint | undefined {
  const [code, path, label, value] = args
  if (value.ratio < hintRatio && value.used <= value.limit) return undefined
  const over = value.used > value.limit
  const prefix = over ? '超出' : '接近'
  return {
    severity: over ? 'error' : 'warning',
    code,
    path,
    label,
    ...value,
    message: `${prefix}预算：${label} ${value.used}/${value.limit}（${Math.round(value.ratio * 100)}%）`
  }
}

export type VisualBudgetEntry = {
  entry: string
  category: VisualCategory
  report: VisualBudgetReport
}

export type PluginBudgetInput = {
  manifest: PluginManifest
  files: ReadonlyMap<string, Uint8Array>
  archiveBytes?: number
}

export type PluginBudgetReport = {
  metrics: Record<string, BudgetMeasurement>
  visual: VisualBudgetEntry[]
  hints: BudgetHint[]
}

function byteLength(value: Uint8Array | undefined): number {
  return value?.byteLength ?? 0
}

function entryNames(manifest: PluginManifest): Set<string> {
  const names = new Set<string>()
  if (manifest.entry) names.add(manifest.entry)
  for (const view of manifest.contributes?.views ?? []) if (view.renderer === 'standard') names.add(view.uiEntry)
  return names
}

function packageMetrics(input: PluginBudgetInput): Record<string, BudgetMeasurement> {
  const {manifest, files, archiveBytes} = input
  let expanded = 0
  for (const value of files.values()) expanded += value.byteLength
  let entrySource = 0
  for (const name of entryNames(manifest)) entrySource = Math.max(entrySource, byteLength(files.get(name)))
  return {
    expandedBytes: measurement(expanded, limits.PACKAGE_LIMITS.expandedBytes),
    ...(archiveBytes === undefined ? {} : {archiveBytes: measurement(archiveBytes, limits.PACKAGE_LIMITS.archiveBytes)}),
    files: measurement(files.size, limits.PACKAGE_LIMITS.fileCount),
    manifestBytes: measurement(byteLength(files.get('manifest.json')), limits.PACKAGE_LIMITS.manifestBytes),
    entrySource: measurement(entrySource, limits.RUNTIME_LIMITS.entrySourceBytes)
  }
}

function addVisualEntries(...args: [manifest: PluginManifest, files: ReadonlyMap<string, Uint8Array>, visual: VisualBudgetEntry[], hints: BudgetHint[]]): void {
  const [manifest, files, visual, hints] = args
  for (const category of visualCategories) {
    for (const contribution of manifest.contributes?.[category] ?? []) {
      const bytes = files.get(contribution.entry)
      if (!bytes) continue
      let document: unknown
      try {
        document = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        continue
      }
      let report: VisualBudgetReport
      try {
        report = authoring.analyzeVisualBudget(document, category)
      } catch {
        continue
      }
      visual.push({entry: contribution.entry, category, report})
      for (const item of report.hints) hints.push({...item, path: `${contribution.entry}.${item.path.split('.').at(-1) ?? item.path}`})
    }
  }
}

/** Analyze package and visual-document headroom using the SDK's authoring rules. */
export function analyzePluginBudget(input: PluginBudgetInput): PluginBudgetReport {
  const metrics = packageMetrics(input)
  const labels: Record<string, string> = {
    archiveBytes: '包体积',
    expandedBytes: '解压总量',
    files: '文件数',
    manifestBytes: '清单大小',
    entrySource: '入口源码'
  }
  const hints: BudgetHint[] = []
  for (const [name, value] of Object.entries(metrics)) {
    const item = hint(`package.${name}`, name, labels[name] ?? name, value)
    if (item) hints.push(item)
  }
  const visual: VisualBudgetEntry[] = []
  addVisualEntries(input.manifest, input.files, visual, hints)
  hints.sort((left, right) => right.ratio - left.ratio || left.path.localeCompare(right.path))
  return {metrics, visual, hints}
}

/** Format budget hints for CLI stderr output without hiding machine-readable stdout. */
export function formatBudgetHints(hints: readonly BudgetHint[]): string[] {
  return hints.map(item => `${item.severity === 'error' ? '预算超限' : '预算提示'} ${item.path}：${item.message}`)
}

import {memorySnapshot, resetMemoryPeaks as resetMemoryPeakValues, type MemorySnapshot} from '../shared/memoryBudget'
import {clearOperationTimelines, localOperationTimeline, operationTimelineEnabled, operationTimelineSnapshot, setOperationTimelineEnabled, type TimelineSummary} from './operationTimeline'

type TimelineConsole = {
  enable(): boolean
  disable(): boolean
  enabled(): boolean
  clear(): void
  local(id?: string): TimelineSummary[]
  snapshot(id?: string): Promise<TimelineSummary[]>
  memory(): MemorySnapshot
  resetMemoryPeaks(): MemorySnapshot
  help(): string
}

declare global {
  interface Window {
    __bilimusicTimeline?: TimelineConsole
  }
}

export function installOperationTimelineConsole() {
  if (!import.meta.env.DEV) return () => undefined
  const api: TimelineConsole = {
    enable() {
      const next = setOperationTimelineEnabled(true)
      if (next) resetMemoryPeakValues()
      return next
    },
    disable() {
      const next = setOperationTimelineEnabled(false)
      resetMemoryPeakValues()
      return next
    },
    enabled() {
      return operationTimelineEnabled()
    },
    clear() {
      clearOperationTimelines()
      resetMemoryPeakValues()
    },
    local(id) {
      return localOperationTimeline(id)
    },
    snapshot(id) {
      return operationTimelineSnapshot(id)
    },
    memory() {
      return memorySnapshot()
    },
    resetMemoryPeaks() {
      resetMemoryPeakValues()
      return memorySnapshot()
    },
    help() {
      const usage = [
        'window.__bilimusicTimeline:',
        '  enable()           显式开启开发态采样（正式版不可开启）',
        '  disable()          关闭采样并清空本机时间线',
        '  enabled()          查看是否已开启',
        '  clear()            清空本机与原生时间线',
        '  local(id?)         查看当前网页进程记录的时间线',
        '  snapshot(id?)      合并网页与原生事件并按事件去重后查看时间线',
        '  memory()           查看解码图、页面与绘制内存的当前持有量和峰值（字节）',
        '  resetMemoryPeaks() 以当前持有量重置三类内存峰值'
      ].join('\n')
      console.info(usage)
      return usage
    }
  }
  window.__bilimusicTimeline = api
  return () => {
    if (window.__bilimusicTimeline === api) delete window.__bilimusicTimeline
  }
}

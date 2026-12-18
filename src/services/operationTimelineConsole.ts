import {clearOperationTimelines, localOperationTimeline, operationTimelineEnabled, operationTimelineSnapshot, setOperationTimelineEnabled, type TimelineSummary} from './operationTimeline'

type TimelineConsole = {
  enable(): boolean
  disable(): boolean
  enabled(): boolean
  clear(): void
  local(id?: string): TimelineSummary[]
  snapshot(id?: string): Promise<TimelineSummary[]>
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
      return setOperationTimelineEnabled(true)
    },
    disable() {
      return setOperationTimelineEnabled(false)
    },
    enabled() {
      return operationTimelineEnabled()
    },
    clear() {
      clearOperationTimelines()
    },
    local(id) {
      return localOperationTimeline(id)
    },
    snapshot(id) {
      return operationTimelineSnapshot(id)
    },
    help() {
      const usage = [
        'window.__bilimusicTimeline:',
        '  enable()           显式开启开发态采样（正式版不可开启）',
        '  disable()          关闭采样并清空本机时间线',
        '  enabled()          查看是否已开启',
        '  clear()            清空本机与原生时间线',
        '  local(id?)         查看当前网页进程记录的时间线',
        '  snapshot(id?)      合并网页与原生事件并按事件去重后查看时间线'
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

import {limits} from './registry.mjs'

/**
 * 标准页 DOM 到协议树的增量变更描述；`kind` 决定使用 `node`、`parent`、`index`、`value`、`event` 与 `action` 中的哪些字段。
 */
export type Change = {
  kind: 'create' | 'update' | 'text' | 'move' | 'insert' | 'remove' | 'listen' | 'unlisten'
  node: number
  parent?: number
  index?: number
  value?: unknown
  event?: string
  action?: string
}

type Frame = {changes: Change[]; full: boolean}
type Batch = {page: string; baseRevision: string; sequence: number; revision: string; changes: Change[]}
type Current = {batch: Batch; full: boolean; last: boolean}

const encoder = new TextEncoder()
/**
 * 创建单页的标准页传输通道，同一时间只保留一个待确认帧，关闭或重同步可中断任意传输。
 *
 * 负责帧分片、确认、重同步与字节上限检查。
 *
 * @param page 所属标准页实例标识，用于批次载荷。
 * @returns 包含待确认状态、当前修订号及 clear、reset、ack、send 方法的传输控制器。
 */
export function transfer(page: string) {
  let sequence = 0
  let revision = '0'
  let frames: Frame[] = []
  let current: Current | undefined
  function take(): Current | Record<string, never> {
    if (!frames.length) {
      current = undefined
      return {}
    }
    const {changes, full} = frames.shift()!
    const batch = {page, baseRevision: revision, sequence: ++sequence, revision: String(sequence), changes}
    current = {batch, full, last: frames.length === 0}
    if (encoder.encode(JSON.stringify(current)).length > limits.batchBytes) throw new RangeError('Batch too large')
    return current
  }
  function clear() {
    frames = []
    current = undefined
  }
  return {
    get pending() {
      return Boolean(current)
    },
    get revision() {
      return revision
    },
    clear,
    reset(message: {sequence: number; revision: string}) {
      clear()
      sequence = message.sequence
      revision = message.revision
    },
    ack(message: {sequence: number; revision: string}) {
      if (!current || message.sequence !== sequence || message.revision !== current.batch.revision) throw new Error('Invalid acknowledgement')
      revision = current.batch.revision
      return take()
    },
    send(changes: Change[], full: boolean): Current | Record<string, never> {
      let part: Change[] = []
      const budget = limits.batchBytes - 512 - encoder.encode(JSON.stringify([page, revision])).length
      let size = 0
      for (const change of changes) {
        const length = encoder.encode(JSON.stringify(change)).length + 1
        if (length > budget) throw new RangeError('Change too large')
        if (size + length > budget || part.length === limits.nodes) {
          frames.push({changes: part, full})
          part = []
          size = 0
        }
        part.push(change)
        size += length
      }
      if (part.length) frames.push({changes: part, full})
      return take()
    }
  }
}

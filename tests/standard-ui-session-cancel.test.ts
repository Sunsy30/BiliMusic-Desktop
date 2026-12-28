import {build} from 'esbuild'
import {describe, expect, it} from 'vitest'

const {outputFiles} = await build({
  stdin: {contents: "export * from './standardTree'; export * from './standardSession'", resolveDir: 'src/features/plugins'},
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false
})
const {StandardTree, StandardSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

type Change = Record<string, unknown>
type BatchPacket = {
  full: boolean
  last: boolean
  batch: {page: string; sequence: number; revision: string; baseRevision: string; changes: Change[]}
}
type Reply = {kind: string; page: string; sequence: number; revision: string}

function buttonNode(node: number, props: Record<string, unknown> = {}, events: string[] = ['press'], parent = 1): Change[] {
  return [{kind: 'create', node, value: {component: 'Button', props: {label: 'Run', ...props}}}, {kind: 'insert', node, parent, index: 0}, ...events.map(event => ({kind: 'listen', node, event, action: `${node}-${event}`}))]
}
function initialChanges(): Change[] {
  return [
    {kind: 'create', node: 1, value: {component: 'Stack', props: {}}},
    {kind: 'insert', node: 1, parent: 0, index: 0},
    ...buttonNode(2, {cancellable: true, cancelLabel: '停止', sourceEntryId: 'entry-a'}, ['press', 'cancel']),
    {kind: 'create', node: 3, value: {component: 'Text', props: {value: 'idle'}}},
    {kind: 'insert', node: 3, parent: 1, index: 1}
  ]
}

function makeTransport(onMessage?: (message: Record<string, unknown>, state: {sequence: number; revision: string}) => unknown) {
  const sent: Record<string, unknown>[] = []
  const state = {sequence: 0, revision: '0'}
  async function send(message: Record<string, unknown>) {
    sent.push(structuredClone(message))
    if (onMessage) {
      const custom = onMessage(message, state)
      if (custom !== undefined) return custom
    }
    if (message.kind === 'ack') {
      state.sequence = message.sequence as number
      state.revision = message.revision as string
      return {}
    }
    if (message.kind === 'resync') {
      state.sequence = message.sequence as number
      state.revision = message.revision as string
    }
    const sequence = state.sequence + 1
    const revision = String(sequence)
    let changes: Change[] = []
    if (message.kind === 'open') changes = initialChanges()
    else if (message.kind === 'state') changes = [{kind: 'text', node: 3, value: String(message.value)}]
    const packet: BatchPacket = {
      full: message.kind === 'resync',
      last: true,
      batch: {page: 'p', sequence, revision, baseRevision: state.revision, changes}
    }
    state.sequence = sequence
    state.revision = revision
    return packet
  }
  return {send, sent, state}
}

describe('standard UI session recovery, revision and cancel', () => {
  it('recovers an interrupted event by resync and re-resolves the action against the recovered revision', async () => {
    let dropEvent = true
    const transport = makeTransport((message, state) => {
      if (message.kind === 'event' && dropEvent) {
        dropEvent = false
        state.sequence = state.sequence + 1
        state.revision = String(state.sequence)
        // Simulate a transport interruption without a response batch.
        return undefined
      }
      if (message.kind === 'resync') {
        return {
          full: true,
          last: true,
          batch: {
            page: 'p',
            sequence: (message.sequence as number) + 1,
            revision: 'r-recovered',
            baseRevision: message.revision,
            changes: [{kind: 'create', node: 1, value: {component: 'Stack', props: {}}}, {kind: 'insert', node: 1, parent: 0, index: 0}, ...buttonNode(2, {cancellable: true, sourceEntryId: 'entry-a'}, ['press', 'cancel'])]
          }
        }
      }
      return undefined
    })
    const session = new StandardSession(
      'p',
      () => true,
      transport.send,
      () => {}
    )
    await session.open('start')
    const interrupted = session.event(2, 'press', undefined, 'entry-a', 'actionToken1234567890')
    expect(await interrupted).toBeUndefined()
    // The next event must first recover and then use the recovered revision.
    const pending = session.event(2, 'press', undefined, 'entry-a', 'actionToken1234567890')
    await Promise.resolve()
    await session.close().catch(() => undefined)
    // session closed before the second event settled; the queue rejects stale work.
    await expect(pending).rejects.toMatchObject({code: 'stale_context'})
    const resync = transport.sent.find(message => message.kind === 'resync')
    expect(resync).toBeTruthy()
    expect(resync?.page).toBe('p')
  })

  it('sends recovered revision after resync and never consumes the stale tree action early', async () => {
    const transport = makeTransport((message, state) => {
      if (message.kind === 'event' && message.action === '2-press' && message.revision === '1') {
        // first event response is malformed, causing resync
        state.sequence = state.sequence + 1
        state.revision = '2'
        return {batch: {page: 'p', sequence: 99, revision: 'bad', baseRevision: '1', changes: []}, full: false, last: true}
      }
      if (message.kind === 'resync') {
        return {
          full: true,
          last: true,
          batch: {
            page: 'p',
            sequence: (message.sequence as number) + 1,
            revision: 'recovered-rev',
            baseRevision: message.revision,
            changes: initialChanges()
          }
        }
      }
      if (message.kind === 'event') return {result: 'ok'}
      return undefined
    })
    const session = new StandardSession(
      'p',
      () => true,
      transport.send,
      () => {}
    )
    await session.open('start')
    const generationBefore = session.tree.currentRevision
    await session.event(2, 'press', undefined, 'entry-a', 'actionToken1234567890')
    const resync = transport.sent.find(message => message.kind === 'resync')
    expect(resync).toBeTruthy()
    expect(resync?.revision).toBe(generationBefore)
    expect(session.tree.currentRevision).toBe('recovered-rev')
    const result = await session.event(2, 'press', undefined, 'entry-a', 'actionToken1234567890')
    expect(result).toBe('ok')
    const events = transport.sent.filter(message => message.kind === 'event')
    expect(events.at(-1)).toMatchObject({revision: 'recovered-rev', action: '2-press', entry: 'entry-a', actionToken: 'actionToken1234567890'})
  })

  it('recovers before cancel and sends the recovered revision, node and entry', async () => {
    const transport = makeTransport((message, state) => {
      if (message.kind === 'event') {
        state.sequence = state.sequence + 1
        state.revision = '5'
        return undefined
      }
      if (message.kind === 'resync') {
        return {
          full: true,
          last: true,
          batch: {
            page: 'p',
            sequence: (message.sequence as number) + 1,
            revision: '9',
            baseRevision: message.revision,
            changes: [{kind: 'create', node: 1, value: {component: 'Stack', props: {}}}, {kind: 'insert', node: 1, parent: 0, index: 0}, ...buttonNode(7, {cancellable: true, sourceEntryId: 'entry-a'}, ['press', 'cancel'])]
          }
        }
      }
      if (message.kind === 'cancel') return {}
      return undefined
    })
    const session = new StandardSession(
      'p',
      () => true,
      transport.send,
      () => {}
    )
    session.setCancelResolver(() => {
      const anchor = session.tree.resolveCancelAnchor(2, 'press', 'entry-a')
      return anchor ?? undefined
    })
    await session.open('start')
    await session.event(2, 'press', undefined, 'entry-a', 'actionToken1234567890')
    const canceled = await session.cancel('actionToken1234567890')
    expect(canceled).toBeUndefined()
    const cancel = transport.sent.find(message => message.kind === 'cancel')
    expect(cancel).toMatchObject({kind: 'cancel', revision: '9', node: 7, entry: 'entry-a', actionToken: 'actionToken1234567890'})
  })

  it('queues cancel even when four user intents are pending and keeps render dirty', async () => {
    const blockers: (() => void)[] = []
    const calls: Record<string, unknown>[] = []
    const transport = makeTransport()
    const session = new StandardSession(
      'p',
      () => true,
      async (message: Record<string, unknown>) => {
        calls.push(structuredClone(message))
        if (message.kind === 'state') {
          await new Promise<void>(resolve => blockers.push(resolve))
          return {result: 'state-ok'}
        }
        if (message.kind === 'cancel') return {result: 'cancel-ok'}
        if (message.kind === 'render') return {result: 'render-ok'}
        return transport.send(message)
      },
      () => {}
    )
    session.setCancelResolver(() => ({node: 2, entry: 'entry-a'}))
    await session.open('start')
    const updates = [session.update('a'), session.update('b'), session.update('c'), session.update('d')]
    await expect(session.update('e')).rejects.toMatchObject({code: 'busy'})
    const cancel = session.cancel('actionToken1234567890')
    const render = session.render()
    expect(session.render()).toBe(render)
    for (let remaining = 4; remaining > 0; remaining--) {
      while (!blockers.length) await Promise.resolve()
      blockers.shift()!()
    }
    await Promise.all(updates)
    expect(await cancel).toBe('cancel-ok')
    expect(await render).toBe('render-ok')
    expect(calls.filter(message => message.kind === 'cancel')).toHaveLength(1)
    expect(calls.filter(message => message.kind === 'render')).toHaveLength(1)
    await session.close().catch(() => undefined)
  })

  it('rejects cancel labels, cancel fields on other components and cancel listeners', () => {
    const tree = new StandardTree('p', () => true)
    const open = (changes: Change[]): BatchPacket => ({
      full: true,
      last: true,
      batch: {page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes}
    })
    const base: Change[] = [
      {kind: 'create', node: 1, value: {component: 'Stack', props: {}}},
      {kind: 'insert', node: 1, parent: 0, index: 0}
    ]
    const invalid = ['', '   ', '\u0000', 'a\u0007b', 'a\u2028b', 'a\u200bb', '\ud800', 'a\udc00b', '\u200d', ' \t ']
    for (const label of invalid) {
      const result = tree.receive(open([...base, ...buttonNode(2, {cancelLabel: label})]))
      expect(result.kind).toBe('resync')
      expect(tree.size).toBe(0)
      tree.retry()
    }
    for (const label of ['取消', ' 取消 ', 'x'.repeat(64), '👨‍👩‍👧‍👦 停止', '停\u200d']) {
      const validTree = new StandardTree('p', () => true)
      expect(validTree.receive(open([...base, ...buttonNode(2, {cancellable: true, cancelLabel: label})])).kind).toBe('ack')
      expect(validTree.model(2)?.props.cancelLabel).toBe(label)
    }
    expect(tree.receive(open([...base, {kind: 'create', node: 2, value: {component: 'Progress', props: {cancellable: true}}}])).kind).toBe('resync')
    tree.retry()
    expect(tree.receive({full: false, last: true, batch: {page: 'p', sequence: 2, revision: '2', baseRevision: '1', changes: [{kind: 'listen', node: 2, event: 'cancel', action: '2-cancel'}]}}).kind).toBe('resync')
    // cancellable false still validates cancelLabel.
    const invalidTree = new StandardTree('p', () => true)
    expect(invalidTree.receive(open([...base, ...buttonNode(2, {cancellable: false, cancelLabel: ''})])).kind).toBe('resync')
    // Cancel listener allowed on Button, rejected as regular action.
    const validTree = new StandardTree('p', () => true)
    expect(validTree.receive(open([...base, ...buttonNode(2, {cancellable: true}, ['press', 'cancel'])])).kind).toBe('ack')
    expect(validTree.canAction(2, 'cancel', undefined)).toBe(false)
    expect(() => validTree.action(2, 'cancel')).toThrow()
  })

  it('resolves cancel anchors by node, unique entry rebinding, and hides ambiguous anchors', () => {
    const tree = new StandardTree('p', () => true)
    const changes: Change[] = [{kind: 'create', node: 1, value: {component: 'Stack', props: {}}}, {kind: 'insert', node: 1, parent: 0, index: 0}, ...buttonNode(2, {cancellable: true, sourceEntryId: 'entry-a'}, ['press', 'cancel']), ...buttonNode(3, {cancellable: true, sourceEntryId: 'entry-b'}, ['press', 'cancel'])]
    expect(tree.receive({full: true, last: true, batch: {page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes}}).kind).toBe('ack')
    expect(tree.resolveCancelAnchor(2, 'press', 'entry-a')).toEqual({node: 2, entry: 'entry-a'})
    expect(tree.resolveCancelAnchor(2, 'press', 'entry-c')).toBeNull()
    expect(tree.resolveCancelAnchor(2, 'press', 'entry-b')).toEqual({node: 3, entry: 'entry-b'})
    // Rebind unique entry after old node is replaced by a new node.
    const patch = (sequence: number, nextChanges: Change[]): Reply => tree.receive({full: false, last: true, batch: {page: 'p', sequence, revision: String(sequence), baseRevision: String(sequence - 1), changes: nextChanges}})
    expect(patch(2, [{kind: 'remove', node: 2}, ...buttonNode(4, {cancellable: true, sourceEntryId: 'entry-a'}, ['press', 'cancel'])]).kind).toBe('ack')
    expect(tree.resolveCancelAnchor(2, 'press', 'entry-a')).toEqual({node: 4, entry: 'entry-a'})
    // Two candidates for entry-a become ambiguous.
    expect(patch(3, [...buttonNode(5, {cancellable: true, sourceEntryId: 'entry-a'}, ['press', 'cancel'])]).kind).toBe('ack')
    expect(tree.resolveCancelAnchor(4, 'press', 'entry-a')).toEqual({node: 4, entry: 'entry-a'})
    expect(tree.resolveCancelAnchor(2, 'press', 'entry-a')).toBeNull()
    // Turning off cancellable hides the original node.
    expect(patch(4, [{kind: 'update', node: 3, value: {component: 'Button', props: {label: 'Run', sourceEntryId: 'entry-b', cancellable: false}}}]).kind).toBe('ack')
    expect(tree.resolveCancelAnchor(3, 'press', 'entry-b')).toBeNull()
  })
})

import {expect, test, vi} from 'vitest'
import type {InstalledExtension} from '../src/features/plugins/host'
import type {Json} from '../packages/plugin-sdk/sdk.mjs'

type HostDispatch = (plugin: string, kind: 'extension', payload: Record<string, unknown>, callContext?: unknown) => Promise<unknown>

const hostState = vi.hoisted(() => ({
  extensions: [] as unknown[],
  expectedRegistration: '$initial' as string | undefined | null,
  resolverArgs: [] as unknown[][],
  rawContexts: [] as unknown[],
  dispatch: undefined as HostDispatch | undefined
}))

vi.mock('../src/features/plugins/host', () => ({
  useDesktopExtensions: {
    getState: () => ({extensions: hostState.extensions}),
    subscribe: () => () => {}
  },
  dispatchProviderExtension: (...args: Parameters<HostDispatch>) => hostState.dispatch?.(...args) ?? Promise.resolve([]),
  providerExpectedRegistration: (...args: unknown[]) => {
    hostState.resolverArgs.push(args)
    return hostState.expectedRegistration
  }
}))

vi.mock('../src/features/plugins/workspace', () => ({
  providesContract: (grants: {name: string; scope?: {contracts?: string[]}}[], contract: string) => grants.some(grant => grant.name === 'extensions.provide' && (!grant.scope || grant.scope.contracts?.includes(contract)))
}))

import {createCallContext} from '../src/features/plugins/callContext'
import {createExtensionInvoker} from '../src/features/plugins/hostDispatch'
import {createLyricProviderRegistry, searchPluginLyrics} from '../src/features/plugins/lyricProviders'
import {createSdk} from '../packages/plugin-sdk/sdk.mjs'

const providerDescriptor = {id: 'search', contract: 'catalog.lyrics-search', version: 1}
const extension = {
  manifest: {
    id: 'demo.lyrics',
    version: '1.0.0',
    hostApiVersion: 2,
    contributes: {providers: [{...providerDescriptor, title: 'Demo'}]}
  },
  digest: 'digest-1',
  grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
} as unknown as InstalledExtension

const lyricResult = [{id: 7, title: '红豆', artist: '王菲', album: '唱游', durationMs: 243456, synced: '[00:01]红豆'}]

function deferred<T = void>() {
  let settle!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(resolve => {
    settle = resolve
  })
  return {promise, resolve: settle}
}

function request() {
  return {
    title: '红豆',
    artist: '王菲',
    durationSeconds: 243,
    forceRefresh: true,
    resolvedQuery: false,
    signal: new AbortController().signal,
    accountEpoch: 1
  }
}

function makeHarness() {
  const runtime = createSdk({
    request() {},
    register(_kind, _id, descriptor) {
      const token = (descriptor as {callbackToken?: string})?.callbackToken
      hostState.expectedRegistration = token ?? '$initial'
      return () => {
        hostState.expectedRegistration = null
      }
    }
  })
  const seenContexts: unknown[] = []
  const seenPayloads: Record<string, unknown>[] = []
  let holdBeforeDispatch: (() => Promise<void>) | undefined
  const wireState: {invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>} = {
    async invoke(command, args) {
      if (command !== 'extension_dispatch') return undefined
      seenContexts.push(args?.callContext)
      seenPayloads.push({...((args?.payload as Record<string, unknown>) ?? {})})
      // Mirrors Rust apply_provider_registration: the wire call context is the only
      // trusted source for the internal $registration marker.
      const expected = (args?.callContext as {registrationId?: string} | undefined)?.registrationId
      const payload = {...(args?.payload as Record<string, unknown>)}
      if (typeof expected === 'string') payload.$registration = expected
      else delete payload.$registration
      if (holdBeforeDispatch) await holdBeforeDispatch()
      return runtime.dispatch(args?.kind as 'extension', payload as Json)
    }
  }
  const invoker = createExtensionInvoker((command, args) => wireState.invoke(command, args) as never)
  const dispatch: HostDispatch = (plugin, kind, payload, callContext) => {
    hostState.rawContexts.push(callContext)
    return invoker(plugin, kind, payload, undefined, callContext as never)
  }
  hostState.dispatch = dispatch
  const registry = createLyricProviderRegistry(dispatch, () => 1)
  return {
    runtime,
    registry,
    seenContexts,
    seenPayloads,
    holdNext() {
      const started = deferred()
      const release = deferred()
      holdBeforeDispatch = async () => {
        started.resolve()
        await release.promise
      }
      return {
        started: started.promise,
        release() {
          holdBeforeDispatch = undefined
          release.resolve()
        }
      }
    }
  }
}

function resolveProvider(registry: ReturnType<typeof makeHarness>['registry']) {
  const [provider] = registry.sync([extension])
  const lookup = registry.resolve({kind: 'plugin', key: provider.key, plugin: provider.plugin, providerId: provider.id, title: provider.title, registrationId: provider.registrationId})
  if (lookup.status !== 'ready') throw new Error('provider unavailable')
  return {adapter: lookup.provider, declaration: provider}
}

function resetHost() {
  hostState.extensions = [extension]
  hostState.expectedRegistration = '$initial'
  hostState.resolverArgs = []
  hostState.rawContexts = []
  hostState.dispatch = undefined
}

test('normal plugin lyric searches bind the active callback registration', async () => {
  resetHost()
  const h = makeHarness()
  let deliveries = 0
  h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    deliveries += 1
    return lyricResult
  })
  const {adapter, declaration} = resolveProvider(h.registry)
  const result = await adapter.search(request())
  expect(result.candidates).toHaveLength(1)
  expect(deliveries).toBe(1)
  expect((hostState.rawContexts[0] as {expectedRegistration?: string}).expectedRegistration).toBe(hostState.expectedRegistration)
  expect((h.seenContexts[0] as {registrationId?: string}).registrationId).toBe(hostState.expectedRegistration)
  expect(h.seenPayloads[0]?.$registration).toBe(hostState.expectedRegistration)

  const mapped = await searchPluginLyrics(declaration, '  红豆  ', ' 王菲 ', 243.456)
  expect(mapped).toHaveLength(1)
  expect(deliveries).toBe(2)
  expect((hostState.rawContexts[1] as {expectedRegistration?: string}).expectedRegistration).toBe(hostState.expectedRegistration)
  expect((h.seenContexts[1] as {registrationId?: string}).registrationId).toBe(hostState.expectedRegistration)
  expect(h.seenPayloads[1]?.$registration).toBe(hostState.expectedRegistration)
  expect(hostState.resolverArgs).toEqual([
    ['demo.lyrics', 'search', 'catalog.lyrics-search', 1],
    ['demo.lyrics', 'search', 'catalog.lyrics-search', 1]
  ])
})

test('searchPluginLyrics applies the live registration identity over a supplied call context', async () => {
  resetHost()
  const h = makeHarness()
  let deliveries = 0
  h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    deliveries += 1
    return lyricResult
  })
  const {declaration} = resolveProvider(h.registry)
  const supplied = createCallContext({authScope: 'foreground', owner: 'page', expectedRegistration: 'cb:stale:9'})
  const mapped = await searchPluginLyrics(declaration, '红豆', '王菲', 243, {callContext: supplied})
  expect(mapped).toHaveLength(1)
  expect(deliveries).toBe(1)
  expect(supplied.expectedRegistration).toBe('cb:stale:9')
  expect(hostState.rawContexts[0]).toMatchObject({requestId: supplied.requestId, expectedRegistration: hostState.expectedRegistration})
  expect(h.seenContexts[0]).toMatchObject({requestId: supplied.requestId, registrationId: hostState.expectedRegistration})
  expect(h.seenPayloads[0]?.$registration).toBe(hostState.expectedRegistration)

  hostState.expectedRegistration = undefined
  const unbound = await searchPluginLyrics(declaration, '红豆', '王菲', 243, {callContext: supplied})
  expect(unbound).toHaveLength(1)
  expect(hostState.rawContexts[1]).toMatchObject({requestId: supplied.requestId})
  expect((hostState.rawContexts[1] as {expectedRegistration?: string}).expectedRegistration).toBeUndefined()
  expect((h.seenContexts[1] as {registrationId?: string}).registrationId).toBeUndefined()
  expect(h.seenPayloads[1]?.$registration).toBeUndefined()
})

test('BUG-57: an old registry lyric search cannot reach a replacement callback after re-registration', async () => {
  resetHost()
  const h = makeHarness()
  let oldDeliveries = 0
  let replacementDeliveries = 0
  const unprovide = h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    oldDeliveries += 1
    return lyricResult
  })
  const {adapter} = resolveProvider(h.registry)
  const hold = h.holdNext()
  const oldSearch = adapter.search(request()).then(
    value => ({value}),
    error => ({error})
  )
  await hold.started
  unprovide()
  h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    replacementDeliveries += 1
    return [{id: 8, title: '新回调', artist: '王菲', synced: '[00:01]新'}]
  })
  hold.release()
  const oldOutcome = await oldSearch
  expect(oldOutcome).toMatchObject({error: expect.objectContaining({code: 'stale_context'})})
  expect(oldDeliveries).toBe(0)
  expect(replacementDeliveries).toBe(0)
  const oldContext = hostState.rawContexts[0] as {expectedRegistration?: string}
  expect(oldContext.expectedRegistration).toBeTruthy()
  expect((h.seenContexts[0] as {registrationId?: string}).registrationId).toBe(oldContext.expectedRegistration)
  expect(h.seenPayloads[0]?.$registration).toBe(oldContext.expectedRegistration)

  const fresh = await adapter.search(request())
  expect(replacementDeliveries).toBe(1)
  expect(fresh.candidates[0]?.id).toBe(8)
  const freshContext = hostState.rawContexts[1] as {expectedRegistration?: string}
  expect(freshContext.expectedRegistration).toBe(hostState.expectedRegistration)
  expect((h.seenContexts[1] as {registrationId?: string}).registrationId).toBe(hostState.expectedRegistration)
  expect(h.seenPayloads[1]?.$registration).toBe(hostState.expectedRegistration)
  expect(oldContext.expectedRegistration).not.toBe(freshContext.expectedRegistration)
})

test('BUG-57: an old searchPluginLyrics search cannot reach a replacement callback after re-registration', async () => {
  resetHost()
  const h = makeHarness()
  let oldDeliveries = 0
  let replacementDeliveries = 0
  const unprovide = h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    oldDeliveries += 1
    return lyricResult
  })
  const {declaration} = resolveProvider(h.registry)
  const hold = h.holdNext()
  const oldSearch = searchPluginLyrics(declaration, '红豆', '王菲', 243).then(
    value => ({value}),
    error => ({error})
  )
  await hold.started
  unprovide()
  h.runtime.sdk.extensions.provide(providerDescriptor, () => {
    replacementDeliveries += 1
    return lyricResult
  })
  hold.release()
  const oldOutcome = await oldSearch
  expect(oldOutcome).toMatchObject({error: expect.objectContaining({code: 'stale_context'})})
  expect(oldDeliveries).toBe(0)
  expect(replacementDeliveries).toBe(0)
  const oldContext = hostState.rawContexts[0] as {expectedRegistration?: string}
  expect(oldContext.expectedRegistration).toBeTruthy()
  expect((h.seenContexts[0] as {registrationId?: string}).registrationId).toBe(oldContext.expectedRegistration)
  expect(h.seenPayloads[0]?.$registration).toBe(oldContext.expectedRegistration)

  const fresh = await searchPluginLyrics(declaration, '红豆', '王菲', 243)
  expect(replacementDeliveries).toBe(1)
  expect(fresh).toHaveLength(1)
  const freshContext = hostState.rawContexts[1] as {expectedRegistration?: string}
  expect(freshContext.expectedRegistration).toBe(hostState.expectedRegistration)
  expect((h.seenContexts[1] as {registrationId?: string}).registrationId).toBe(hostState.expectedRegistration)
  expect(h.seenPayloads[1]?.$registration).toBe(hostState.expectedRegistration)
  expect(oldContext.expectedRegistration).not.toBe(freshContext.expectedRegistration)
})

test('BUG-57: searches during unregistration cannot dispatch to the next callback', async () => {
  resetHost()
  const h = makeHarness()
  const remove = h.runtime.sdk.extensions.provide(providerDescriptor, () => lyricResult)
  const {adapter, declaration} = resolveProvider(h.registry)
  remove()
  expect(hostState.expectedRegistration).toBeNull()
  await expect(adapter.search(request())).rejects.toMatchObject({code: 'stale_context'})
  await expect(searchPluginLyrics(declaration, '红豆', '王菲', 243)).rejects.toMatchObject({code: 'stale_context'})
  expect(h.seenPayloads).toHaveLength(0)
  h.runtime.sdk.extensions.provide(providerDescriptor, () => lyricResult)
  expect((await adapter.search(request())).candidates).toHaveLength(1)
  expect(await searchPluginLyrics(declaration, '红豆', '王菲', 243)).toHaveLength(1)
})

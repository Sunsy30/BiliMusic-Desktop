import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe, expect, test} from 'vitest'
import {
  changedVisualCompositionScopes,
  clearVisualLayoutOverride,
  clearVisualInstanceParam,
  clearScopedDraftInstanceParam,
  collectVisualInstanceParamEntries,
  collectVisualParamInstances,
  createBuiltinDefaultDraft,
  diffVisualComposition,
  diffVisualCompositionByScope,
  exportVisualComposition,
  exportVisualCompositionScope,
  getVisualComposition,
  getScopedDraftInstanceParam,
  getVisualInstanceParam,
  installVisualComposition,
  isVisualParamValueCompatible,
  listVisualCompositionScopes,
  lockVisualLegacyParamOwners,
  mergeVisualCompositionImport,
  normalizeVisualComposition,
  normalizeVisualInstanceParamIdentity,
  normalizeVisualInstanceParamScopes,
  normalizeVisualStableReference,
  parseVisualCompositionImport,
  readVisualStateFromStorage,
  resolveVisualInstanceParam,
  resolveVisualInstanceParams,
  restoreVisualScopeDraft,
  setVisualComposition,
  visualCompositionDraft,
  visualCompositionState,
  visualInstanceParamEntryKey,
  visualInstanceParamScopeKey,
  VisualCompositionImportError,
  withScopedDraftInstanceParam,
  withScopedDraftPreset,
  withVisualInstanceParam,
  withVisualCompositionHistoryState,
  VISUAL_INSTANCE_PARAM_MAX_ENTRIES,
  VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE,
  VISUAL_INSTANCE_PARAM_MAX_SCOPES,
  VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE,
  VISUAL_STATE_STORAGE_KEY,
  VISUAL_LEGACY_COMPOSITION_STORAGE_KEY,
  type VisualComposition,
  type VisualCompositionState,
  type VisualExtension,
  type VisualInstanceParamIdentity,
  type VisualSelectionSnapshot,
  type VisualDocumentInput
} from '../src/features/visual/index'
import {emptyVisualIntents, normalizeVisualIntents, resolveVisualSelection} from '../src/features/visual/rules'
import {normalizeVisualLayoutTree} from '../src/features/visual/layout'

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const DESKTOP = {platform: 'macos', device: 'desktop'} as const
const PHONE = {platform: 'ios', device: 'phone'} as const

type FixtureWorld = {
  readonly extensions: VisualExtension[]
  readonly documents: Map<string, VisualDocumentInput>
}

function emptyComposition(extra: Record<string, unknown> = {}): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}, ...extra})
}

function memoryStorage(): {readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; readonly values: Map<string, string>} {
  const values = new Map<string, string>()
  return {
    values,
    storage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, String(value))
      },
      removeItem: key => {
        values.delete(key)
      }
    }
  }
}

function manifest(id: string, contributes: Record<string, unknown>, version = '1.0.0'): VisualExtension {
  return {
    manifest: {
      id,
      version,
      hostApiVersion: 2,
      platforms: [...ALL_PLATFORMS],
      permissions: [],
      contributes: contributes as never
    },
    grants: [],
    digest: `digest-${id}-${version}`
  }
}

function widget(id: string, defaultValue = '#000000'): Record<string, unknown> {
  return {
    schema: 1,
    accessibleName: `旋钮 ${id}`,
    surfaces: ['player', 'lyrics'],
    capabilities: ['visual.widgets', 'visual.layout'],
    platforms: [...ALL_PLATFORMS],
    params: [
      {id: 'accent', type: 'color', default: defaultValue, label: '主色'},
      {id: 'ticks', type: 'number', min: 0, max: 48, step: 1, default: 12, label: '刻度'}
    ],
    root: {type: 'stack', children: [{type: 'component', ref: 'host/controls/seek'}]}
  }
}

function layout(children: readonly Record<string, unknown>[], capabilities: readonly string[] = ['visual.layout']): Record<string, unknown> {
  return {
    schema: 1,
    surface: 'player',
    platforms: [...ALL_PLATFORMS],
    capabilities: [...capabilities],
    root: {type: 'column', id: 'root', children: [...children]}
  }
}

function preset(layoutRef: string, bindings: Record<string, string>, params: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: 1,
    layout: layoutRef,
    bindings,
    params,
    capabilities: ['visual.presets'],
    platforms: [...ALL_PLATFORMS]
  }
}

function createAlphaWorld(reordered = false): FixtureWorld {
  const regions = [
    {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
    {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true},
    {type: 'region', id: 'player.top', accept: 'widget', optional: true}
  ]
  const ordered = reordered ? [...regions].reverse() : regions
  const alphaLayout = layout(ordered)
  const alphaPresetA = preset('alpha.pkg/layouts/player', {'player.accessory': 'alpha.pkg/widgets/dial', 'lyrics.accessory': 'alpha.pkg/widgets/dial'}, {accent: '#123456', ticks: 22})
  const alphaPresetB = preset('alpha.pkg/layouts/player', {'player.accessory': 'alpha.pkg/widgets/dial', 'lyrics.accessory': 'alpha.pkg/widgets/dial'}, {accent: '#654321', ticks: 33})
  const betaLayout = layout([{type: 'region', id: 'player.top', accept: 'widget', optional: true}])
  const betaWidget = widget('dial2', '#222222')
  const betaPreset = preset('beta.pkg/layouts/player', {'player.top': 'beta.pkg/widgets/dial2'}, {accent: '#333333'})
  const extensions: VisualExtension[] = [
    manifest('alpha.pkg', {
      layouts: [{id: 'player', title: 'Alpha 播放页', entry: 'layouts/player.json'}],
      widgets: [{id: 'dial', title: 'Alpha 旋钮', entry: 'widgets/dial.json'}],
      presets: [
        {id: 'a', title: 'Alpha A', entry: 'presets/a.json'},
        {id: 'b', title: 'Alpha B', entry: 'presets/b.json'}
      ]
    }),
    manifest('beta.pkg', {
      layouts: [{id: 'player', title: 'Beta 播放页', entry: 'layouts/player.json'}],
      widgets: [{id: 'dial2', title: 'Beta 旋钮', entry: 'widgets/dial2.json'}],
      presets: [{id: 'player', title: 'Beta', entry: 'presets/player.json'}]
    })
  ]
  const documents = new Map<string, VisualDocumentInput>([
    ['alpha.pkg/layouts/player', {digest: 'alpha-layout', document: alphaLayout}],
    ['alpha.pkg/widgets/dial', {digest: 'alpha-widget', document: widget('dial', '#000000')}],
    ['alpha.pkg/presets/a', {digest: 'alpha-a', document: alphaPresetA}],
    ['alpha.pkg/presets/b', {digest: 'alpha-b', document: alphaPresetB}],
    ['beta.pkg/layouts/player', {digest: 'beta-layout', document: betaLayout}],
    ['beta.pkg/widgets/dial2', {digest: 'beta-widget', document: betaWidget}],
    ['beta.pkg/presets/player', {digest: 'beta-preset', document: betaPreset}]
  ])
  return {extensions, documents}
}

function singleInstantWorld(): FixtureWorld {
  const extensions: VisualExtension[] = [
    manifest('alpha.pkg', {
      layouts: [{id: 'player', title: 'Alpha 播放页', entry: 'layouts/player.json'}],
      widgets: [{id: 'dial', title: 'Alpha 旋钮', entry: 'widgets/dial.json'}],
      presets: [
        {id: 'a', title: 'Alpha A', entry: 'presets/a.json'},
        {id: 'b', title: 'Alpha B', entry: 'presets/b.json'}
      ]
    })
  ]
  const documents = new Map<string, VisualDocumentInput>([
    ['alpha.pkg/layouts/player', {digest: 'alpha-layout', document: layout([{type: 'region', id: 'player.accessory', accept: 'widget', optional: true}])}],
    ['alpha.pkg/widgets/dial', {digest: 'alpha-widget', document: widget('dial', '#000000')}],
    ['alpha.pkg/presets/a', {digest: 'alpha-a', document: preset('alpha.pkg/layouts/player', {'player.accessory': 'alpha.pkg/widgets/dial'}, {accent: '#123456', ticks: 22})}],
    ['alpha.pkg/presets/b', {digest: 'alpha-b', document: preset('alpha.pkg/layouts/player', {'player.accessory': 'alpha.pkg/widgets/dial'}, {ticks: 33})}]
  ])
  return {extensions, documents}
}

function resolveSnapshot(world: FixtureWorld, options: {preset?: string; extraGlobal?: Record<string, unknown>; context?: {platform?: string; device?: string; window?: string}} = {}): VisualSelectionSnapshot {
  const global: Record<string, unknown> = {...(options.extraGlobal ?? {})}
  if (options.preset) global.preset = {kind: 'plugin', ref: options.preset}
  const intents = normalizeVisualIntents({version: 1, regions: {}, devices: {}, global})
  const context: {platform?: string; device?: string; window?: string} = options.context ?? DESKTOP
  return resolveVisualSelection({
    intents,
    extensions: world.extensions,
    documents: world.documents,
    context: {platform: context.platform ?? 'macos', device: context.device ?? 'desktop', ...(context.window ? {window: context.window} : {}), reducedMotion: false}
  })
}

function identityFor(snapshot: VisualSelectionSnapshot, options: {target?: string; path: string; param: string}): VisualInstanceParamIdentity {
  const instances = collectVisualParamInstances(snapshot).filter(instance => instance.stable && instance.instancePath === options.path && (!options.target || instance.target === options.target))
  if (instances.length !== 1) throw new Error(`expected one instance for ${options.path}, got ${instances.length}`)
  const instance = instances[0]
  const parsed = normalizeVisualInstanceParamIdentity({
    compositionRef: instance.compositionRef,
    target: instance.target,
    instancePath: instance.instancePath,
    contributionRef: instance.contributionRef,
    param: options.param
  })
  if (!parsed) throw new Error('identity invalid')
  return parsed
}

function loadRealPlugin(id: string): {readonly extension: VisualExtension; readonly entries: [string, VisualDocumentInput][]} {
  const base = join(process.cwd(), 'plugins', 'desktop', id)
  const manifestRaw = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8')) as {
    id: string
    version: string
    platforms?: string[]
    permissions?: {name: string}[]
    contributes: Record<string, {id: string; entry: string; title?: string}[]>
  }
  const entries: [string, VisualDocumentInput][] = []
  for (const [category, list] of Object.entries(manifestRaw.contributes)) {
    for (const item of list) {
      const document = JSON.parse(readFileSync(join(base, item.entry), 'utf8')) as Record<string, unknown>
      entries.push([`${id}/${category}/${item.id}`, {digest: `${id}-${category}-${item.id}`, document}])
    }
  }
  return {
    extension: {
      manifest: {
        id: manifestRaw.id,
        version: manifestRaw.version,
        hostApiVersion: 2,
        platforms: manifestRaw.platforms ?? [...ALL_PLATFORMS],
        permissions: manifestRaw.permissions ?? [],
        contributes: manifestRaw.contributes as never
      },
      grants: manifestRaw.permissions?.map(permission => ({name: permission.name})) ?? [],
      digest: `${id}-digest`
    },
    entries
  }
}

describe('R48 instance identity and restricted override table', () => {
  test('normalizes valid instance parameters, rejects dangerous/incomplete/ambiguous/over-budget input and keeps legacy fields intact', () => {
    const validKey = 'alpha.pkg/presets/a|layout:player|root/player.accessory|alpha.pkg/widgets/dial'
    const parsed = normalizeVisualComposition({
      version: 1,
      params: {accent: '#legacy', 'account-id': 'private'},
      layouts: {},
      paramsByScope: {phone: {accent: '#phone'}, floating: {ticks: 4}},
      instanceParams: {
        phone: {
          [validKey]: {accent: '#111111', ticks: 8, token: 'secret', bad: 'https://example.com'},
          'alpha.pkg/presets/a|layout:player|root/player.accessory|alpha.pkg/widgets/dial|extra': {accent: '#222222'},
          'alpha.pkg/presets/a|layout:player||alpha.pkg/widgets/dial': {accent: '#333333'}
        },
        floating: {
          'alpha.pkg/presets/a|region:player.accessory|root/player.accessory|builtin/player@1': {ticks: 4}
        },
        'bad scope': {[validKey]: {accent: '#444444'}}
      }
    })
    expect(parsed.params).toEqual({accent: '#legacy'})
    expect(parsed.paramsByScope).toEqual({phone: {accent: '#phone'}, 'desktop@floating': {ticks: 4}})
    expect(parsed.instanceParams).toEqual({
      phone: {[validKey]: {accent: '#111111', ticks: 8}},
      'desktop@floating': {'alpha.pkg/presets/a|region:player.accessory|root/player.accessory|builtin/player': {ticks: 4}}
    })
    expect(normalizeVisualStableReference('alpha.pkg/widgets/dial')).toBe('alpha.pkg/widgets/dial')
    expect(normalizeVisualStableReference('builtin/player@1')).toBe('builtin/player')
    expect(normalizeVisualStableReference('builtin/player@2')).toBe('builtin/player')
    expect(normalizeVisualStableReference('host/controls/playPause')).toBeUndefined()
    expect(normalizeVisualStableReference('not a ref')).toBeUndefined()

    // Dangerous JSON keys, dangerous parameter names and invalid scalar values are ignored.
    const dangerous = JSON.parse(
      JSON.stringify({
        version: 1,
        params: {},
        layouts: {},
        instanceParams: JSON.parse(`{"phone":{"${validKey}":{"__proto__":"bad","constructor":"bad","accent":"#111111"}}}`)
      })
    ) as Record<string, unknown>
    expect(normalizeVisualComposition(dangerous).instanceParams).toBeUndefined()
    expect(normalizeVisualInstanceParamScopes(JSON.parse(`{"__proto__":{}}`))).toEqual({})
    expect(normalizeVisualInstanceParamScopes(JSON.parse(`{"phone":{"${validKey}":{"__proto__":"bad"}}}`))).toEqual({})

    // Over-budget tables are rejected as a whole rather than partially accepted.
    const scope = (index: number) => ({
      [`alpha.pkg/presets/a|layout:player|root/n${index}|alpha.pkg/widgets/dial`]: {accent: '#000000'}
    })
    const tooManyValues = {phone: {[validKey]: Object.fromEntries(Array.from({length: VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE + 1}, (_, index) => [`p${index}`, index]))}}
    expect(normalizeVisualInstanceParamScopes(tooManyValues)).toEqual({})
    const tooManyInstances = {phone: Object.assign({}, ...Array.from({length: VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE + 1}, (_, index) => scope(index)))}
    expect(normalizeVisualInstanceParamScopes(tooManyInstances)).toEqual({})
    const tooManyScopes = Object.fromEntries(Array.from({length: VISUAL_INSTANCE_PARAM_MAX_SCOPES + 1}, (_, index) => [`device${index}`, scope(index)]))
    expect(normalizeVisualInstanceParamScopes(tooManyScopes)).toEqual({})
    const tooManyEntries = {
      phone: Object.assign({}, ...Array.from({length: VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE}, (_, index) => scope(index))),
      tablet: Object.assign({}, ...Array.from({length: VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE}, (_, index) => scope(index + 100))),
      car: Object.assign({}, ...Array.from({length: VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE}, (_, index) => scope(index + 200)))
    }
    expect(VISUAL_INSTANCE_PARAM_MAX_ENTRIES).toBeLessThan(VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE * 3)
    expect(normalizeVisualInstanceParamScopes(tooManyEntries)).toEqual({})

    // Empty optional fields stay omitted, keeping old v1 shapes comparable.
    expect(Object.keys(emptyComposition())).toEqual(['version', 'params', 'layouts'])
    expect(Object.keys(normalizeVisualComposition({version: 1, params: {}, layouts: {}, instanceParams: {}}))).toEqual(['version', 'params', 'layouts'])
  })

  test('enumerates separate instances without bare-id deduplication, tracks author node paths and stays stable across reorder/upgrade', () => {
    const world = createAlphaWorld()
    const snapshot = resolveSnapshot(world, {
      preset: 'alpha.pkg/presets/a',
      extraGlobal: {'region:player.top': 'beta.pkg/widgets/dial2'}
    })
    const instances = collectVisualParamInstances(snapshot)
    const alphaInstances = instances.filter(instance => instance.contributionRef === 'alpha.pkg/widgets/dial')
    const betaInstances = instances.filter(instance => instance.contributionRef === 'beta.pkg/widgets/dial2')
    expect(alphaInstances).toHaveLength(2)
    expect(betaInstances).toHaveLength(1)
    expect(alphaInstances.map(instance => instance.instancePath).sort()).toEqual(['root/lyrics.accessory', 'root/player.accessory'])
    expect(betaInstances[0].instancePath).toBe('root/player.top')
    expect(alphaInstances.every(instance => instance.stable && !instance.ambiguous && instance.key)).toBe(true)
    expect(new Set(alphaInstances.map(instance => instance.key)).size).toBe(2)
    const accents = collectVisualInstanceParamEntries(snapshot).filter(entry => entry.declaration.id === 'accent')
    expect(accents).toHaveLength(3)
    expect(new Set(accents.map(entry => `${entry.identity.contributionRef}:${entry.identity.instancePath}`)).size).toBe(3)
    expect(accents.some(entry => entry.identity.param === 'accent' && entry.declaration.label === '主色')).toBe(true)

    // Array order and package version/digest do not participate in identity.
    const reordered = createAlphaWorld(true)
    reordered.documents.set('alpha.pkg/layouts/player', {
      digest: 'alpha-layout-upgraded',
      document: layout([
        {type: 'region', id: 'player.top', accept: 'widget', optional: true},
        {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true}
      ])
    })
    reordered.extensions[0] = {...reordered.extensions[0], manifest: {...reordered.extensions[0].manifest, version: '2.0.0'}, digest: 'new-digest'}
    const upgradedSnapshot = resolveSnapshot(reordered, {preset: 'alpha.pkg/presets/a'})
    const upgradedAlpha = collectVisualParamInstances(upgradedSnapshot).filter(instance => instance.contributionRef === 'alpha.pkg/widgets/dial')
    expect(upgradedAlpha.map(instance => instance.key).sort()).toEqual(alphaInstances.map(instance => instance.key).sort())
    expect(upgradedAlpha.every(instance => instance.stable)).toBe(true)

    // Missing node id and colliding node-id paths stay unkeyed instead of being guessed.
    const ambiguousDoc = layout([
      {type: 'component', ref: 'alpha.pkg/widgets/dial'},
      {type: 'component', ref: 'alpha.pkg/widgets/dial'}
    ])
    const ambiguousWorld: FixtureWorld = {
      extensions: world.extensions,
      documents: new Map(world.documents)
    }
    ambiguousWorld.documents.set('alpha.pkg/layouts/player', {digest: 'ambiguous', document: ambiguousDoc})
    const ambiguousSnapshot = resolveSelectionRaw(ambiguousWorld, 'alpha.pkg/presets/a')
    const ambiguousInstances = collectVisualParamInstances(ambiguousSnapshot)
    expect(ambiguousInstances.length).toBeGreaterThan(0)
    expect(ambiguousInstances.every(instance => !instance.stable)).toBe(true)
    expect(ambiguousInstances.some(instance => instance.key === undefined)).toBe(true)
  })

  test('official dream and pocket examples enumerate from their real layout paths and widget declarations', () => {
    const dream = loadRealPlugin('bilimusic-examples.dream')
    const pocket = loadRealPlugin('bilimusic-examples.pocket')
    const extensions = [dream.extension, pocket.extension]
    const documents = new Map<string, VisualDocumentInput>([...dream.entries, ...pocket.entries])
    const pocketSnapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'bilimusic-examples.pocket/presets/player'}}}),
      extensions,
      documents,
      context: {platform: 'ios', device: 'phone', reducedMotion: false}
    })
    const pocketInstances = collectVisualParamInstances(pocketSnapshot)
    expect(pocketInstances).toHaveLength(1)
    expect(pocketInstances[0]).toMatchObject({
      compositionRef: 'bilimusic-examples.pocket/presets/player',
      target: 'layout:player',
      instancePath: 'frame/input/player.accessory',
      contributionRef: 'bilimusic-examples.pocket/widgets/turntable',
      stable: true,
      ambiguous: false
    })
    expect(pocketInstances[0].params.map(param => param.id)).toEqual(expect.arrayContaining(['accent', 'face', 'glow', 'rim_width', 'ticks', 'show_cover', 'caption', 'blur']))
    const dreamSnapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'bilimusic-examples.dream/presets/player'}}}),
      extensions,
      documents,
      context: {platform: 'macos', device: 'desktop', reducedMotion: false}
    })
    expect(dreamSnapshot.byTarget['layout:player']?.kind).toBe('plugin')
    // Dream's bound effects declare no parameters yet; enumeration must not invent any.
    expect(collectVisualParamInstances(dreamSnapshot)).toEqual([])
  })

  test('resolves default < preset < uniquely attributable legacy < global/platform/device/window overrides and restores only current layers', () => {
    const world = singleInstantWorld()
    const snapshot = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const identity = identityFor(snapshot, {path: 'root/player.accessory', param: 'accent'})
    const entryKey = visualInstanceParamEntryKey(identity)!
    const base = emptyComposition()

    // Same preset reference with no assignment for this parameter exposes the declaration default.
    const noAssignmentWorld: FixtureWorld = {extensions: world.extensions, documents: new Map(world.documents)}
    const presetDocument = noAssignmentWorld.documents.get('alpha.pkg/presets/a')!.document as Record<string, unknown>
    noAssignmentWorld.documents.set('alpha.pkg/presets/a', {digest: 'no-accent', document: {...presetDocument, params: {ticks: 22}}})
    const noAssignmentSnapshot = resolveSnapshot(noAssignmentWorld, {preset: 'alpha.pkg/presets/a'})
    const defaultResolved = resolveVisualInstanceParam(noAssignmentSnapshot, base, identity)!
    expect(defaultResolved).toMatchObject({found: true, value: '#000000', source: 'default', legacyAttribution: 'unmatched'})
    expect(resolveVisualInstanceParam(snapshot, base, identity)).toMatchObject({found: true, value: '#123456', source: 'preset'})

    const desktopLegacy = lockVisualLegacyParamOwners(snapshot, emptyComposition({params: {accent: '#legacy'}, paramsByScope: {phone: {accent: '#old-phone'}}}), {context: DESKTOP})
    expect(desktopLegacy.legacyParamOwners).toEqual({global: {accent: entryKey}})
    // Locking the desktop context does not claim the phone-scope old value.
    expect(resolveVisualInstanceParam(snapshot, desktopLegacy, identity, {context: PHONE})).toMatchObject({found: true, value: '#legacy', source: 'legacy', legacyAttribution: 'unique'})
    const legacy = lockVisualLegacyParamOwners(snapshot, desktopLegacy, {context: PHONE})
    expect(legacy.legacyParamOwners).toEqual({global: {accent: entryKey}, phone: {accent: entryKey}})
    expect(resolveVisualInstanceParam(snapshot, legacy, identity, {context: PHONE})).toMatchObject({found: true, value: '#old-phone', source: 'legacy', scope: 'phone', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshot, legacy, identity, {context: DESKTOP})).toMatchObject({found: true, value: '#legacy', source: 'legacy', legacyAttribution: 'unique'})
    expect(legacy.params).toEqual({accent: '#legacy'})
    expect(legacy.paramsByScope).toEqual({phone: {accent: '#old-phone'}})

    const withGlobal = withVisualInstanceParam(legacy, identity, '#global-instance', {scope: 'global'})
    expect(getVisualInstanceParam(withGlobal, identity, {scope: 'global'})).toBe('#global-instance')
    expect(resolveVisualInstanceParam(snapshot, withGlobal, identity, {context: DESKTOP})).toMatchObject({value: '#global-instance', source: 'override', scope: 'global'})

    const withPlatform = withVisualInstanceParam(withGlobal, identity, '#platform', {scope: 'device', device: 'desktop', platform: 'macos'})
    // Platform scope is addressed through the device chain key when no device is supplied.
    expect(visualInstanceParamScopeKey({scope: 'device', platform: 'macos'})).toBe('desktop')
    expect(getVisualInstanceParam(withPlatform, identity, {scope: 'device', device: 'desktop', platform: 'macos'})).toBe('#platform')
    expect(resolveVisualInstanceParam(snapshot, withPlatform, identity, {context: DESKTOP})).toMatchObject({value: '#platform', source: 'override', scope: 'desktop'})
    expect(resolveVisualInstanceParam(snapshot, withPlatform, identity, {context: PHONE})).toMatchObject({value: '#global-instance', source: 'override', scope: 'global'})

    const withPhone = withVisualInstanceParam(withPlatform, identity, '#device', {scope: 'device', device: 'phone', platform: 'ios'})
    expect(resolveVisualInstanceParam(snapshot, withPhone, identity, {context: PHONE})).toMatchObject({value: '#device', source: 'override', scope: 'phone'})
    expect(resolveVisualInstanceParam(snapshot, withPhone, identity, {context: DESKTOP})).toMatchObject({value: '#platform', source: 'override', scope: 'desktop'})

    const withWindow = withVisualInstanceParam(withPhone, identity, '#window', {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    expect(resolveVisualInstanceParam(snapshot, withWindow, identity, {context: {platform: 'macos', device: 'desktop', window: 'floating'}})).toMatchObject({value: '#window', source: 'override', scope: 'desktop@floating'})
    expect(resolveVisualInstanceParam(snapshot, withWindow, identity, {context: DESKTOP})).toMatchObject({value: '#platform', source: 'override', scope: 'desktop'})
    expect(resolveVisualInstanceParam(snapshot, withWindow, identity, {context: PHONE})).toMatchObject({value: '#device', source: 'override', scope: 'phone'})

    // Deleting one layer only reveals the lower layer; other scopes and legacy originals stay untouched.
    const withoutWindow = clearVisualInstanceParam(withWindow, identity, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    expect(resolveVisualInstanceParam(snapshot, withoutWindow, identity, {context: {platform: 'macos', device: 'desktop', window: 'floating'}})).toMatchObject({value: '#platform', source: 'override', scope: 'desktop'})
    expect(withoutWindow.instanceParams?.phone?.[entryKey]?.accent).toBe('#device')
    expect(withoutWindow.params).toEqual({accent: '#legacy'})
    expect(withoutWindow.paramsByScope).toEqual({phone: {accent: '#old-phone'}})
    const withoutPhone = clearVisualInstanceParam(withoutWindow, identity, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(resolveVisualInstanceParam(snapshot, withoutPhone, identity, {context: PHONE})).toMatchObject({value: '#global-instance', source: 'override', scope: 'global'})
    expect(withoutPhone.instanceParams?.desktop?.[entryKey]?.accent).toBe('#platform')
    const withoutAll = clearVisualInstanceParam(clearVisualInstanceParam(withoutPhone, identity, {scope: 'global'}), identity, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(resolveVisualInstanceParam(snapshot, withoutAll, identity, {context: DESKTOP})).toMatchObject({value: '#legacy', source: 'legacy', legacyAttribution: 'unique'})
    expect(withoutAll.instanceParams).toBeUndefined()
  })

  test('ignores ambiguous legacy values and keeps presets, old fields and A/B/A overrides isolated', () => {
    const world = createAlphaWorld()
    const snapshotA = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const snapshotB = resolveSnapshot(world, {preset: 'alpha.pkg/presets/b'})
    const firstA = identityFor(snapshotA, {path: 'root/player.accessory', param: 'accent'})
    const secondA = identityFor(snapshotA, {path: 'root/lyrics.accessory', param: 'accent'})
    const firstB = identityFor(snapshotB, {path: 'root/player.accessory', param: 'accent'})

    const legacy = emptyComposition({params: {accent: '#legacy-shared'}, paramsByScope: {phone: {accent: '#legacy-phone'}}})
    const lockedLegacy = lockVisualLegacyParamOwners(snapshotA, legacy, {context: DESKTOP})
    expect(lockedLegacy).toBe(legacy)
    expect(lockedLegacy.legacyParamOwners).toBeUndefined()
    expect(resolveVisualInstanceParam(snapshotA, lockedLegacy, firstA, {context: PHONE})).toMatchObject({found: true, value: '#123456', source: 'preset', legacyAttribution: 'ambiguous'})
    expect(resolveVisualInstanceParam(snapshotA, legacy, firstA, {context: PHONE})).toMatchObject({found: true, value: '#123456', source: 'preset', legacyAttribution: 'ambiguous'})
    expect(resolveVisualInstanceParam(snapshotA, legacy, secondA, {context: PHONE})).toMatchObject({found: true, value: '#123456', source: 'preset', legacyAttribution: 'ambiguous'})
    expect(legacy.params).toEqual({accent: '#legacy-shared'})
    expect(legacy.paramsByScope).toEqual({phone: {accent: '#legacy-phone'}})
    const exportedLegacy = exportVisualComposition(emptyVisualIntents(), legacy)
    expect(exportedLegacy.composition.params).toEqual({accent: '#legacy-shared'})
    expect(exportedLegacy.composition.paramsByScope).toEqual({phone: {accent: '#legacy-phone'}})

    // Editing only the first instance leaves the second instance independent.
    const firstEdited = withVisualInstanceParam(legacy, firstA, '#a-phone', {scope: 'device', device: 'phone', platform: 'ios'})
    expect(resolveVisualInstanceParam(snapshotA, firstEdited, firstA, {context: PHONE})).toMatchObject({value: '#a-phone', source: 'override'})
    expect(resolveVisualInstanceParam(snapshotA, firstEdited, secondA, {context: PHONE})).toMatchObject({value: '#123456', source: 'preset'})

    const legacySnapshot = JSON.stringify({params: legacy.params, paramsByScope: legacy.paramsByScope})
    const dialogA = visualCompositionDraft(emptyVisualIntents(), firstEdited, 'device', 'phone', {platform: 'ios'})
    const switched = withScopedDraftInstanceParam(dialogA, firstB, '#b-phone')
    expect(JSON.stringify({params: switched.composition.params, paramsByScope: switched.composition.paramsByScope})).toBe(legacySnapshot)
    expect(switched.composition.instanceParams?.phone?.[visualInstanceParamEntryKey(firstA)!]?.accent).toBe('#a-phone')
    expect(switched.composition.instanceParams?.phone?.[visualInstanceParamEntryKey(firstB)!]?.accent).toBe('#b-phone')
    expect(resolveVisualInstanceParam(snapshotA, switched.composition, firstA, {context: PHONE})).toMatchObject({value: '#a-phone', source: 'override'})
    expect(resolveVisualInstanceParam(snapshotB, switched.composition, firstB, {context: PHONE})).toMatchObject({value: '#b-phone', source: 'override'})
    // Switching A -> B -> A preserves A's local value without changing ownership.
    const valuesA = resolveVisualInstanceParams(snapshotA, switched.composition, {context: PHONE})
      .filter(item => item.identity.param === 'accent')
      .map(item => [item.identity.instancePath, item.value])
    const valuesB = resolveVisualInstanceParams(snapshotB, switched.composition, {context: PHONE})
      .filter(item => item.identity.param === 'accent')
      .map(item => [item.identity.instancePath, item.value])
    expect(valuesA).toEqual(
      expect.arrayContaining([
        ['root/player.accessory', '#a-phone'],
        ['root/lyrics.accessory', '#123456']
      ])
    )
    expect(valuesB).toEqual(
      expect.arrayContaining([
        ['root/player.accessory', '#b-phone'],
        ['root/lyrics.accessory', '#654321']
      ])
    )
  })

  test('locks legacy ownership before switching so an old value never transfers to a same-name single instance in another composition and returns intact to A', () => {
    const world = singleInstantWorld()
    const snapshotA = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const snapshotB = resolveSnapshot(world, {preset: 'alpha.pkg/presets/b'})
    const firstA = identityFor(snapshotA, {path: 'root/player.accessory', param: 'accent'})
    const firstB = identityFor(snapshotB, {path: 'root/player.accessory', param: 'accent'})
    const entryKeyA = visualInstanceParamEntryKey(firstA)!
    const entryKeyB = visualInstanceParamEntryKey(firstB)!
    expect(entryKeyA).not.toBe(entryKeyB)

    const legacy = emptyComposition({params: {accent: '#legacy-a'}, paramsByScope: {phone: {accent: '#legacy-phone-a'}}})
    const desktopLocked = lockVisualLegacyParamOwners(snapshotA, legacy, {context: DESKTOP})
    expect(desktopLocked.legacyParamOwners).toEqual({global: {accent: entryKeyA}})
    const locked = lockVisualLegacyParamOwners(snapshotA, desktopLocked, {context: PHONE})
    expect(locked.legacyParamOwners).toEqual({global: {accent: entryKeyA}, phone: {accent: entryKeyA}})
    expect(locked.params).toEqual(legacy.params)
    expect(locked.paramsByScope).toEqual(legacy.paramsByScope)

    // A old value is used only by A before switching.
    expect(resolveVisualInstanceParam(snapshotA, locked, firstA)).toMatchObject({value: '#legacy-a', source: 'legacy', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshotA, locked, firstA, {context: PHONE})).toMatchObject({value: '#legacy-phone-a', source: 'legacy', scope: 'phone', legacyAttribution: 'unique'})

    // B declares the same parameter name on a single instance but has no old ownership; A's old value is not guessed into B.
    expect(resolveVisualInstanceParam(snapshotB, locked, firstB)).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})
    expect(resolveVisualInstanceParam(snapshotB, locked, firstB, {context: PHONE})).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})

    // Switching A -> B -> A through drafts keeps the original lock and A's value.
    const intentsA = normalizeVisualIntents({
      version: 1,
      regions: {},
      devices: {desktop: {preset: {kind: 'plugin', ref: 'alpha.pkg/presets/a'}}},
      global: {}
    })
    let draft = visualCompositionDraft(intentsA, locked, 'device', 'desktop', {platform: 'macos'})
    draft = withScopedDraftPreset(draft, 'alpha.pkg/presets/b', {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(resolveVisualInstanceParam(snapshotB, draft.composition, firstB)).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})
    draft = withScopedDraftPreset(draft, 'alpha.pkg/presets/a', {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(resolveVisualInstanceParam(snapshotA, draft.composition, firstA)).toMatchObject({value: '#legacy-a', source: 'legacy', legacyAttribution: 'unique'})
    expect(draft.composition.params).toEqual(legacy.params)
    expect(draft.composition.paramsByScope).toEqual(legacy.paramsByScope)

    // Original records stay exportable and keep their lock through import.
    const exported = exportVisualComposition(emptyVisualIntents(), locked)
    expect(exported.composition.params).toEqual(legacy.params)
    expect(exported.composition.paramsByScope).toEqual(legacy.paramsByScope)
    expect(exported.composition.legacyParamOwners).toEqual({global: {accent: entryKeyA}, phone: {accent: entryKeyA}})
    const parsed = parseVisualCompositionImport(JSON.stringify(exported))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.state.composition.legacyParamOwners).toEqual({global: {accent: entryKeyA}, phone: {accent: entryKeyA}})
    expect(resolveVisualInstanceParam(snapshotB, parsed.state.composition, firstB)).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})
    expect(resolveVisualInstanceParam(snapshotA, parsed.state.composition, firstA)).toMatchObject({value: '#legacy-a', source: 'legacy', legacyAttribution: 'unique'})
  })

  test('locks legacy ownership independently per device and window scope and keeps originals intact', () => {
    const world = singleInstantWorld()
    const snapshotA = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const snapshotB = resolveSnapshot(world, {preset: 'alpha.pkg/presets/b'})
    const identityA = identityFor(snapshotA, {path: 'root/player.accessory', param: 'accent'})
    const identityB = identityFor(snapshotB, {path: 'root/player.accessory', param: 'accent'})
    const entryKeyA = visualInstanceParamEntryKey(identityA)!
    const entryKeyB = visualInstanceParamEntryKey(identityB)!
    const floatingContext = {platform: 'macos', device: 'desktop', window: 'floating'} as const
    const legacy = emptyComposition({
      params: {accent: '#legacy-global'},
      paramsByScope: {
        phone: {accent: '#legacy-phone'},
        desktop: {accent: '#legacy-desktop'},
        'desktop@floating': {accent: '#legacy-floating'}
      }
    })
    const original = JSON.stringify({params: legacy.params, paramsByScope: legacy.paramsByScope})

    const phoneLocked = lockVisualLegacyParamOwners(snapshotA, legacy, {context: PHONE})
    expect(phoneLocked.legacyParamOwners).toEqual({global: {accent: entryKeyA}, phone: {accent: entryKeyA}})
    expect(JSON.stringify({params: phoneLocked.params, paramsByScope: phoneLocked.paramsByScope})).toBe(original)
    const desktopLocked = lockVisualLegacyParamOwners(snapshotB, phoneLocked, {context: DESKTOP})
    expect(desktopLocked.legacyParamOwners).toEqual({global: {accent: entryKeyA}, phone: {accent: entryKeyA}, desktop: {accent: entryKeyB}})
    const locked = lockVisualLegacyParamOwners(snapshotA, desktopLocked, {context: floatingContext})
    expect(locked.legacyParamOwners).toEqual({
      global: {accent: entryKeyA},
      phone: {accent: entryKeyA},
      desktop: {accent: entryKeyB},
      'desktop@floating': {accent: entryKeyA}
    })
    expect(JSON.stringify({params: locked.params, paramsByScope: locked.paramsByScope})).toBe(original)

    // Each old value is read only in the scope whose lock owns it.
    expect(resolveVisualInstanceParam(snapshotA, locked, identityA, {context: PHONE})).toMatchObject({value: '#legacy-phone', source: 'legacy', scope: 'phone', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshotA, locked, identityA, {context: floatingContext})).toMatchObject({value: '#legacy-floating', source: 'legacy', scope: 'desktop@floating', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshotA, locked, identityA, {context: DESKTOP})).toMatchObject({value: '#legacy-global', source: 'legacy', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshotB, locked, identityB, {context: DESKTOP})).toMatchObject({value: '#legacy-desktop', source: 'legacy', scope: 'desktop', legacyAttribution: 'unique'})
    expect(resolveVisualInstanceParam(snapshotB, locked, identityB, {context: PHONE})).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})

    // Scoped exports carry only the lock belonging to the exported scope.
    expect(exportVisualCompositionScope(emptyVisualIntents(), locked, {scope: 'global'}).composition.legacyParamOwners).toEqual({global: {accent: entryKeyA}})
    expect(exportVisualCompositionScope(emptyVisualIntents(), locked, {scope: 'device', device: 'phone', platform: 'ios'}).composition.legacyParamOwners).toEqual({phone: {accent: entryKeyA}})
    expect(exportVisualCompositionScope(emptyVisualIntents(), locked, {scope: 'device', device: 'desktop', platform: 'macos'}).composition.legacyParamOwners).toEqual({desktop: {accent: entryKeyB}})
    const exported = exportVisualComposition(emptyVisualIntents(), locked)
    expect(exported.composition.legacyParamOwners).toEqual(locked.legacyParamOwners)
    const parsed = parseVisualCompositionImport(JSON.stringify(exported))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.state.composition.legacyParamOwners).toEqual(locked.legacyParamOwners)
    expect(parsed.state.composition.paramsByScope).toEqual(legacy.paramsByScope)
  })

  test('ignores type-mismatched and out-of-range instance overrides and rejects incompatible draft writes', () => {
    const world = singleInstantWorld()
    const snapshot = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const accentIdentity = identityFor(snapshot, {path: 'root/player.accessory', param: 'accent'})
    const ticksIdentity = identityFor(snapshot, {path: 'root/player.accessory', param: 'ticks'})
    const accentKey = visualInstanceParamEntryKey(accentIdentity)!
    const ticksKey = visualInstanceParamEntryKey(ticksIdentity)!
    const invalid = normalizeVisualComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {
        desktop: {
          [accentKey]: {accent: 42},
          [ticksKey]: {ticks: 999}
        },
        phone: {
          [accentKey]: {accent: true},
          [ticksKey]: {ticks: -5}
        }
      }
    })
    expect(resolveVisualInstanceParam(snapshot, invalid, accentIdentity)).toMatchObject({value: '#123456', source: 'preset'})
    expect(resolveVisualInstanceParam(snapshot, invalid, ticksIdentity)).toMatchObject({value: 22, source: 'preset'})
    expect(resolveVisualInstanceParam(snapshot, invalid, accentIdentity, {context: PHONE})).toMatchObject({value: '#123456', source: 'preset'})
    expect(resolveVisualInstanceParam(snapshot, invalid, ticksIdentity, {context: PHONE})).toMatchObject({value: 22, source: 'preset'})

    const declarations = new Map([
      ['accent', {id: 'accent', type: 'color' as const, default: '#000000'}],
      ['ticks', {id: 'ticks', type: 'number' as const, min: 0, max: 48, default: 12}],
      ['flag', {id: 'flag', type: 'boolean' as const, default: false}],
      ['mode', {id: 'mode', type: 'enum' as const, values: ['a', 'b'], default: 'a'}],
      ['caption', {id: 'caption', type: 'string' as const, maxLength: 4, default: ''}]
    ])
    expect(isVisualParamValueCompatible(declarations.get('accent')!, 42)).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('accent')!, '#123456')).toBe(true)
    expect(isVisualParamValueCompatible(declarations.get('ticks')!, 48)).toBe(true)
    expect(isVisualParamValueCompatible(declarations.get('ticks')!, 49)).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('ticks')!, -1)).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('ticks')!, '12')).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('flag')!, true)).toBe(true)
    expect(isVisualParamValueCompatible(declarations.get('flag')!, 'true')).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('mode')!, 'b')).toBe(true)
    expect(isVisualParamValueCompatible(declarations.get('mode')!, 'c')).toBe(false)
    expect(isVisualParamValueCompatible(declarations.get('caption')!, 'four')).toBe(true)
    expect(isVisualParamValueCompatible(declarations.get('caption')!, 'fives')).toBe(false)

    const draft = visualCompositionDraft(normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'plugin', ref: 'alpha.pkg/presets/a'}}}, global: {}}), emptyComposition(), 'device', 'desktop', {platform: 'macos'})
    expect(withScopedDraftInstanceParam(draft, accentIdentity, 42, {declaration: declarations.get('accent')})).toBe(draft)
    expect(withScopedDraftInstanceParam(draft, ticksIdentity, 49, {declaration: declarations.get('ticks')})).toBe(draft)
    expect(withScopedDraftInstanceParam(draft, ticksIdentity, 48, {declaration: declarations.get('ticks')}).composition.instanceParams?.desktop?.[ticksKey]?.ticks).toBe(48)
    expect(getVisualInstanceParam(invalid, ticksIdentity, {scope: 'device', device: 'desktop', platform: 'macos', declaration: declarations.get('ticks')})).toBeUndefined()
  })

  test('draft read/write/delete, scope restore and default reset integrate without touching other scopes or legacy data', () => {
    const world = singleInstantWorld()
    const snapshot = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const identity = identityFor(snapshot, {path: 'root/player.accessory', param: 'accent'})
    const base = emptyComposition({params: {accent: '#legacy'}, paramsByScope: {phone: {accent: '#old-phone'}, tablet: {accent: '#old-tablet'}}})
    const intents = normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'plugin', ref: 'alpha.pkg/presets/a'}}}, global: {}})
    let draft = visualCompositionDraft(intents, base, 'device', 'phone', {platform: 'ios'})
    draft = withScopedDraftInstanceParam(draft, identity, '#draft-phone')
    expect(getVisualInstanceParam(draft.composition, identity, {scope: 'device', device: 'phone', platform: 'ios'})).toBe('#draft-phone')
    expect(getScopedDraftInstanceParam(draft, identity)).toBe('#draft-phone')
    const clearedDraft = clearScopedDraftInstanceParam(draft, identity)
    expect(clearedDraft.composition.instanceParams?.phone).toBeUndefined()
    expect(draft.composition.instanceParams?.phone?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-phone')
    expect(draft.composition.paramsByScope).toEqual(base.paramsByScope)
    expect(draft.composition.params).toEqual(base.params)

    // Invalid identities/paths/scalars and over-budget edits leave the draft untouched.
    const beforeInvalid = draft
    draft = withScopedDraftInstanceParam(draft, {...identity, param: 'token'}, '#bad')
    draft = withScopedDraftInstanceParam(draft, {...identity, instancePath: undefined}, '#bad')
    draft = withScopedDraftInstanceParam(draft, identity, 'https://example.com')
    expect(draft).toBe(beforeInvalid)

    const maxEntries: Record<string, Record<string, Record<string, string>>> = {phone: {}}
    for (let index = 0; index < VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE; index++) {
      maxEntries.phone[`alpha.pkg/presets/a|layout:player|root/n${index}|alpha.pkg/widgets/dial`] = {accent: '#000000'}
    }
    const full = normalizeVisualComposition({version: 1, params: {}, layouts: {}, instanceParams: maxEntries})
    const fullDraft = visualCompositionDraft(intents, full, 'device', 'phone', {platform: 'ios'})
    const rejected = withScopedDraftInstanceParam(fullDraft, identity, '#overflow')
    expect(rejected).toBe(fullDraft)

    // Other scopes stay untouched and deleting the current layer restores inheritance.
    draft = withScopedDraftInstanceParam(draft, identity, '#draft-desktop', {scope: 'device', device: 'desktop', platform: 'macos'})
    draft = withScopedDraftInstanceParam(draft, identity, '#draft-window', {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    const restoredPhone = restoreVisualScopeDraft(draft, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(restoredPhone.composition.instanceParams?.phone).toBeUndefined()
    expect(restoredPhone.composition.instanceParams?.desktop?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-desktop')
    expect(restoredPhone.composition.instanceParams?.['desktop@floating']?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-window')
    expect(restoredPhone.composition.params).toEqual({accent: '#legacy'})
    expect(restoredPhone.composition.paramsByScope).toEqual({tablet: {accent: '#old-tablet'}})
    // Restore removes the current legacy scope record (existing R45 behavior) but keeps other scopes.
    expect(restoredPhone.composition.paramsByScope?.tablet).toEqual({accent: '#old-tablet'})
    expect(restoredPhone.composition.paramsByScope?.phone).toBeUndefined()

    const defaultDraft = createBuiltinDefaultDraft(draft, {device: 'phone', window: 'main', platform: 'ios'})
    expect(defaultDraft.composition.instanceParams?.phone).toBeUndefined()
    expect(defaultDraft.composition.instanceParams?.desktop?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-desktop')
    expect(defaultDraft.composition.params).toEqual({accent: '#legacy'})

    const restoredDesktop = restoreVisualScopeDraft(draft, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    expect(restoredDesktop.composition.instanceParams?.['desktop@floating']).toBeUndefined()
    expect(restoredDesktop.composition.instanceParams?.desktop?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-desktop')
    expect(restoredDesktop.composition.instanceParams?.phone?.[visualInstanceParamEntryKey(identity)!]?.accent).toBe('#draft-phone')
  })
})

function resolveSelectionRaw(world: FixtureWorld, presetRef: string): VisualSelectionSnapshot {
  return resolveVisualSelection({
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: presetRef}}}),
    extensions: world.extensions,
    documents: world.documents,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
}

describe('R48 persistence, diff, import/export and restore consistency', () => {
  test('round-trips instance params through storage and rejects malformed nested tables without losing old fields', () => {
    const key = 'alpha.pkg/presets/a|layout:player|root/player.accessory|alpha.pkg/widgets/dial'
    const composition = normalizeVisualComposition({
      version: 1,
      params: {accent: '#legacy'},
      layouts: {},
      paramsByScope: {phone: {accent: '#old-phone'}},
      instanceParams: {phone: {[key]: {accent: '#new-phone'}}, global: {[key]: {ticks: 9}}},
      legacyParamOwners: {global: {accent: key}, phone: {accent: key}}
    })
    const tracked = memoryStorage()
    const stop = installVisualComposition({storage: tracked.storage})
    try {
      setVisualComposition(composition)
      const raw = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
      expect(raw).toContain('instanceParams')
      expect(raw).toContain('legacyParamOwners')
      const reread = readVisualStateFromStorage(tracked.storage)
      expect(reread.status).toBe('v2')
      expect(reread.state.composition).toEqual(composition)
      expect(reread.state.composition.params).toEqual({accent: '#legacy'})
      expect(reread.state.composition.paramsByScope).toEqual({phone: {accent: '#old-phone'}})
    } finally {
      stop()
    }

    const malformed = memoryStorage()
    malformed.values.set(
      VISUAL_STATE_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        revision: 2,
        intents: {version: 1, regions: {}, devices: {}, global: {}},
        composition: {version: 1, params: {accent: '#old'}, layouts: {}, instanceParams: ['phone']}
      })
    )
    expect(readVisualStateFromStorage(malformed.storage).status).toBe('corrupt')

    const legacy = memoryStorage()
    legacy.values.set(
      VISUAL_LEGACY_COMPOSITION_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        params: {accent: '#legacy'},
        layouts: {},
        paramsByScope: {floating: {accent: '#old-floating'}},
        instanceParams: {floating: {[key]: {accent: '#new-floating'}}}
      })
    )
    const legacyRead = readVisualStateFromStorage(legacy.storage)
    expect(legacyRead.status).toBe('legacy')
    expect(legacyRead.state.composition.params).toEqual({accent: '#legacy'})
    expect(legacyRead.state.composition.paramsByScope).toEqual({'desktop@floating': {accent: '#old-floating'}})
    expect(legacyRead.state.composition.instanceParams).toEqual({'desktop@floating': {[key]: {accent: '#new-floating'}}})
    expect(legacy.values.get(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toContain('floating')
  })

  test('diffs, scope summaries, scoped export/import and merge stay consistent and keep legacy originals exportable', () => {
    const world = singleInstantWorld()
    const snapshot = resolveSnapshot(world, {preset: 'alpha.pkg/presets/a'})
    const identity = identityFor(snapshot, {path: 'root/player.accessory', param: 'accent'})
    const entryKey = visualInstanceParamEntryKey(identity)!
    const base = emptyComposition({
      params: {accent: '#legacy'},
      paramsByScope: {phone: {accent: '#old-phone'}, tablet: {accent: '#old-tablet'}},
      instanceParams: {phone: {[entryKey]: {accent: '#phone'}}, tablet: {[entryKey]: {accent: '#tablet'}}}
    })
    const state = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {phone: {preset: {kind: 'plugin', ref: 'alpha.pkg/presets/a'}}}, global: {}}), base)
    const draft = withScopedDraftInstanceParam({...state, scope: 'device', device: 'phone', platform: 'ios'}, identity, '#phone-edited')
    expect(draft.composition.instanceParams?.phone?.[entryKey]?.accent).toBe('#phone-edited')
    expect(draft.composition.instanceParams?.tablet?.[entryKey]?.accent).toBe('#tablet')
    expect(draft.composition.params).toEqual({accent: '#legacy'})
    expect(draft.composition.paramsByScope).toEqual(base.paramsByScope)

    const diffs = diffVisualComposition(state, draft)
    expect(diffs).toEqual([
      expect.objectContaining({
        kind: 'instance-params',
        key: entryKey,
        param: 'accent',
        compositionRef: 'alpha.pkg/presets/a',
        target: 'layout:player',
        instancePath: 'root/player.accessory',
        contributionRef: 'alpha.pkg/widgets/dial',
        scope: 'phone',
        before: '#phone',
        after: '#phone-edited',
        ownerScope: 'phone'
      })
    ])
    expect(diffVisualCompositionByScope(state, draft).map(group => group.scope)).toEqual(['phone'])
    expect(changedVisualCompositionScopes(state, draft)).toEqual(['phone'])
    const scopes = listVisualCompositionScopes(draft)
    expect(scopes.find(item => item.scope === 'phone')).toMatchObject({instanceParams: true, params: true})
    expect(scopes.find(item => item.scope === 'tablet')).toMatchObject({instanceParams: true, params: true})
    expect(scopes.find(item => item.scope === 'global')).toMatchObject({instanceParams: false, params: true})

    const deviceExport = exportVisualCompositionScope(draft.intents, draft.composition, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(deviceExport.composition.params).toEqual({})
    expect(deviceExport.composition.paramsByScope).toEqual({phone: {accent: '#old-phone'}})
    expect(deviceExport.composition.instanceParams).toEqual({phone: {[entryKey]: {accent: '#phone-edited'}}})
    const deviceJson = JSON.stringify(deviceExport)
    expect(deviceJson).not.toContain('#tablet')
    expect(deviceJson).not.toContain('#legacy')

    const globalExport = exportVisualCompositionScope(draft.intents, draft.composition, {scope: 'global'})
    expect(globalExport.composition.params).toEqual({accent: '#legacy'})
    expect(globalExport.composition.paramsByScope).toBeUndefined()
    expect(globalExport.composition.instanceParams).toBeUndefined()
    const fullExport = exportVisualComposition(draft.intents, draft.composition)
    expect(fullExport.composition.params).toEqual({accent: '#legacy'})
    expect(fullExport.composition.paramsByScope).toEqual(base.paramsByScope)
    expect(fullExport.composition.instanceParams).toEqual(draft.composition.instanceParams)

    const parsed = parseVisualCompositionImport(JSON.stringify(fullExport))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.state.composition).toEqual(normalizeVisualComposition(draft.composition))

    const tampered = {
      ...fullExport,
      composition: {
        ...fullExport.composition,
        instanceParams: {
          phone: {
            [entryKey]: {accent: '#phone-edited', token: 'secret'},
            'bad|key': {accent: '#bad'},
            'alpha.pkg/presets/a|layout:player|root/player.accessory|alpha.pkg/widgets/dial|extra': {accent: '#bad'}
          }
        }
      }
    }
    const parsedTampered = parseVisualCompositionImport(JSON.stringify(tampered))
    expect(parsedTampered.ok).toBe(true)
    if (!parsedTampered.ok) return
    expect(parsedTampered.state.composition.instanceParams).toEqual({phone: {[entryKey]: {accent: '#phone-edited'}}})
    expect(parsedTampered.warnings.some(warning => warning.includes('实例参数覆盖'))).toBe(true)
    const dangerousInstanceParams = JSON.parse('{"__proto__":{}}') as Record<string, unknown>
    expect(parseVisualCompositionImport(JSON.stringify({...tampered, composition: {...tampered.composition, instanceParams: dangerousInstanceParams}})).ok).toBe(false)

    const imported = visualCompositionState(
      normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      emptyComposition({
        params: {accent: '#imported-legacy'},
        paramsByScope: {phone: {accent: '#imported-phone'}, tablet: {accent: '#imported-tablet'}},
        instanceParams: {phone: {[entryKey]: {accent: '#imported-instance'}}, tablet: {[entryKey]: {accent: '#imported-tablet-instance'}}}
      })
    )
    const merged = mergeVisualCompositionImport(state, imported, {scope: 'device', device: 'phone', platform: 'ios', sourceScope: 'tablet'})
    expect(merged.composition.params).toEqual({accent: '#legacy'})
    expect(merged.composition.paramsByScope).toEqual({phone: {accent: '#imported-tablet'}, tablet: {accent: '#old-tablet'}})
    expect(merged.composition.instanceParams).toEqual({phone: {[entryKey]: {accent: '#imported-tablet-instance'}}, tablet: {[entryKey]: {accent: '#tablet'}}})
    const mergedGlobal = mergeVisualCompositionImport(state, imported, {scope: 'global'})
    expect(mergedGlobal.composition.params).toEqual({accent: '#imported-legacy'})
    expect(mergedGlobal.composition.instanceParams).toEqual({phone: {[entryKey]: {accent: '#phone'}}, tablet: {[entryKey]: {accent: '#tablet'}}})
  })

  test('layout override clearing and builtin default reset preserve unrelated instance layers and history normalization', () => {
    const key = 'alpha.pkg/presets/a|layout:player|root/player.accessory|alpha.pkg/widgets/dial'
    const composition = normalizeVisualComposition({
      version: 1,
      params: {accent: '#legacy'},
      layouts: {'desktop|layout:player': {layoutRef: 'alpha.pkg/layouts/player', root: normalizeVisualLayoutTree({type: 'column', id: 'root', children: []})!}},
      paramsByScope: {desktop: {accent: '#desktop'}},
      instanceParams: {desktop: {[key]: {accent: '#instance'}}}
    })
    expect(composition.instanceParams).toEqual({desktop: {[key]: {accent: '#instance'}}})
    const history = withVisualCompositionHistoryState({intents: emptyVisualIntents(), composition})
    expect(history.composition.instanceParams).toEqual(composition.instanceParams)
    const tracked = memoryStorage()
    const stop = installVisualComposition({storage: tracked.storage})
    try {
      setVisualComposition(composition)
      const cleared = clearVisualLayoutOverride('layout:player', 'desktop')
      expect(cleared.layouts).toEqual({})
      expect(cleared.params).toEqual({accent: '#legacy'})
      expect(cleared.paramsByScope).toEqual({desktop: {accent: '#desktop'}})
      expect(cleared.instanceParams).toEqual({desktop: {[key]: {accent: '#instance'}}})
      expect(getVisualComposition().instanceParams).toEqual({desktop: {[key]: {accent: '#instance'}}})
    } finally {
      stop()
    }
  })
})

function instanceEntries(prefix: string, count: number, accent = '#000000'): Record<string, Record<string, string>> {
  const entries: Record<string, Record<string, string>> = {}
  for (let index = 0; index < count; index++) {
    entries[`alpha.pkg/presets/a|layout:player|root/${prefix}${index}|alpha.pkg/widgets/dial`] = {accent}
  }
  return entries
}

function ownerParams(count: number): Record<string, string> {
  const params: Record<string, string> = {}
  for (let index = 0; index < count; index++) params[`v${index}`] = '#000000'
  return params
}

function ownerKeys(prefix: string, count: number): Record<string, string> {
  const owners: Record<string, string> = {}
  for (let index = 0; index < count; index++) {
    owners[`v${index}`] = `alpha.pkg/presets/a|layout:player|root/${prefix}${index}|alpha.pkg/widgets/dial`
  }
  return owners
}

function stateWithComposition(composition: Parameters<typeof normalizeVisualComposition>[0]): VisualCompositionState {
  return visualCompositionState(emptyVisualIntents(), normalizeVisualComposition(composition))
}

function expectVisualImportError(action: () => unknown, code: string, messagePart = '预算') {
  let caught: unknown
  try {
    action()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(VisualCompositionImportError)
  const error = caught as VisualCompositionImportError
  expect(error.name).toBe('VisualCompositionImportError')
  expect(error.code).toBe(code)
  expect(error.message).toContain(messagePart)
}

describe('R48 import merge budget and atomic failure', () => {
  test('instance parameter merge rejects over-budget imports, accepts exact limit and replacement, and preserves every other scope', () => {
    const current = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {
        desktop: instanceEntries('desktop', VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE),
        tablet: instanceEntries('tablet', VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE)
      }
    })
    expect(Object.values(current.composition.instanceParams ?? {}).reduce((sum, scope) => sum + Object.keys(scope).length, 0)).toBe(VISUAL_INSTANCE_PARAM_MAX_ENTRIES)
    const importedPhone = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {phone: instanceEntries('phone', 1, '#111111')}
    })
    const currentSnapshot = JSON.stringify(current)
    expectVisualImportError(() => mergeVisualCompositionImport(current, importedPhone, {scope: 'device', device: 'phone', platform: 'ios'}), 'instance-params-over-budget')
    expect(JSON.stringify(current)).toBe(currentSnapshot)

    // Exactly at the total limit: 64 + 63 existing entries plus one imported phone entry.
    const atLimit = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {
        desktop: instanceEntries('desktop', 64),
        tablet: instanceEntries('tablet', 63)
      }
    })
    const mergedAtLimit = mergeVisualCompositionImport(atLimit, importedPhone, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.values(mergedAtLimit.composition.instanceParams ?? {}).reduce((sum, scope) => sum + Object.keys(scope).length, 0)).toBe(VISUAL_INSTANCE_PARAM_MAX_ENTRIES)
    expect(mergedAtLimit.composition.instanceParams?.desktop).toEqual(atLimit.composition.instanceParams?.desktop)
    expect(mergedAtLimit.composition.instanceParams?.tablet).toEqual(atLimit.composition.instanceParams?.tablet)
    expect(mergedAtLimit.composition.instanceParams?.phone).toEqual(importedPhone.composition.instanceParams?.phone)

    // One entry over the limit: 64 + 63 existing entries plus two imported phone entries.
    const overByOne = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {phone: instanceEntries('phone', 2, '#222222')}
    })
    const atLimitSnapshot = JSON.stringify(atLimit)
    expectVisualImportError(() => mergeVisualCompositionImport(atLimit, overByOne, {scope: 'device', device: 'phone', platform: 'ios'}), 'instance-params-over-budget')
    expect(JSON.stringify(atLimit)).toBe(atLimitSnapshot)

    // Replacing an existing scope removes its old entries before counting the new ones.
    const replaceCurrent = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {
        desktop: instanceEntries('desktop', 64),
        tablet: instanceEntries('tablet', 60),
        phone: instanceEntries('phone-old', 4)
      }
    })
    const replacement = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {phone: instanceEntries('phone-new', 4, '#333333')}
    })
    const replaced = mergeVisualCompositionImport(replaceCurrent, replacement, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.values(replaced.composition.instanceParams ?? {}).reduce((sum, scope) => sum + Object.keys(scope).length, 0)).toBe(VISUAL_INSTANCE_PARAM_MAX_ENTRIES)
    expect(replaced.composition.instanceParams?.phone).toEqual(replacement.composition.instanceParams?.phone)
    expect(replaced.composition.instanceParams?.desktop).toEqual(replaceCurrent.composition.instanceParams?.desktop)
    expect(replaced.composition.instanceParams?.tablet).toEqual(replaceCurrent.composition.instanceParams?.tablet)

    const tooLargeReplacement = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {phone: instanceEntries('phone-too-large', 5, '#444444')}
    })
    const replaceSnapshot = JSON.stringify(replaceCurrent)
    expectVisualImportError(() => mergeVisualCompositionImport(replaceCurrent, tooLargeReplacement, {scope: 'device', device: 'phone', platform: 'ios'}), 'instance-params-over-budget')
    expect(JSON.stringify(replaceCurrent)).toBe(replaceSnapshot)

    // A legitimate clear removes only the target scope and keeps every other device/window intact.
    const clearPhone = stateWithComposition({version: 1, params: {}, layouts: {}})
    const cleared = mergeVisualCompositionImport(replaceCurrent, clearPhone, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(cleared.composition.instanceParams?.phone).toBeUndefined()
    expect(cleared.composition.instanceParams?.desktop).toEqual(replaceCurrent.composition.instanceParams?.desktop)
    expect(cleared.composition.instanceParams?.tablet).toEqual(replaceCurrent.composition.instanceParams?.tablet)

    // Window scopes use the same atomic budget check and legacy floating alias replacement.
    const windowCurrent = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {
        desktop: instanceEntries('desktop', 64),
        tablet: instanceEntries('tablet', 62),
        'desktop@floating': instanceEntries('window-old', 2)
      }
    })
    const windowOverflow = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {'desktop@floating': instanceEntries('window-new', 3, '#555555')}
    })
    const windowSnapshot = JSON.stringify(windowCurrent)
    expectVisualImportError(() => mergeVisualCompositionImport(windowCurrent, windowOverflow, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'}), 'instance-params-over-budget')
    expect(JSON.stringify(windowCurrent)).toBe(windowSnapshot)
    const windowReplacement = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      instanceParams: {'desktop@floating': instanceEntries('window-replaced', 2, '#666666')}
    })
    const replacedWindow = mergeVisualCompositionImport(windowCurrent, windowReplacement, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    expect(replacedWindow.composition.instanceParams?.['desktop@floating']).toEqual(windowReplacement.composition.instanceParams?.['desktop@floating'])
    expect(replacedWindow.composition.instanceParams?.desktop).toEqual(windowCurrent.composition.instanceParams?.desktop)
    expect(replacedWindow.composition.instanceParams?.tablet).toEqual(windowCurrent.composition.instanceParams?.tablet)
  })

  test('instance parameter merge rejects a 33rd device/window scope instead of truncating existing scopes', () => {
    const scopes: Record<string, Record<string, Record<string, string>>> = {}
    for (let index = 0; index < VISUAL_INSTANCE_PARAM_MAX_SCOPES; index++) scopes[`device${index}`] = instanceEntries(`scope${index}`, 1)
    const current = stateWithComposition({version: 1, params: {}, layouts: {}, instanceParams: scopes})
    expect(Object.keys(current.composition.instanceParams ?? {})).toHaveLength(VISUAL_INSTANCE_PARAM_MAX_SCOPES)
    const importedPhone = stateWithComposition({version: 1, params: {}, layouts: {}, instanceParams: {phone: instanceEntries('new-phone', 1)}})
    const snapshot = JSON.stringify(current)
    expectVisualImportError(() => mergeVisualCompositionImport(current, importedPhone, {scope: 'device', device: 'phone', platform: 'ios'}), 'instance-params-over-budget')
    expect(JSON.stringify(current)).toBe(snapshot)

    // Replacing an existing scope at the scope limit stays valid.
    const replacement = stateWithComposition({version: 1, params: {}, layouts: {}, instanceParams: {device0: instanceEntries('replaced', 1, '#777777')}})
    const replaced = mergeVisualCompositionImport(current, replacement, {scope: 'device', device: 'device0', platform: 'ios'})
    expect(Object.keys(replaced.composition.instanceParams ?? {})).toHaveLength(VISUAL_INSTANCE_PARAM_MAX_SCOPES)
    expect(replaced.composition.instanceParams?.device0).toEqual(replacement.composition.instanceParams?.device0)
    for (let index = 1; index < VISUAL_INSTANCE_PARAM_MAX_SCOPES; index++) {
      expect(replaced.composition.instanceParams?.[`device${index}`]).toEqual(current.composition.instanceParams?.[`device${index}`])
    }
  })

  test('legacy ownership merge rejects over-budget owner locks atomically and preserves replacement and other device/window locks', () => {
    const current = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      paramsByScope: {
        desktop: ownerParams(32),
        tablet: ownerParams(31),
        phone: {v0: '#phone-old'}
      },
      legacyParamOwners: {
        desktop: ownerKeys('desktop-owner', 32),
        tablet: ownerKeys('tablet-owner', 31),
        phone: {v0: 'alpha.pkg/presets/a|layout:player|root/phone-old|alpha.pkg/widgets/dial'}
      }
    })
    expect(Object.values(current.composition.legacyParamOwners ?? {}).reduce((sum, scope) => sum + Object.keys(scope).length, 0)).toBe(64)

    // Replacement drops the old phone owner and stays at the 64-entry limit.
    const replacement = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      paramsByScope: {phone: {v1: '#phone-new'}},
      legacyParamOwners: {phone: {v1: 'alpha.pkg/presets/a|layout:player|root/phone-new|alpha.pkg/widgets/dial'}}
    })
    const replaced = mergeVisualCompositionImport(current, replacement, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(replaced.composition.legacyParamOwners?.phone).toEqual(replacement.composition.legacyParamOwners?.phone)
    expect(replaced.composition.legacyParamOwners?.desktop).toEqual(current.composition.legacyParamOwners?.desktop)
    expect(replaced.composition.legacyParamOwners?.tablet).toEqual(current.composition.legacyParamOwners?.tablet)

    // Two new owners at the same replacement exceed the limit by one and preserve the current state.
    const overByOne = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      paramsByScope: {phone: {v1: '#phone-new', v2: '#phone-new-2'}},
      legacyParamOwners: {
        phone: {
          v1: 'alpha.pkg/presets/a|layout:player|root/phone-new1|alpha.pkg/widgets/dial',
          v2: 'alpha.pkg/presets/a|layout:player|root/phone-new2|alpha.pkg/widgets/dial'
        }
      }
    })
    const snapshot = JSON.stringify(current)
    expectVisualImportError(() => mergeVisualCompositionImport(current, overByOne, {scope: 'device', device: 'phone', platform: 'ios'}), 'legacy-param-owners-over-budget')
    expect(JSON.stringify(current)).toBe(snapshot)

    // Exact limit on a new window scope keeps all device/window locks unchanged.
    const atLimit = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      paramsByScope: {desktop: ownerParams(32), 'desktop@floating': ownerParams(31)},
      legacyParamOwners: {desktop: ownerKeys('desktop-owner', 32), 'desktop@floating': ownerKeys('window-owner', 31)}
    })
    const importedWindow = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      paramsByScope: {phone: {v0: '#phone'}},
      legacyParamOwners: {phone: {v0: 'alpha.pkg/presets/a|layout:player|root/phone-owner|alpha.pkg/widgets/dial'}}
    })
    const mergedWindow = mergeVisualCompositionImport(atLimit, importedWindow, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.values(mergedWindow.composition.legacyParamOwners ?? {}).reduce((sum, scope) => sum + Object.keys(scope).length, 0)).toBe(64)
    expect(mergedWindow.composition.legacyParamOwners?.phone).toEqual(importedWindow.composition.legacyParamOwners?.phone)
    expect(mergedWindow.composition.legacyParamOwners?.desktop).toEqual(atLimit.composition.legacyParamOwners?.desktop)
    expect(mergedWindow.composition.legacyParamOwners?.['desktop@floating']).toEqual(atLimit.composition.legacyParamOwners?.['desktop@floating'])
  })

  test('other merged tables reject over-budget imports instead of silently truncating scopes, layouts or adjustments', () => {
    const scopeKeys = Array.from({length: 63}, (_, index) => `device${index}`)
    const scopedParams: Record<string, Record<string, string>> = {}
    for (const key of scopeKeys) scopedParams[key] = {accent: '#000000'}
    const paramsCurrent = stateWithComposition({version: 1, params: {}, layouts: {}, paramsByScope: {...scopedParams, phone: {accent: '#old'}}})
    expect(Object.keys(paramsCurrent.composition.paramsByScope ?? {})).toHaveLength(64)
    const importedParams = stateWithComposition({version: 1, params: {}, layouts: {}, paramsByScope: {phone: {accent: '#new'}}})
    const replacedParams = mergeVisualCompositionImport(paramsCurrent, importedParams, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.keys(replacedParams.composition.paramsByScope ?? {})).toHaveLength(64)
    expect(replacedParams.composition.paramsByScope?.phone).toEqual({accent: '#new'})
    for (const key of scopeKeys) expect(replacedParams.composition.paramsByScope?.[key]).toEqual(paramsCurrent.composition.paramsByScope?.[key])
    const paramsCurrent63 = stateWithComposition({version: 1, params: {}, layouts: {}, paramsByScope: scopedParams})
    const importedNewScope = stateWithComposition({version: 1, params: {}, layouts: {}, paramsByScope: {phone: {accent: '#new'}}})
    const paramsAtLimit = mergeVisualCompositionImport(paramsCurrent63, importedNewScope, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.keys(paramsAtLimit.composition.paramsByScope ?? {})).toHaveLength(64)
    expect(paramsAtLimit.composition.paramsByScope?.phone).toEqual({accent: '#new'})
    for (const key of scopeKeys) expect(paramsAtLimit.composition.paramsByScope?.[key]).toEqual(scopedParams[key])
    const paramsScopes64: Record<string, Record<string, string>> = {...scopedParams, device63: {accent: '#extra'}}
    const paramsCurrent64 = stateWithComposition({version: 1, params: {}, layouts: {}, paramsByScope: paramsScopes64})
    const paramsSnapshot = JSON.stringify(paramsCurrent63)
    expectVisualImportError(() => mergeVisualCompositionImport(paramsCurrent64, importedNewScope, {scope: 'device', device: 'phone', platform: 'ios'}), 'params-by-scope-over-budget')
    expect(JSON.stringify(paramsCurrent63)).toBe(paramsSnapshot)

    const layoutRoot = normalizeVisualLayoutTree({type: 'column', id: 'root', children: []})!
    const layoutOverride = {layoutRef: 'alpha.pkg/layouts/player', root: layoutRoot}
    const layouts: Record<string, typeof layoutOverride> = {}
    for (let index = 0; index < 31; index++) layouts[`device${index}|layout:player`] = layoutOverride
    layouts['phone|layout:player'] = layoutOverride
    const layoutsCurrent = stateWithComposition({version: 1, params: {}, layouts: {...layouts}})
    expect(Object.keys(layoutsCurrent.composition.layouts)).toHaveLength(32)
    const importedLayout = stateWithComposition({version: 1, params: {}, layouts: {'phone|layout:player': layoutOverride}})
    const replacedLayouts = mergeVisualCompositionImport(layoutsCurrent, importedLayout, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.keys(replacedLayouts.composition.layouts)).toHaveLength(32)
    for (let index = 0; index < 31; index++) expect(replacedLayouts.composition.layouts[`device${index}|layout:player`]).toEqual(layoutOverride)
    const layouts63: Record<string, typeof layoutOverride> = {}
    for (let index = 0; index < 32; index++) layouts63[`device${index}|layout:player`] = layoutOverride
    const layoutsCurrent32 = stateWithComposition({version: 1, params: {}, layouts: layouts63})
    const importedExtraLayout = stateWithComposition({version: 1, params: {}, layouts: {'phone|layout:player': layoutOverride}})
    expectVisualImportError(() => mergeVisualCompositionImport(layoutsCurrent32, importedExtraLayout, {scope: 'device', device: 'phone', platform: 'ios'}), 'layouts-over-budget')

    const adjustment = {op: 'hide' as const, region: 'player.title'}
    const adjustments: Record<string, readonly {readonly op: 'hide'; readonly region: string}[]> = {}
    for (let index = 0; index < 63; index++) adjustments[`device${index}|layout:player|alpha.pkg/layouts/player`] = [adjustment]
    adjustments['phone|layout:player|alpha.pkg/layouts/player'] = [adjustment]
    const adjustmentsCurrent = stateWithComposition({version: 1, params: {}, layouts: {}, adjustments})
    expect(Object.keys(adjustmentsCurrent.composition.adjustments ?? {})).toHaveLength(64)
    const importedAdjustment = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      adjustments: {'phone|layout:player|alpha.pkg/layouts/player': [{op: 'hide', region: 'player.volume'}]}
    })
    const replacedAdjustments = mergeVisualCompositionImport(adjustmentsCurrent, importedAdjustment, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(Object.keys(replacedAdjustments.composition.adjustments ?? {})).toHaveLength(64)
    expect(replacedAdjustments.composition.adjustments?.['phone|layout:player|alpha.pkg/layouts/player']).toEqual([{op: 'hide', region: 'player.volume'}])
    for (let index = 0; index < 63; index++) {
      expect(replacedAdjustments.composition.adjustments?.[`device${index}|layout:player|alpha.pkg/layouts/player`]).toEqual([adjustment])
    }
    const adjustments64: Record<string, readonly {readonly op: 'hide'; readonly region: string}[]> = {}
    for (let index = 0; index < 64; index++) adjustments64[`device${index}|layout:player|alpha.pkg/layouts/player`] = [adjustment]
    const adjustmentsCurrent64 = stateWithComposition({version: 1, params: {}, layouts: {}, adjustments: adjustments64})
    const importedExtraAdjustment = stateWithComposition({
      version: 1,
      params: {},
      layouts: {},
      adjustments: {'phone|layout:player|alpha.pkg/layouts/player': [adjustment]}
    })
    expectVisualImportError(() => mergeVisualCompositionImport(adjustmentsCurrent64, importedExtraAdjustment, {scope: 'device', device: 'phone', platform: 'ios'}), 'adjustments-over-budget')
  })

  test('import parser rejects over-budget R48 tables instead of dropping them with a warning', () => {
    const overInstanceParams = {
      kind: 'bilimusic.composition',
      schema: 1,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {
        version: 1,
        params: {},
        layouts: {},
        instanceParams: {
          desktop: instanceEntries('desktop', 64),
          tablet: instanceEntries('tablet', 64),
          phone: instanceEntries('phone', 1)
        }
      }
    }
    const parsed = parseVisualCompositionImport(JSON.stringify(overInstanceParams))
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('预算')

    const overOwners = {
      kind: 'bilimusic.composition',
      schema: 1,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {
        version: 1,
        params: {},
        layouts: {},
        paramsByScope: {desktop: ownerParams(32), tablet: ownerParams(32), phone: ownerParams(1)},
        legacyParamOwners: {
          desktop: ownerKeys('desktop-owner', 32),
          tablet: ownerKeys('tablet-owner', 32),
          phone: {v0: 'alpha.pkg/presets/a|layout:player|root/phone-owner|alpha.pkg/widgets/dial'}
        }
      }
    }
    const parsedOwners = parseVisualCompositionImport(JSON.stringify(overOwners))
    expect(parsedOwners.ok).toBe(false)
    if (!parsedOwners.ok) expect(parsedOwners.reason).toContain('预算')
  })
})

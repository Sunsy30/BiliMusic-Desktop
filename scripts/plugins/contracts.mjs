// Declarative wire shapes shared by the SDK, host and testkit. References
// must point backwards so construction is bounded even for malformed input.
export const minimumApp = '0.6.0'
export const protocols = {'bilimusic.content.browse': 1, 'bilimusic.content.resolve': 1, 'standard-ui': 2, 'standard-navigation': 1, 'player.queue-entries': 1}
export const limits = {pageEntries: 200, batchBytes: 65536, unacknowledged: 4, nodes: 4096, depth: 32, icons: 64, navigationDepth: 8, navigationBytes: 131072}
export const standardUiFeatures = ['standard-ui.layout', 'standard-ui.display', 'standard-ui.icons', 'standard-ui.input', 'standard-ui.overlay', 'standard-ui.controls', 'standard-ui.menu']
// Theme mapping slots stay stable for extension icon themes; the host icon
// reference whitelist excludes slots that only themes resolve.
export const iconThemeSlots = [
  'activity',
  'album',
  'arrow-down',
  'arrow-down-to-line',
  'arrow-down-up',
  'arrow-left',
  'arrow-right',
  'arrow-up',
  'arrow-up-circle',
  'arrow-up-down',
  'arrow-up-from-line',
  'arrow-up-right',
  'audio-lines',
  'bookmark',
  'bookmark-plus',
  'calendar-days',
  'captions',
  'chart-no-axes-column',
  'chart-no-axes-column-increasing',
  'check',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'circle-alert',
  'circle-check',
  'clipboard-paste',
  'clock',
  'cloud',
  'columns2',
  'copy',
  'disc',
  'download',
  'expand',
  'external-link',
  'eye',
  'eye-off',
  'file-audio',
  'file-text',
  'filter',
  'flame',
  'folder',
  'folder-heart',
  'folder-input',
  'folder-open',
  'folder-pattern-1',
  'folder-pattern-2',
  'folder-pattern-3',
  'folder-pattern-4',
  'folder-pattern-5',
  'folder-pattern-6',
  'folder-pattern-7',
  'folder-pattern-8',
  'folder-output',
  'folder-plus',
  'folder-sync',
  'gauge',
  'globe',
  'grip-horizontal',
  'grip-vertical',
  'hard-drive',
  'headphones',
  'heart',
  'history',
  'home',
  'image',
  'image-plus',
  'info',
  'keyboard',
  'languages',
  'layers',
  'library',
  'link2',
  'list-checks',
  'list-music',
  'list-ordered',
  'list-plus',
  'list-tree',
  'list-video',
  'loader',
  'locate-fixed',
  'lock',
  'log-in',
  'log-out',
  'maximize',
  'menu',
  'message-circle',
  'message-square-plus',
  'message-square-text',
  'minimize',
  'minus',
  'monitor',
  'monitor-play',
  'moon',
  'more-horizontal',
  'more-vertical',
  'move',
  'music',
  'palette',
  'panel-bottom-close',
  'pause',
  'pencil',
  'picture-in-picture',
  'play',
  'plus',
  'power',
  'puzzle',
  'qr-code',
  'radio',
  'refresh',
  'repeat',
  'repeat-1',
  'rotate-ccw',
  'rotate-cw',
  'scan-search',
  'search',
  'search-x',
  'send',
  'settings',
  'settings2',
  'shapes',
  'share',
  'shield-check',
  'shuffle',
  'skip-back',
  'skip-forward',
  'sliders',
  'smartphone',
  'smile',
  'sparkles',
  'square',
  'square-check',
  'star',
  'sun',
  'theme-system',
  'timer',
  'trash',
  'triangle-alert',
  'tv',
  'tv-minimal-play',
  'type',
  'unlink2',
  'unlock',
  'user',
  'user-minus',
  'user-plus',
  'volume',
  'volume-x',
  'wand-sparkles',
  'waves',
  'x',
  'zap'
]
const themeOnlyIconSlots = new Set(['theme-system', ...Array.from({length: 8}, (_, index) => `folder-pattern-${index + 1}`)])
export const hostIconSlots = iconThemeSlots.filter(slot => !themeOnlyIconSlots.has(slot))
const choice = (...values) => ({values})
const list = (items, max, min = 0) => ({items, min, max})
const object = (required, optional = {}) => ({required, optional})
const union = (...variants) => ({variants})
const refine = (shape, rule) => ({...shape, rule})
const text = (max = 512, min = 1) => ({text: max, min})
const count = (max = Number.MAX_SAFE_INTEGER, min = 0) => ({integer: max, min})
const num = (min, max) => ({number: {min, max}})
const windowColor = {color: true}
const signedCount = (min, max) => ({integer: max, min})
const id = 'localId'
const ref = 'handle'
const flag = 'bool'
const revision = ref
const name = text(160)
const skeleton = choice('list', 'detail', 'grid')
const presentation = choice('page', 'panel', 'dialog')
const position = union(choice('next', 'last'), count())
const icon = 'IconReference'
// v1 sent arbitrary local slot names. Current authors still see the strict IconReference type.
const legacyIcon = 'legacyIcon'
const space = choice('none', 'small', 'medium', 'large')
const tone = choice('primary', 'secondary', 'accent', 'danger')
const align = choice('start', 'center', 'end', 'stretch')
const justify = choice('start', 'center', 'end', 'between')
const label = text(512)
const common = {id, title: name, presentation}
const video = object({provider: choice('bilibili'), videoId: 'videoId'}, {partId: 'partId', part: count(1_000_000, 1)})
const entry = {sourceEntryId: ref, title: label}
const display = {artists: list(text(200), 48), album: label, artwork: ref, durationMs: count(), subtitle: label}
const scope = {directory: ref, listRevision: revision}
const candidate = union(object({kind: choice('source'), source: video}), object({kind: choice('track'), track: ref}))
const queue = {queueId: ref, revision}
const pending = choice('pending', 'resolving', 'unavailable')
const queueRow = {queueEntryId: ref, sourceEntryId: ref, title: label, bindingVersion: count()}
const identity = {page: ref, sequence: count(), revision}
const node = count(2147483647, 1)
const parent = count(2147483647)
const op = (kind, fields) => object({kind: choice(kind), ...fields})
const component = (props, events = [], children = false, capability) => ({props, events, children, capability})
export const components = {
  Stack: component(object({}, {direction: choice('row', 'column'), gap: space, padding: space, align, justify, wrap: flag, grow: flag}), [], true),
  Grid: component(union(object({columns: count(12, 1)}, {gap: space, align}), object({minColumnWidth: count(600, 80)}, {gap: space, align})), [], true),
  Text: component(
    object(
      {value: text(4096, 0)},
      {tone, lines: count(8, 1), variant: choice('display', 'heading', 'title', 'body', 'label', 'caption', 'eyebrow'), weight: choice('normal', 'medium', 'semibold', 'bold'), align: choice('start', 'center', 'end'), nowrap: flag, headingLevel: count(4, 2), semantic: choice('time'), accessibleLabel: label}
    )
  ),
  Button: component(object({label}, {icon: legacyIcon, disabled: flag, tone, variant: choice('default', 'primary', 'secondary', 'ghost', 'danger'), size: choice('compact', 'default'), full: flag, busy: flag, accessibleLabel: label}), ['press']),
  Input: component(
    refine(
      object(
        {label, value: text(4096, 0)},
        {
          placeholder: label,
          disabled: flag,
          labelPosition: choice('hidden', 'above'),
          draftOwner: choice('host', 'plugin'),
          resetKey: union(text(160, 1), count(2147483647, 0)),
          maxLength: count(4096, 0),
          clearable: flag,
          leadingIcon: icon,
          autofocus: flag,
          description: label,
          invalid: flag,
          inputMode: choice('text', 'search', 'numeric'),
          enterKeyHint: choice('search', 'go', 'send', 'done'),
          autoComplete: choice('off', 'on')
        }
      ),
      'inputLength'
    ),
    ['input', 'submit', 'clear']
  ),
  Tabs: component(object({items: list(object({id, label}), 32, 1), selected: id}), ['change']),
  Skeleton: component(object({variant: skeleton}, {rows: count(20, 1)})),
  Artwork: component(object({artwork: ref, label}, {shape: choice('cover', 'avatar')})),
  TrackRow: component(object({snapshot: ref, sourceEntryId: ref}, {rank: count()}), ['press', 'menu', 'selectVideo'], false, 'bilimusic.content.browse'),
  TrackList: component(object({snapshot: ref}, {ranked: flag}), ['range', 'press', 'menu', 'selectVideo'], false, 'bilimusic.content.browse'),
  VideoPicker: component(object({snapshot: ref, sourceEntryId: ref}), ['select', 'cancel'], false, 'catalog.search'),
  Menu: component(object({label, items: list(object({id, label}, {icon: legacyIcon, disabled: flag, description: label, tone: choice('default', 'danger'), checked: flag}), 32, 1)}, {title: label, description: label, trigger: object({}, {icon, label, iconOnly: flag})}), ['select']),
  Status: component(object({state: choice('loading', 'empty', 'error', 'stale', 'ready')}, {message: label, busy: flag, role: choice('status', 'alert')}), ['retry', 'refresh']),
  Progress: component(refine(object({}, {state: choice('idle', 'indeterminate', 'determinate'), completed: count(2147483647), total: count(2147483647, 1), label, message: label}), 'progress'), []),
  Divider: component(object({}, {orientation: choice('horizontal', 'vertical')})),
  Surface: component(object({}, {variant: choice('plain', 'card', 'group', 'featured', 'inset', 'accent'), padding: space}), [], true),
  Notice: component(object({tone: choice('info', 'success', 'warning', 'error')}, {title: label, message: label, icon}), [], true),
  Badge: component(object({label}, {tone: choice('neutral', 'accent', 'success', 'warning', 'danger', 'info'), icon, variant: choice('soft', 'outline', 'solid')})),
  Icon: component(object({icon}, {label: text(160, 1), size: choice('small', 'medium', 'large'), tone})),
  IconButton: component(object({icon, label}, {tone: choice('default', 'ghost', 'danger'), disabled: flag, busy: flag, size: choice('compact', 'default')}), ['press']),
  Pressable: component(object({label}, {disabled: flag, current: flag}), ['press', 'doublePress'], true),
  Dialog: component(
    object(
      {title: text(512, 1)},
      {
        description: label,
        presentation: choice('auto', 'dialog', 'sheet'),
        dismissible: flag,
        scroll: choice('body', 'panel')
      }
    ),
    ['dismiss'],
    true
  ),
  DialogFooter: component(object({}), [], true)
}
export const shapes = {
  IconReference: union(object({kind: choice('host'), id: choice(...hostIconSlots)}), object({kind: choice('plugin'), id})),
  IconDeclaration: object({id, entry: 'vectorPath', name: id}),
  ViewDeclaration: union(
    object({...common, entry: 'htmlPath'}, {renderer: choice('webview'), skeleton, icon: legacyIcon}),
    object({...common, renderer: choice('standard'), registration: id, uiEntry: 'uiPath'}, {skeleton, icon: legacyIcon, fallback: id, components: list(choice(...Object.keys(components)), Object.keys(components).length, 1)})
  ),
  BrowseRequest: object({directory: ref}, {sort: id, filters: list(object({key: id, value: label}), 32), listRevision: revision, cursor: ref, limit: count(limits.pageEntries, 1), orderOffset: count(), entries: list(ref, 32, 1)}),
  ContentPlayback: union(candidate, object({kind: choice('resolve'), resolver: id}), object({kind: choice('match'), title: label, artists: list(text(200), 48)}, {durationMs: count(), album: label})),
  ContentEntry: object(entry, {...display, rank: count(999999, 1), artistCredit: text(8192), artworkUrls: list(text(2048), 3, 1), playback: 'ContentPlayback', directory: ref}),
  BrowseResult: object({...scope, items: list('ContentEntry', limits.pageEntries), reread: flag}, {next: ref, total: count(), continuous: flag, order: object({offset: count(), ids: list(ref, limits.pageEntries), digest: text(64, 64)})}),
  ResolveRequest: object({...scope, sourceEntryId: ref, purpose: choice('play', 'prefetch', 'manual')}),
  ResolveCandidate: candidate,
  ResolveResult: union(op('candidates', {items: list('ResolveCandidate', 50, 1)}), op('unavailable', {}), candidate),
  PlayListRequest: object({snapshot: ref, sourceEntryId: ref}),
  QueuePosition: object(queue, {current: ref}),
  QueueEntry: union(object({...queueRow, status: pending}, display), object({...queueRow, status: choice('ready'), track: ref}, display)),
  QueueEntries: object({...queue, items: list('QueueEntry', limits.pageEntries)}, {current: ref, next: ref}),
  QueueEntryEdit: union(op('addList', {snapshot: ref, where: position}), op('moveEntry', {queueEntryId: ref, where: position}), op('removeEntries', {entryIds: list(ref, 2000, 1)})),
  ...Object.fromEntries(Object.entries(components).map(([key, value]) => [key + 'Props', value.props])),
  StandardNode: union(...Object.keys(components).map(key => object({component: choice(key), props: key + 'Props'}))),
  StandardChange: union(
    op('create', {node, value: 'StandardNode'}),
    op('insert', {parent, node, index: count(limits.nodes)}),
    op('move', {parent, node, index: count(limits.nodes)}),
    op('remove', {node}),
    op('text', {node, value: text(4096, 0)}),
    op('update', {node, value: 'StandardNode'}),
    op('listen', {node, event: 'eventId', action: ref}),
    op('unlisten', {node, event: 'eventId'})
  ),
  StandardBatch: object({...identity, baseRevision: revision, changes: list('StandardChange', limits.nodes, 1)}),
  StandardReply: union(op('ack', identity), op('resync', identity)),
  WindowRect: object({x: signedCount(-100000, 100000), y: signedCount(-100000, 100000)}, {width: signedCount(240, 1600), height: signedCount(120, 900)}),
  WindowLineWord: object({text: text(64, 0), startTimeMs: count(86_400_000), endTimeMs: count(86_400_000)}),
  WindowLine: object({timeMs: count(86_400_000), text: text(2048, 0)}, {endTimeMs: count(86_400_000), translation: text(2048, 0), words: list('WindowLineWord', 256, 0)}),
  WindowFrame: object(
    {lines: list('WindowLine', 400, 0), position: num(0, 86_400)},
    {
      id: text(128, 0),
      title: text(200, 0),
      artist: text(200, 0),
      rate: num(0.25, 4),
      playing: flag,
      biasMs: num(-60_000, 60_000),
      theme: choice('light', 'dark'),
      fontSize: count(48, 18),
      activeColor: windowColor,
      inactiveColor: windowColor,
      alignment: choice('edges', 'center'),
      language: choice('original', 'translation', 'bilingual'),
      subtitles: flag
    }
  ),
  WindowOpenInput: object({area: choice('floating-lyrics')}, {position: 'WindowRect', alwaysOnTop: flag, clickThrough: flag, transparent: flag})
}

export const examples = {
  BrowseRequest: {directory: 'songs', sort: 'rank', limit: 50},
  BrowseResult: {directory: 'songs', listRevision: 'v1', items: [{sourceEntryId: 'row-7', title: 'Song', rank: 7, artistCredit: 'A / B', artworkUrls: ['https://images.example.com/7.jpg'], playback: {kind: 'resolve', resolver: 'music'}}], reread: true, total: 1},
  ResolveRequest: {directory: 'songs', listRevision: 'v1', sourceEntryId: 'row-7', purpose: 'play'},
  ResolveResult: {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890', part: 1}},
  PlayListRequest: {snapshot: 'snapshot-1', sourceEntryId: 'row-7'},
  QueuePosition: {queueId: 'q', revision: 'r1', current: 'item-1'},
  QueueEntries: {queueId: 'q', revision: 'r1', items: [{queueEntryId: 'item-1', sourceEntryId: 'row-7', title: 'Song', bindingVersion: 0, status: 'pending'}]},
  QueueEntryEdit: {kind: 'addList', snapshot: 'snapshot-1', where: 'next'},
  WindowOpenInput: {area: 'floating-lyrics', position: {x: 120, y: 120, width: 720, height: 176}, alwaysOnTop: true, clickThrough: false, transparent: true},
  WindowFrame: {id: 'track-1', title: 'Song', artist: 'Singer', lines: [{timeMs: 0, endTimeMs: 2000, text: 'Hello'}], position: 0, rate: 1, playing: true, biasMs: 0, theme: 'dark'},
  StandardBatch: {
    page: 'page-1',
    sequence: 1,
    baseRevision: 'v0',
    revision: 'v1',
    changes: [
      {kind: 'create', node: 1, value: {component: 'Button', props: {label: 'Play'}}},
      {kind: 'insert', parent: 0, node: 1, index: 0},
      {
        kind: 'create',
        node: 2,
        value: {
          component: 'Input',
          props: {
            label: '搜索歌曲',
            value: '',
            placeholder: '输入关键词',
            labelPosition: 'hidden',
            resetKey: 0,
            maxLength: 64,
            clearable: true,
            leadingIcon: {kind: 'host', id: 'search'},
            autofocus: true,
            description: '输入关键词后按回车搜索',
            invalid: false,
            inputMode: 'search',
            enterKeyHint: 'search',
            autoComplete: 'off'
          }
        }
      },
      {kind: 'insert', parent: 0, node: 2, index: 1},
      {kind: 'create', node: 3, value: {component: 'Dialog', props: {title: '编辑名称', description: '修改后保存', presentation: 'auto', dismissible: true, scroll: 'body'}}},
      {kind: 'create', node: 4, value: {component: 'Input', props: {label: '名称', value: '', autofocus: true}}},
      {kind: 'create', node: 5, value: {component: 'DialogFooter', props: {}}},
      {kind: 'create', node: 6, value: {component: 'Button', props: {label: '取消', tone: 'secondary'}}},
      {kind: 'insert', parent: 3, node: 4, index: 0},
      {kind: 'insert', parent: 3, node: 5, index: 1},
      {kind: 'insert', parent: 5, node: 6, index: 0},
      {kind: 'insert', parent: 0, node: 3, index: 2},
      {kind: 'create', node: 7, value: {component: 'Progress', props: {state: 'determinate', completed: 3, total: 10, label: '匹配进度', message: '已完成 3 / 10'}}},
      {kind: 'insert', parent: 0, node: 7, index: 3},
      {kind: 'create', node: 8, value: {component: 'Status', props: {state: 'error', message: '匹配失败', busy: false, role: 'alert'}}},
      {kind: 'insert', parent: 0, node: 8, index: 4}
    ]
  },
  StandardReply: {kind: 'ack', page: 'page-1', sequence: 1, revision: 'v1'}
}

// Portable cases consumed by the host, CLI, native installer and external testkit.
const classic = {id: 'classic', title: 'Simple', presentation: 'page', entry: 'views/home.html'}
const standard = {id: 'songs', title: 'Songs', presentation: 'page', renderer: 'standard', registration: 'home', uiEntry: 'code/ui.js', components: ['TrackList', 'Button'], skeleton: 'list'}
const icons = [{id: 'chart', entry: 'icons/list.json', name: 'bars'}]
const slot = {id: 'chart', title: 'Charts', placement: 'explore.cards', template: 'card', icon: {kind: 'plugin', id: 'chart'}}
const permissions = [{name: 'views.open', scope: {renderers: ['standard']}}, {name: 'views.contribute'}]
const manifest = {format: 'bmplugin/1', id: 'fixture.music', version: '1.0.0', hostApiVersion: 2, minAppVersion: minimumApp, entry: 'code/main.js', platforms: ['ios'], permissions}
const invalid = 'invalid_argument'
const mixed = [{...standard, fallback: classic.id}, classic]
const cases = [
  ['legacy', [classic], {minAppVersion: '0.5.2', permissions: [{name: 'views.open'}]}],
  ['standard', [standard]],
  ['standard-primitives', [{...standard, components: ['Stack', 'Grid', 'Text', 'Divider', 'Surface', 'Notice', 'Badge', 'Icon', 'Status', 'Progress']}]],
  ['standard-overlay', [{...standard, components: ['Stack', 'Text', 'Button', 'Input', 'Dialog', 'DialogFooter']}]],
  ['mixed', mixed, {permissions: [{name: 'views.open', scope: {renderers: ['standard', 'webview']}}], minWebView: {ios: '616.1'}}],
  ['content', [standard], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-content', [], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-missing-provider', [], {}, {}, invalid],
  ['content-no-grant', [standard], {}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}, invalid],
  ['icon-and-slot', [{...standard, icon: {kind: 'host', id: 'play'}}], {}, {icons, slots: [slot]}],
  ['legacy-host-icon', [{...standard, icon: {kind: 'host', id: 'calendar'}}], {}, {}, null, 'calendar'],
  ['legacy-theme-only-icon', [{...standard, icon: {kind: 'host', id: 'theme-system'}}], {}, {}, null, 'theme-system'],
  ['legacy-unknown-slot', [standard], {}, {slots: [{...slot, icon: {kind: 'host', id: 'old-chart'}}]}, null, 'old-chart'],
  ['legacy-command-slot', [standard], {}, {commands: [{id: 'open', title: 'Open', icon: {kind: 'host', id: 'retired-slot'}}]}, null, 'retired-slot'],
  ['invalid-host-icon', [{...standard, icon: {kind: 'host', id: '../calendar'}}], {}, {}, invalid],
  ['unknown-field', [{...standard, style: 'position:fixed'}], {}, {}, invalid],
  ['duplicate-id', [standard, {...classic, id: standard.id}], {}, {}, invalid],
  ['duplicate-registration', [standard, {...standard, id: 'second'}], {}, {}, invalid],
  ['incompatible-app', [standard], {minAppVersion: '0.5.4'}, {}, invalid],
  ['incompatible-host', [standard], {hostApiVersion: 1}, {}, invalid],
  ['bad-path', [{...standard, uiEntry: 'code/../ui.js'}], {}, {}, invalid],
  ['missing-renderers', [standard], {permissions: [{name: 'views.open'}]}, {}, invalid],
  ['inconsistent-renderers', mixed, {}, {}, invalid],
  ['missing-permission', [standard], {permissions: []}, {}, invalid],
  ['missing-fallback', [mixed[0]], {}, {}, invalid],
  ['duplicate-component', [{...standard, components: ['Text', 'Text']}], {}, {}, invalid],
  ['unknown-component', [{...standard, components: ['Script']}], {}, {}, invalid],
  ['wrong-renderer', [{...classic, renderer: 'standard'}], {}, {}, invalid],
  ['no-webview', [standard], {minWebView: {ios: '616'}}, {}, invalid],
  ['command-icon', [standard], {}, {icons, commands: [{id: 'open', title: 'Open', icon: slot.icon}]}],
  ['missing-command-icon', [standard], {}, {commands: [{id: 'open', title: 'Open', icon: slot.icon}]}, invalid],
  ['missing-icon', [standard], {}, {slots: [slot]}, invalid],
  ['foreign-icon', [standard], {}, {icons, slots: [{...slot, icon: {...slot.icon, plugin: 'other.plugin'}}]}, invalid],
  ['duplicate-icon', [standard], {}, {icons: [...icons, ...icons]}, invalid],
  ['oversized-components', [{...standard, components: Array(Object.keys(components).length + 1).fill('Grid')}], {}, {}, invalid],
  ['missing-ui-entry', [{...standard, uiEntry: 'code/missing.js'}], {}, {}, 'missing_resource'],
  ['missing-vector', [standard], {}, {icons: [{...icons[0], name: 'absent'}]}, 'missing_resource']
]
export const manifestCases = cases.map(([id, views, base = {}, rest = {}, error = null, legacyHostIcon]) => ({id, manifest: {...manifest, ...base, contributes: {views, ...rest}}, error, legacyHostIcon}))
export const resources = {'code/main.js': 'export function activate() {}', 'code/ui.js': 'export function render() {}', 'views/home.html': '<main></main>', 'icons/list.json': JSON.stringify({format: 'vector-v1', icons: {bars: ['M0 0L5 5']}})}

// Visual contribution contract (R26 / #205). Every document is closed JSON:
// the catalog below is the single source for the SDK constants, Rust checks,
// CLI archive validation and shared positive/negative fixtures.
const visualPlatforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const everyPlatform = [...visualPlatforms]
const numericProperty = (unit, min, max) => ({kind: 'number', unit, min, max})
const colorProperty = {kind: 'color', unit: 'color'}
const role = (family, inputs, properties) => ({family, inputs, properties})
const textTransforms = ['opacity', 'color', 'fill', 'stroke', 'strokeWidth', 'scale', 'translateX', 'translateY', 'rotate', 'clipProgress', 'progress']
const action = (permission = null, param = null, capability = null) => ({permission, param, capability})
const numberParam = (min, max, {unit = 'ratio', step} = {}) => ({type: 'number', min, max, unit, ...(step === undefined ? {} : {step})})
const enumParam = (...values) => ({type: 'enum', values})

// Host-shipped built-in layouts (R40). The catalog below is the single source
// for the SDK/Rust metadata, host offline resolution and authoring tools.
const desktopPlatforms = ['macos', 'windows', 'linux']
const mobilePlatforms = ['ios', 'android', 'harmony']
const appPlatforms = [...desktopPlatforms, ...mobilePlatforms]
const floatingPlatforms = [...desktopPlatforms, 'android']
const builtinRegion = (id, accept, extra = {}) => ({type: 'region', id, accept, ...extra})
const builtinDocument = (surface, root, platforms) => ({
  schema: 1,
  surface,
  platforms: [...platforms],
  capabilities: ['visual.layout'],
  root
})

// R42 page structure mirrors the host DOM/CSS that existed before migration:
// the lyric shell keeps its top bar, album pane (cover + metadata), lyric
// scroller and overlays, while the player dock keeps track/favorite, transport,
// progress and tools.  Each public region is a stable, independently
// replaceable node; host containers only supply the existing class names/DOM
// roles so the original styles apply without a redesign.
const fullPlayerLayoutRoot = () => ({
  type: 'column',
  id: 'player.page',
  children: [
    {
      type: 'column',
      id: 'player.view',
      children: [
        {
          type: 'row',
          id: 'player.topbar',
          children: [builtinRegion('player.back', 'control'), builtinRegion('player.actions', 'control', {optional: true})]
        },
        {
          type: 'column',
          id: 'player.album',
          children: [
            builtinRegion('player.cover', 'artwork', {optional: true}),
            {
              type: 'column',
              id: 'player.meta',
              children: [builtinRegion('player.title', 'title')]
            }
          ]
        },
        builtinRegion('player.lyrics', 'text.line'),
        builtinRegion('player.overlay', 'control', {optional: true})
      ]
    },
    {
      type: 'row',
      id: 'player.dock',
      children: [
        {
          type: 'row',
          id: 'player.dock_track_group',
          children: [builtinRegion('player.collapse', 'control', {optional: true}), builtinRegion('player.favorite', 'control')]
        },
        {
          type: 'column',
          id: 'player.dock_center',
          children: [
            {
              type: 'row',
              id: 'player.dock_controls',
              children: [builtinRegion('player.mode', 'control', {optional: true}), builtinRegion('player.transport', 'control'), builtinRegion('player.lyrics_toggle', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
            },
            builtinRegion('player.progress', 'progress')
          ]
        },
        {
          type: 'row',
          id: 'player.dock_tools',
          children: [builtinRegion('player.accessory', 'widget', {optional: true}), builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.commands', 'control', {optional: true})]
        }
      ]
    }
  ]
})

const playerLayoutRoot = fullPlayerLayoutRoot()

const compactPlayerLayoutRoot = {
  type: 'column',
  id: 'player.page',
  children: [
    {
      type: 'column',
      id: 'player.view',
      children: [
        {
          type: 'row',
          id: 'player.topbar',
          children: [builtinRegion('player.back', 'control'), builtinRegion('player.actions', 'control', {optional: true})]
        },
        {
          type: 'column',
          id: 'player.album',
          children: [
            builtinRegion('player.cover', 'artwork', {optional: true}),
            {
              type: 'column',
              id: 'player.meta',
              children: [
                builtinRegion('player.title', 'title'),
                {
                  type: 'row',
                  id: 'player.meta_action_row',
                  children: [builtinRegion('player.favorite', 'control'), builtinRegion('player.meta_actions', 'control', {optional: true})]
                }
              ]
            }
          ]
        },
        builtinRegion('player.lyrics', 'text.line'),
        builtinRegion('player.overlay', 'control', {optional: true})
      ]
    },
    {
      type: 'row',
      id: 'player.dock',
      children: [
        {
          type: 'column',
          id: 'player.dock_center',
          children: [
            {
              type: 'row',
              id: 'player.dock_controls',
              children: [
                builtinRegion('player.mode', 'control', {optional: true}),
                builtinRegion('player.previous', 'control'),
                builtinRegion('player.primary', 'control', {requiredAction: 'playPause'}),
                builtinRegion('player.next', 'control'),
                builtinRegion('player.queue', 'control'),
                builtinRegion('player.lyrics_toggle', 'control', {optional: true})
              ]
            },
            builtinRegion('player.progress', 'progress')
          ]
        },
        builtinRegion('player.toolbar', 'control', {optional: true}),
        builtinRegion('player.volume', 'control', {optional: true}),
        builtinRegion('player.accessory', 'widget', {optional: true})
      ]
    }
  ]
}

const lyricsLayoutRoot = fullPlayerLayoutRoot()

// The legacy mini-player target is the volume/attachment surface only. Whole
// window layouts use the explicit mini-player-window target below.
const miniPlayerAttachmentRoot = {
  type: 'column',
  gap: 'small',
  padding: 'small',
  children: [
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.accessory', 'widget', {optional: true, width: 96}), builtinRegion('player.volume', 'control', {requiredAction: 'volume', grow: 1})]
    }
  ]
}

const miniPlayerWindowRoot = {
  type: 'column',
  id: 'player.mini',
  children: [
    {
      type: 'row',
      id: 'player.window_actions',
      children: [builtinRegion('player.collapse', 'control'), builtinRegion('player.back', 'control')]
    },
    builtinRegion('player.cover', 'artwork', {optional: true}),
    builtinRegion('player.title', 'title'),
    {
      type: 'row',
      id: 'player.window_controls',
      children: [builtinRegion('player.favorite', 'control'), builtinRegion('player.transport', 'control'), builtinRegion('player.queue', 'control'), builtinRegion('player.lyrics_toggle', 'control'), builtinRegion('player.volume', 'control', {optional: true})]
    },
    builtinRegion('player.progress', 'progress')
  ]
}

const playerBarRoot = {
  type: 'column',
  id: 'player.bar',
  children: [
    {
      type: 'row',
      id: 'player.bar_track_group',
      children: [builtinRegion('player.title', 'title'), builtinRegion('player.favorite', 'control')]
    },
    {
      type: 'row',
      id: 'player.bar_track_group_lyrics',
      children: [builtinRegion('player.collapse', 'control', {optional: true})]
    },
    {
      type: 'column',
      id: 'player.bar_center',
      children: [
        {
          type: 'row',
          id: 'player.bar_controls',
          children: [builtinRegion('player.mode', 'control', {optional: true}), builtinRegion('player.transport', 'control'), builtinRegion('player.lyrics_toggle', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
        },
        builtinRegion('player.progress', 'progress')
      ]
    },
    {
      type: 'row',
      id: 'player.bar_tools',
      children: [builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.commands', 'control', {optional: true})]
    }
  ]
}

const floatingLyricsRoot = {
  type: 'column',
  children: [builtinRegion('lyrics.content', ['text.line', 'text.word'], {grow: 1})]
}

const largeScreenRoot = {
  type: 'column',
  id: 'large.player',
  children: [
    {
      type: 'row',
      id: 'large.header',
      children: [
        builtinRegion('player.back', 'control'),
        builtinRegion('player.heading', 'title', {optional: true, grow: 1}),
        {
          type: 'row',
          id: 'large.header_actions',
          children: [builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.queue', 'control', {optional: true}), builtinRegion('player.replace_video', 'control', {optional: true})]
        },
        builtinRegion('player.lyrics_toggle', 'control')
      ]
    },
    {
      type: 'row',
      id: 'large.body',
      children: [
        {
          type: 'column',
          id: 'large.info',
          children: [builtinRegion('player.cover', 'artwork', {optional: true}), builtinRegion('player.title', 'title'), builtinRegion('player.progress', 'progress'), builtinRegion('player.transport', 'control'), builtinRegion('player.error', 'control', {optional: true})]
        },
        builtinRegion('player.lyrics', 'text.line', {grow: 1})
      ]
    },
    {
      type: 'row',
      id: 'large.footer',
      children: [
        builtinRegion('player.lyrics_progress', 'progress', {optional: true}),
        {
          type: 'row',
          id: 'large.extras',
          children: [
            builtinRegion('player.favorite', 'control'),
            builtinRegion('player.mode', 'control', {optional: true}),
            builtinRegion('player.collection', 'control', {optional: true}),
            builtinRegion('player.lyrics_queue', 'control', {optional: true}),
            builtinRegion('player.lyrics_chapter', 'control', {optional: true}),
            builtinRegion('player.actions', 'control', {optional: true}),
            builtinRegion('player.volume', 'control', {optional: true})
          ]
        },
        builtinRegion('player.lyrics_transport', 'control', {optional: true}),
        builtinRegion('player.lyrics_tools', 'control', {optional: true}),
        builtinRegion('player.lyrics_error', 'control', {optional: true})
      ]
    }
  ]
}

const largeScreenDockRoot = {
  type: 'row',
  id: 'large.dock',
  children: [
    builtinRegion('player.title', 'title'),
    builtinRegion('player.transport', 'control'),
    {
      type: 'row',
      id: 'large.dock_actions',
      children: [builtinRegion('player.actions', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
    }
  ]
}

const immersiveRoot = {
  type: 'column',
  gap: 'medium',
  padding: 'medium',
  children: [
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.back', 'control'), builtinRegion('player.title', 'title', {grow: 1}), builtinRegion('player.favorite', 'control')]
    },
    {
      type: 'row',
      gap: 'medium',
      grow: 1,
      children: [builtinRegion('player.cover', 'artwork', {optional: true, grow: 1}), builtinRegion('player.lyrics', 'text.line', {grow: 1, minHeight: 120})]
    },
    builtinRegion('player.progress', 'progress'),
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.accessory', 'widget', {optional: true, width: 104}), builtinRegion('player.transport', 'control', {grow: 1}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.lyrics_toggle', 'control'), builtinRegion('player.queue', 'control')]
    }
  ]
}

function collectBuiltinRegions(document) {
  const regions = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'region' && typeof node.id === 'string') {
      regions.push({
        id: node.id,
        accept: Array.isArray(node.accept) ? [...node.accept] : node.accept,
        optional: node.optional === true,
        ...(typeof node.requiredAction === 'string' ? {requiredAction: node.requiredAction} : {})
      })
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  visit(document.root)
  if (Array.isArray(document.breakpoints)) for (const point of document.breakpoints) if (point && typeof point === 'object') visit(point.root)
  return regions
}

const builtinLayoutDefinitions = [
  {surface: 'player', title: '内置播放页', platforms: appPlatforms, root: playerLayoutRoot},
  {surface: 'lyrics', title: '内置歌词页', platforms: appPlatforms, root: lyricsLayoutRoot},
  {surface: 'immersive', title: '内置沉浸播放页', platforms: appPlatforms, root: immersiveRoot},
  {surface: 'mini-player', title: '内置迷你播放器附件', platforms: desktopPlatforms, root: miniPlayerAttachmentRoot},
  {surface: 'mini-player-window', title: '内置迷你播放窗口', platforms: desktopPlatforms, root: miniPlayerWindowRoot},
  {surface: 'player-bar', title: '内置常驻播放栏', platforms: appPlatforms, root: playerBarRoot},
  {surface: 'compact-player', title: '内置紧凑播放页', platforms: mobilePlatforms, root: compactPlayerLayoutRoot},
  {surface: 'floating-lyrics', title: '内置悬浮歌词页', platforms: floatingPlatforms, root: floatingLyricsRoot},
  {surface: 'large-screen', title: '内置大屏播放页', platforms: ['car'], root: largeScreenRoot},
  {surface: 'large-screen-dock', title: '内置大屏常驻播放栏', platforms: ['car'], root: largeScreenDockRoot}
]
const builtinLayoutDefaults = new Map()
for (const definition of builtinLayoutDefinitions) builtinLayoutDefaults.set(definition.surface, Math.max(builtinLayoutDefaults.get(definition.surface) ?? 0, 1))
function compareBuiltinLayouts(left, right) {
  if (left.surface < right.surface) return -1
  if (left.surface > right.surface) return 1
  return left.version - right.version
}
const visualBuiltinLayouts = builtinLayoutDefinitions
  .map(definition => {
    const document = builtinDocument(definition.surface, definition.root, definition.platforms)
    return {
      kind: 'builtin',
      schema: 1,
      reference: `builtin/${definition.surface}@1`,
      surface: definition.surface,
      version: 1,
      title: definition.title,
      default: builtinLayoutDefaults.get(definition.surface) === 1,
      platforms: [...definition.platforms],
      capabilities: ['visual.layout'],
      regions: collectBuiltinRegions(document),
      document
    }
  })
  .sort(compareBuiltinLayouts)

export const visual = {
  presentation: {
    'parts': [
      'heading',
      'heading.primary',
      'heading.secondary',
      'control',
      'control.pressed',
      'track',
      'track.art',
      'track.meta',
      'track.field',
      'track.title',
      'queue',
      'queue.row',
      'queue.selected',
      'lyrics',
      'lyrics.line',
      'lyrics.current',
      'lyrics.currentText',
      'lyrics.inactive',
      'lyrics.text',
      'lyrics.translation',
      'lyrics.body',
      'lyrics.following',
      'lyrics.context',
      'decoration',
      'paths',
      'shape',
      'dial',
      'dial.body',
      'dial.input',
      'dial.heading',
      'dial.center',
      'dial.ring',
      'dial.rim',
      'transport',
      'playPause',
      'queue.icon',
      'queue.label',
      'select',
      'status',
      'progress',
      'progress.track',
      'progress.time',
      'progress.duration',
      'progress.input',
      'control.region',
      'previous',
      'next',
      'favorite',
      'art',
      'node',
      'surface',
      'background'
    ],
    'properties': [
      '--cyan',
      '--layout-accent',
      '--layout-ink',
      '--part-size',
      'align-items',
      'align-self',
      'aspect-ratio',
      'background',
      'border',
      'border-bottom',
      'border-radius',
      'bottom',
      'box-shadow',
      'color',
      'display',
      'fill',
      'filter',
      'flex',
      'flex-direction',
      'flex-wrap',
      'font-family',
      'font-size',
      'font-weight',
      'gap',
      'grid-column',
      'grid-row',
      'grid-template-columns',
      'height',
      'inset',
      'isolation',
      'justify-content',
      'left',
      'letter-spacing',
      'line-height',
      'margin',
      'margin-block',
      'margin-top',
      'mask-image',
      'max-height',
      'max-width',
      'min-height',
      'min-width',
      'object-fit',
      'opacity',
      'overflow',
      'padding',
      'padding-inline',
      'padding-right',
      'place-items',
      'pointer-events',
      'position',
      'right',
      'stroke',
      'text-align',
      'text-overflow',
      'text-shadow',
      'text-wrap',
      'top',
      'transform',
      'visibility',
      'white-space',
      'width',
      'z-index'
    ],
    'pages': ['track', 'lyrics', 'queue'],
    'events': ['select', 'menu', 'seek', 'after'],
    'functions': ['linear-gradient', 'radial-gradient', 'var', 'min', 'max', 'clamp', 'calc', 'scale'],
    'tokens': ['--layout-ink', '--layout-accent', '--layout-face', '--layout-face-alt', '--layout-accent-soft', '--text-12', '--text-14', '--text-15', '--part-size']
  },
  schema: 1,
  minimumApp: '0.6.0',
  limits: {
    manifestEntries: 50,
    documentBytes: 65536,
    tracks: 64,
    keyframes: 128,
    nodes: 256,
    depth: 12,
    params: 64,
    paths: 64,
    pathPoints: 64,
    masks: 32,
    gradientStops: 8,
    states: 32,
    transitions: 128,
    gestures: 16,
    bindings: 16,
    layoutNodes: 256,
    breakpoints: 6,
    variants: 12,
    presetEntries: 64
  },
  categories: ['layouts', 'widgets', 'effects', 'presets'],
  platforms: everyPlatform,
  roles: {
    'navigation.stack': role('navigation', ['progress', 'intent', 'axis', 'direction', 'settle'], ['opacity', 'scale', 'translateX', 'translateY', 'translateZ', 'clipProgress', 'radiusPx', 'blurPx']),
    'navigation.tabs': role('navigation', ['progress', 'intent', 'direction', 'settle'], ['opacity', 'scale', 'translateX', 'translateY', 'clipProgress', 'color']),
    overlay: role('overlay', ['progress', 'intent', 'settle'], ['opacity', 'scale', 'translateY', 'blurPx', 'clipProgress', 'color']),
    'player.surface': role('surface', ['progress', 'intent', 'axis', 'settle'], ['opacity', 'scale', 'translateY', 'translateZ', 'radiusPx', 'clipProgress', 'blurPx']),
    artwork: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress']),
    avatar: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress']),
    title: role('shared', ['progress', 'fromRect', 'toRect', 'measure'], ['opacity', 'scale', 'translateX', 'translateY', 'color']),
    container: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress', 'backgroundColor']),
    'text.line': role('text', ['line.progress', 'index', 'measure', 'visibility'], textTransforms),
    'text.word': role('text', ['word.progress', 'line.progress', 'index', 'measure'], textTransforms),
    'text.translation': role('text', ['line.progress', 'index', 'measure', 'visibility'], textTransforms),
    background: role('scene', ['clock', 'theme', 'artwork', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'rotate', 'blurPx', 'color', 'brightness', 'saturation']),
    scene: role('scene', ['clock', 'theme', 'artwork', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'translateX', 'translateY', 'rotate', 'blurPx', 'brightness', 'saturation']),
    visualizer: role('scene', ['clock', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'translateY', 'rotate', 'value', 'color', 'brightness']),
    control: role('control', ['pressed', 'focused', 'selected', 'visible'], ['opacity', 'scale', 'radiusPx', 'translateY', 'color', 'backgroundColor']),
    indicator: role('control', ['pressed', 'focused', 'selected', 'task.progress', 'visible'], ['opacity', 'scale', 'translateX', 'progress', 'color', 'backgroundColor']),
    progress: role('control', ['task.progress', 'value', 'visible'], ['opacity', 'scale', 'clipProgress', 'progress', 'color', 'backgroundColor']),
    'list.item': role('list', ['visibility', 'selected', 'pressed', 'index'], ['opacity', 'scale', 'translateX', 'translateY', 'clipProgress', 'radiusPx', 'backgroundColor']),
    widget: role('widget', ['state', 'param', 'signal', 'press', 'focus'], ['opacity', 'scale', 'rotate', 'translateX', 'translateY', 'radiusPx', 'color', 'backgroundColor']),
    'plugin.surface': role('plugin', ['state', 'param', 'signal', 'visibility'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'color'])
  },
  intents: ['back', 'forward', 'push', 'pop', 'tab', 'open', 'close', 'enter', 'exit', 'highlight', 'reveal', 'select', 'press', 'hover', 'focus', 'progress', 'theme', 'visibility'],
  surfaces: ['player', 'lyrics', 'immersive', 'mini-player', 'mini-player-window', 'player-bar', 'compact-player', 'floating-lyrics', 'large-screen', 'large-screen-dock', 'queue', 'navigation', 'overlay', 'plugin-page'],
  builtinLayouts: visualBuiltinLayouts,
  layoutDerivation: {
    schema: 1,
    minimumApp: '0.6.3',
    maxVersion: 10000,
    strictSurfacePlatforms: ['mini-player-window', 'player-bar'],
    documentKeys: ['schema', 'surface', 'base', 'adjustments', 'platforms', 'capabilities'],
    baseKeys: ['kind', 'surface', 'version', 'reference'],
    adjustments: {
      replace: {required: ['op', 'region', 'node'], optional: []},
      hide: {required: ['op', 'region'], optional: []},
      remove: {required: ['op', 'region'], optional: []},
      move: {required: ['op', 'region'], optional: ['before', 'after']}
    }
  },
  inputs: [
    {id: 'navigation.progress', unit: 'ratio', capability: 'navigation.progress'},
    {id: 'navigation.tabs', unit: 'ratio', capability: 'navigation.tabs'},
    {id: 'overlay.progress', unit: 'ratio', capability: 'overlay.progress'},
    {id: 'artwork.snapshot', unit: 'ratio', capability: 'artwork.snapshot'},
    {id: 'text.measure', unit: 'ratio', capability: 'text.measure'},
    {id: 'player.surface', unit: 'ratio', capability: 'player.progress'},
    {id: 'player.progress', unit: 'ratio', capability: 'player.progress'},
    {id: 'player.clock', unit: 'ms', capability: 'player.progress'},
    {id: 'lyrics.clock', unit: 'ms', capability: 'lyrics.clock'},
    {id: 'lyrics.line', unit: 'ratio', capability: 'text.measure'},
    {id: 'lyrics.word', unit: 'ratio', capability: 'lyrics.word'},
    {id: 'lyrics.translation', unit: 'ratio', capability: 'lyrics.translation'},
    {id: 'task.progress', unit: 'ratio', capability: 'visual.keyframes'},
    {id: 'list.visibility', unit: 'ratio', capability: 'visual.keyframes'},
    {id: 'control.press', unit: 'ratio', capability: 'input.pointer'},
    {id: 'control.value', unit: 'ratio', capability: 'input.pointer'},
    {id: 'theme.mode', unit: 'ratio', capability: 'theme.materials'},
    {id: 'gesture.angle', unit: 'deg', capability: 'input.gesture'},
    {id: 'gesture.distance', unit: 'px', capability: 'input.gesture'},
    {id: 'gesture.value', unit: 'ratio', capability: 'input.gesture'},
    {id: 'host.clock', unit: 'ms', capability: 'visual.keyframes'},
    {id: 'audio.bands', unit: 'ratio', capability: 'audio.bands'},
    {id: 'audio.energy', unit: 'ratio', capability: 'audio.energy'},
    {id: 'audio.peak', unit: 'ratio', capability: 'audio.peak'}
  ],
  drivers: [
    'navigation.progress',
    'navigation.tabs',
    'overlay.progress',
    'artwork.snapshot',
    'text.measure',
    'player.surface',
    'player.progress',
    'player.clock',
    'lyrics.clock',
    'lyrics.line',
    'lyrics.word',
    'lyrics.translation',
    'task.progress',
    'list.visibility',
    'control.press',
    'control.value',
    'theme.mode',
    'gesture.angle',
    'gesture.distance',
    'gesture.value',
    'host.clock',
    'audio.bands',
    'audio.energy',
    'audio.peak'
  ],
  properties: {
    opacity: numericProperty('ratio', 0, 1),
    scale: numericProperty('ratio', 0, 10),
    radiusPx: numericProperty('px', 0, 4096),
    blurPx: numericProperty('px', 0, 256),
    translateX: numericProperty('px', -10000, 10000),
    translateY: numericProperty('px', -10000, 10000),
    translateZ: numericProperty('px', -10000, 10000),
    rotate: numericProperty('deg', -3600, 3600),
    rotateX: numericProperty('deg', -3600, 3600),
    rotateY: numericProperty('deg', -3600, 3600),
    strokeWidth: numericProperty('px', 0, 256),
    clipProgress: numericProperty('ratio', 0, 1),
    progress: numericProperty('ratio', 0, 1),
    offsetDistance: numericProperty('ratio', 0, 1),
    brightness: numericProperty('ratio', 0, 4),
    saturation: numericProperty('ratio', 0, 4),
    value: numericProperty('ratio', -1000000, 1000000),
    color: colorProperty,
    fill: colorProperty,
    stroke: colorProperty,
    backgroundColor: colorProperty,
    borderColor: colorProperty
  },
  easings: ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end', 'cubic-out', 'cubic-in-out', 'back-out', 'bounce-out', 'elastic-out'],
  nodeOps: ['const', 'param', 'input', 'add', 'sub', 'mul', 'div', 'min', 'max', 'sin', 'cos', 'abs', 'floor', 'round', 'clamp', 'range', 'lerp', 'mixColor', 'seededRandom'],
  capabilities: {
    'navigation.progress': everyPlatform,
    'navigation.tabs': everyPlatform,
    'overlay.progress': everyPlatform,
    'player.progress': everyPlatform,
    'artwork.snapshot': everyPlatform,
    'text.measure': everyPlatform,
    'lyrics.clock': everyPlatform,
    'lyrics.word': everyPlatform,
    'lyrics.translation': everyPlatform,
    'theme.materials': everyPlatform,
    'visual.keyframes': everyPlatform,
    'visual.paths': everyPlatform,
    'visual.masks': everyPlatform,
    'visual.states': everyPlatform,
    'visual.gestures': everyPlatform,
    'visual.layout': everyPlatform,
    'visual.widgets': everyPlatform,
    'visual.presets': everyPlatform,
    'input.pointer': everyPlatform,
    'input.gesture': everyPlatform,
    'input.keyboard': everyPlatform,
    'input.wheel': ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'],
    'audio.bands': everyPlatform,
    'audio.energy': everyPlatform,
    'audio.peak': everyPlatform,
    'render.waapi': everyPlatform,
    'render.canvas2d': everyPlatform,
    'render.webgl2': everyPlatform
  },
  unsupportedCapabilities: ['render.worker', 'platform.snapshot', 'platform.native-window', 'window.floating', 'render.shader'],
  drawing: {
    backends: ['auto', 'canvas2d', 'pixi', 'three'],
    layerKinds: ['rect', 'ellipse', 'path', 'bars', 'particles'],
    limits: {layers: 32, instances: 256, bars: 64}
  },
  actions: {
    'display.next': action(),
    'display.previous': action(),
    'display.toggle': action(),
    'display.set': action(null, enumParam('lyrics', 'cover', 'stage')),
    'player.toggle': action('player.control'),
    'player.playPause': action('player.control'),
    'player.play': action('player.control'),
    'player.pause': action('player.control'),
    'player.next': action('player.control'),
    'player.previous': action('player.control'),
    'player.seek': action('player.control', numberParam(0, 1, {step: 0.001})),
    'player.setVolume': action('player.control', numberParam(0, 1, {step: 0.01})),
    'player.setSpeed': action('player.control', numberParam(0.25, 4, {step: 0.05})),
    'player.setMode': action('player.control', enumParam('ordered', 'repeat', 'single', 'shuffle')),
    'player.favorite': action('library.write', {type: 'boolean'}),
    'player.toggleFavorite': action('library.write', {type: 'boolean'}),
    'host.back': action(),
    'host.close': action(),
    'host.expand': action(),
    'host.collapse': action(),
    'host.openQueue': action(),
    'window.toggleFloating': action(null, {type: 'boolean'}, 'window.floating')
  },
  hostControls: ['playPause', 'play', 'pause', 'previous', 'next', 'seek', 'volume', 'queue', 'favorite', 'lyrics', 'mode', 'speed', 'back', 'close', 'expand', 'collapse', 'cover', 'title', 'duration'],
  hostRefCategories: ['controls'],
  gestureKinds: ['rotation', 'drag', 'tap', 'press', 'wheel', 'key'],
  gestureAxes: ['x', 'y', 'angle', 'radial'],
  gestureEvents: ['start', 'update', 'end', 'cancel', 'tap', 'press'],
  gestureInputs: ['value', 'delta', 'progress', 'angle', 'distance', 'velocity', 'step'],
  stateEvents: ['pointer.down', 'pointer.move', 'pointer.up', 'pointer.cancel', 'key.down', 'key.up', 'focus', 'blur', 'gesture.start', 'gesture.update', 'gesture.end', 'gesture.cancel', 'gesture.tap', 'timeout', 'enter', 'leave', 'disabled', 'enabled', 'release'],
  layoutNodeTypes: ['row', 'column', 'stack', 'grid', 'absolute', 'region', 'component', 'widget', 'space', 'canvas'],
  pathKinds: ['line', 'polyline', 'arc', 'circle', 'ellipse', 'rect', 'cubic', 'quadratic'],
  maskKinds: ['rect', 'ellipse', 'linear-gradient', 'radial-gradient', 'path'],
  paramTypes: ['number', 'color', 'boolean', 'enum', 'string'],
  paramUnits: ['ratio', 'px', 'deg', 'ms', 'none'],
  options: {
    schema: 1,
    minimumApp: '0.6.4',
    stepTolerance: 1e-9,
    limits: {options: 64, bindings: 16, pathLength: 384, pathSegments: 12, labelLength: 160, groupLength: 64, valueLabels: 32},
    targetTypes: ['component', 'effect', 'style', 'region'],
    tiers: ['basic', 'advanced'],
    styleKinds: {
      '--cyan': 'color',
      '--layout-accent': 'color',
      '--layout-ink': 'color',
      '--part-size': 'number',
      'align-items': 'enum',
      'align-self': 'enum',
      'aspect-ratio': 'number',
      'background': 'color',
      'border': 'color',
      'border-bottom': 'color',
      'border-radius': 'number',
      'bottom': 'number',
      'box-shadow': 'color',
      'color': 'color',
      'display': 'enum',
      'fill': 'color',
      'filter': 'enum',
      'flex': 'number',
      'flex-direction': 'enum',
      'flex-wrap': 'enum',
      'font-family': 'enum',
      'font-size': 'number',
      'font-weight': 'number',
      'gap': 'number',
      'grid-column': 'enum',
      'grid-row': 'enum',
      'grid-template-columns': 'enum',
      'height': 'number',
      'inset': 'number',
      'isolation': 'enum',
      'justify-content': 'enum',
      'left': 'number',
      'letter-spacing': 'number',
      'line-height': 'number',
      'margin': 'number',
      'margin-block': 'number',
      'margin-top': 'number',
      'mask-image': 'enum',
      'max-height': 'number',
      'max-width': 'number',
      'min-height': 'number',
      'min-width': 'number',
      'object-fit': 'enum',
      'opacity': 'number',
      'overflow': 'enum',
      'padding': 'number',
      'padding-inline': 'number',
      'padding-right': 'number',
      'place-items': 'enum',
      'pointer-events': 'enum',
      'position': 'enum',
      'right': 'number',
      'stroke': 'color',
      'text-align': 'enum',
      'text-overflow': 'enum',
      'text-shadow': 'color',
      'text-wrap': 'enum',
      'top': 'number',
      'transform': 'enum',
      'visibility': 'enum',
      'white-space': 'enum',
      'width': 'number',
      'z-index': 'number'
    },
    styleNumberRules: {
      '--part-size': {'min': 0, 'units': ['px']},
      'aspect-ratio': {'min': 0, 'units': ['none', 'ratio']},
      'border-radius': {'min': 0, 'units': ['px']},
      'bottom': {'units': ['px']},
      'flex': {'min': 0, 'units': ['none', 'ratio']},
      'font-size': {'min': 0, 'units': ['px']},
      'font-weight': {'max': 1000, 'min': 1, 'units': ['none']},
      'gap': {'min': 0, 'units': ['px']},
      'height': {'min': 0, 'units': ['px']},
      'inset': {'units': ['px']},
      'left': {'units': ['px']},
      'letter-spacing': {'units': ['px']},
      'line-height': {'min': 0, 'units': ['none', 'ratio', 'px']},
      'margin': {'units': ['px']},
      'margin-block': {'units': ['px']},
      'margin-top': {'units': ['px']},
      'max-height': {'min': 0, 'units': ['px']},
      'max-width': {'min': 0, 'units': ['px']},
      'min-height': {'min': 0, 'units': ['px']},
      'min-width': {'min': 0, 'units': ['px']},
      'opacity': {'max': 1, 'min': 0, 'units': ['none', 'ratio']},
      'padding': {'min': 0, 'units': ['px']},
      'padding-inline': {'min': 0, 'units': ['px']},
      'padding-right': {'min': 0, 'units': ['px']},
      'right': {'units': ['px']},
      'top': {'units': ['px']},
      'width': {'min': 0, 'units': ['px']},
      'z-index': {'integer': true, 'units': ['none']}
    },
    styleEnumRules: {
      'align-items': {
        kind: 'values',
        values: [
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'align-self': {
        kind: 'values',
        values: [
          'auto',
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'display': {
        kind: 'values',
        values: ['none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'flow-root', 'list-item', 'table', 'inline-table', 'table-row', 'table-cell', 'table-column', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-caption']
      },
      'filter': {kind: 'values', values: ['none']},
      'flex-direction': {kind: 'values', values: ['row', 'row-reverse', 'column', 'column-reverse']},
      'flex-wrap': {kind: 'values', values: ['nowrap', 'wrap', 'wrap-reverse']},
      'font-family': {kind: 'values', values: ['system-ui', 'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded']},
      'grid-column': {kind: 'values', values: ['auto']},
      'grid-row': {kind: 'values', values: ['auto']},
      'grid-template-columns': {kind: 'values', values: ['none']},
      'isolation': {kind: 'values', values: ['auto', 'isolate']},
      'justify-content': {
        kind: 'values',
        values: ['normal', 'flex-start', 'flex-end', 'center', 'space-between', 'space-around', 'space-evenly', 'start', 'end', 'stretch', 'left', 'right', 'safe center', 'unsafe center', 'safe start', 'unsafe start', 'safe end', 'unsafe end', 'safe flex-start', 'unsafe flex-start', 'safe flex-end', 'unsafe flex-end']
      },
      'mask-image': {kind: 'values', values: ['none']},
      'object-fit': {kind: 'values', values: ['contain', 'cover', 'fill', 'none', 'scale-down']},
      'overflow': {kind: 'values', values: ['visible', 'hidden', 'clip', 'scroll', 'auto']},
      'place-items': {
        kind: 'values',
        values: [
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'pointer-events': {kind: 'values', values: ['auto', 'none']},
      'position': {kind: 'values', values: ['static', 'relative', 'absolute']},
      'text-align': {kind: 'values', values: ['start', 'end', 'left', 'right', 'center', 'justify']},
      'text-overflow': {kind: 'values', values: ['clip', 'ellipsis']},
      'text-wrap': {kind: 'values', values: ['wrap', 'nowrap', 'balance', 'pretty', 'stable']},
      'transform': {kind: 'values', values: ['none']},
      'visibility': {kind: 'values', values: ['visible', 'hidden', 'collapse']},
      'white-space': {kind: 'values', values: ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']}
    }
  },
  sensitiveTokens: ['account', 'uid', 'token', 'secret', 'password', 'cookie', 'credential', 'authorization', 'session', 'file', 'path', 'url', 'origin', 'query', 'permission', 'grant', 'html', 'script', 'css', 'selector']
}

const fullPlatforms = [...visualPlatforms]

const riverManifest = {
  format: 'bmplugin/1',
  id: 'river.motion',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'depth', title: '景深返回', entry: 'effects/depth.json'}]
  }
}

const riverDepth = {
  schema: 1,
  match: {role: 'navigation.stack', intent: 'back'},
  driver: 'navigation.progress',
  capabilities: ['navigation.progress', 'visual.keyframes'],
  platforms: fullPlatforms,
  tracks: [
    {
      target: 'destination.content',
      property: 'scale',
      keys: [
        [0, 0.96],
        [1, 1]
      ],
      easing: 'ease-out'
    },
    {
      target: 'destination.scrim',
      property: 'opacity',
      keys: [
        [0, 0.14],
        [1, 0]
      ]
    },
    {
      target: 'source.decoration',
      property: 'radiusPx',
      keys: [
        [0, 0],
        [0.3, 18],
        [1, 18]
      ]
    }
  ],
  fallback: 'host'
}

const lunaManifest = {
  format: 'bmplugin/1',
  id: 'luna.type',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'word-highlight', title: '逐字高亮', entry: 'effects/word-highlight.json'}]
  }
}

const lunaHighlight = {
  schema: 1,
  match: {role: 'text.word', intent: 'highlight'},
  driver: 'lyrics.word',
  capabilities: ['lyrics.word', 'lyrics.clock', 'visual.keyframes'],
  platforms: fullPlatforms,
  params: [{id: 'accent', type: 'color', default: '#51dbea', label: '高亮颜色'}],
  tracks: [
    {
      target: 'text.word',
      property: 'color',
      keys: [
        [0, '#82909e'],
        [1, '#51dbea']
      ],
      easing: 'ease-out'
    },
    {
      target: 'text.word',
      property: 'scale',
      keys: [
        [0, 1],
        [1, 1.06]
      ],
      easing: 'ease-out'
    },
    {
      target: 'text.translation',
      property: 'opacity',
      keys: [
        [0, 0],
        [1, 1]
      ]
    }
  ],
  fallback: 'host'
}

const studioManifest = {
  format: 'bmplugin/1',
  id: 'studio.split',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [{name: 'player.control'}],
  dependencies: [
    {id: 'river.motion', range: '>=1.0.0'},
    {id: 'luna.type', range: '>=1.0.0'}
  ],
  contributes: {
    layouts: [{id: 'compact', title: '紧凑播放页', entry: 'layouts/compact.json'}],
    widgets: [{id: 'dial', title: '音量转盘', entry: 'widgets/dial.json'}],
    presets: [{id: 'clear-dream', title: '满船清梦', entry: 'presets/clear-dream.json'}]
  }
}

const studioLayout = {
  schema: 1,
  surface: 'player',
  capabilities: ['visual.layout'],
  platforms: fullPlatforms,
  root: {
    type: 'column',
    gap: 'small',
    padding: 'medium',
    children: [
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
      {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
      {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
    ]
  }
}

const studioWidget = {
  schema: 1,
  surfaces: ['compact-player', 'mini-player'],
  regions: ['compact.controls', 'mini-player.expanded'],
  minSize: {width: 72, height: 72},
  idealSize: {width: 96, height: 96},
  focusable: true,
  accessibleName: '音量转盘',
  capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'],
  platforms: fullPlatforms,
  root: {
    type: 'column',
    gap: 'small',
    children: [
      {type: 'component', ref: 'host/controls/playPause'},
      {type: 'space', grow: 1}
    ]
  },
  gestures: [
    {
      id: 'dial',
      kind: 'rotation',
      axis: 'angle',
      deadzone: 0.04,
      thresholdPx: 6,
      continuous: true,
      bindings: [
        {event: 'update', action: 'player.setVolume', mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1, clamp: true, step: 0.01}},
        {event: 'tap', action: 'display.next'}
      ]
    },
    {
      id: 'volume-bar',
      kind: 'drag',
      axis: 'x',
      thresholdPx: 8,
      bindings: [{event: 'end', action: 'player.setVolume', mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 1, clamp: true, step: 0.01}}]
    }
  ]
}

const studioPreset = {
  schema: 1,
  layout: 'studio.split/layouts/compact',
  bindings: {
    'player.lyrics': 'luna.type/effects/word-highlight',
    'player.primary': 'host/controls/playPause',
    'player.accessory': 'studio.split/widgets/dial',
    'navigation.stack.back': 'river.motion/effects/depth'
  },
  params: {accent: '#51dbea', density: 0.6},
  capabilities: ['visual.presets'],
  platforms: fullPlatforms
}

const waveManifest = {
  format: 'bmplugin/1',
  id: 'wave.stage',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'spectrum-backdrop', title: '频段背景', entry: 'effects/spectrum-backdrop.json'}]
  }
}

const waveDrawing = {
  schema: 1,
  match: {role: 'background', intent: 'highlight', region: 'lyrics.background'},
  driver: 'audio.bands',
  capabilities: ['audio.bands', 'audio.energy', 'audio.peak', 'visual.keyframes', 'visual.paths', 'render.webgl2'],
  platforms: fullPlatforms,
  paths: [
    {
      id: 'wave',
      kind: 'polyline',
      points: [
        [0, 80],
        [25, 55],
        [50, 85],
        [75, 45],
        [100, 70]
      ]
    }
  ],
  drawing: {
    backend: 'pixi',
    layers: [
      {id: 'backdrop', kind: 'rect', target: 'background', x: 0, y: 0, width: 100, height: 100, color: '#0f1c2e', opacity: 0.6},
      {id: 'bars', kind: 'bars', target: 'visualizer', x: 12, y: 62, width: 76, height: 26, count: 16, color: '#51dbea', gap: 0.18},
      {id: 'wave', kind: 'path', target: 'path.wave', path: 'wave', color: '#9fe8f2', strokeWidth: 1.5},
      {id: 'dust', kind: 'particles', target: 'self.dust', x: 0, y: 0, width: 100, height: 100, count: 24, seed: 7, color: '#b8f4ff', size: 1.2}
    ]
  },
  tracks: [
    {
      target: 'background',
      property: 'opacity',
      keys: [
        [0, 0.5],
        [1, 0.8]
      ],
      easing: 'ease-in-out'
    },
    {
      target: 'visualizer',
      property: 'value',
      keys: [
        [0, 0.8],
        [1, 1]
      ]
    },
    {
      target: 'path.wave',
      property: 'opacity',
      keys: [
        [0, 0.5],
        [0.5, 1],
        [1, 0.5]
      ],
      easing: 'ease-in-out'
    },
    {
      target: 'self.dust',
      property: 'opacity',
      keys: [
        [0, 0.4],
        [0.5, 0.9],
        [1, 0.4]
      ],
      easing: 'ease-in-out'
    }
  ],
  fallback: 'host'
}

const derivedManifest = {
  format: 'bmplugin/1',
  id: 'thirdparty.derived',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.3',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  dependencies: [{id: 'studio.split', range: '>=1.0.0'}],
  contributes: {
    layouts: [{id: 'derived', title: '第三方局部派生', entry: 'layouts/derived.json'}]
  }
}

const derivedLayout = {
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}},
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  platforms: appPlatforms,
  capabilities: ['visual.layout']
}

const derivedCrossReference = {
  schema: 1,
  surface: 'player',
  base: {kind: 'builtin', surface: 'player', version: 1},
  adjustments: [
    {
      op: 'replace',
      region: 'player.accessory',
      node: {type: 'region', id: 'player.accessory', accept: 'widget', optional: true, children: [{type: 'component', ref: 'studio.split/widgets/dial'}]}
    }
  ],
  platforms: appPlatforms,
  capabilities: ['visual.layout']
}

export const visualSamples = {
  river: {manifest: riverManifest, files: {'effects/depth.json': riverDepth}},
  luna: {manifest: lunaManifest, files: {'effects/word-highlight.json': lunaHighlight}},
  studio: {manifest: studioManifest, files: {'layouts/compact.json': studioLayout, 'widgets/dial.json': studioWidget, 'presets/clear-dream.json': studioPreset}},
  wave: {manifest: waveManifest, files: {'effects/spectrum-backdrop.json': waveDrawing}},
  derived: {manifest: derivedManifest, files: {'layouts/derived.json': derivedLayout}}
}

function visualArchiveCase({id, sample, category, document, ...options}) {
  const source = visualSamples[sample]
  const manifest = structuredClone(options.manifest ?? source.manifest)
  const files = Object.fromEntries(Object.entries(source.files).map(([path, value]) => [path, structuredClone(value)]))
  const declaration = manifest.contributes[category].find(item => item.id === options.contribution)
  const path = options.path ?? declaration.entry
  files[path] = structuredClone(document)
  if (options.dropFile) delete files[options.dropFile]
  if (options.patch) options.patch(manifest, files)
  return {id, category, manifest, files, error: options.error ?? null}
}

const clone = value => structuredClone(value)
const baseDepth = clone(riverDepth)
delete baseDepth.capabilities
const baseHighlight = clone(lunaHighlight)
delete baseHighlight.capabilities
const baseWidget = clone(studioWidget)
delete baseWidget.capabilities
const baseLayout = clone(studioLayout)
delete baseLayout.capabilities
const basePreset = clone(studioPreset)
delete basePreset.capabilities

const roleDriver = name => {
  if (name === 'text.word' || name === 'text.line' || name === 'text.translation') return 'lyrics.line'
  if (name.startsWith('navigation')) return 'navigation.progress'
  if (name.startsWith('overlay')) return 'overlay.progress'
  if (name.startsWith('player.')) return 'player.surface'
  if (name === 'artwork' || name === 'avatar') return 'artwork.snapshot'
  if (name === 'list.item') return 'list.visibility'
  if (name === 'control' || name === 'indicator' || name === 'progress') return 'control.value'
  if (name === 'widget' || name === 'plugin.surface') return 'gesture.value'
  if (name === 'background' || name === 'scene' || name === 'visualizer') return 'host.clock'
  if (name === 'title' || name === 'container') return 'host.clock'
  return 'host.clock'
}
const cleanRoleSamples = Object.keys(visual.roles).map((name, index) => {
  const driver = roleDriver(name)
  const inputCapability = visual.inputs.find(input => input.id === driver).capability
  const property = visual.roles[name].properties.find(item => visual.properties[item].kind === 'number' && visual.properties[item].unit !== 'px' && visual.properties[item].unit !== 'deg') ?? visual.roles[name].properties.find(item => visual.properties[item].kind === 'color') ?? 'opacity'
  const spec = visual.properties[property]
  const value = spec.kind === 'color' ? '#51dbea' : Math.max(spec.min, Math.min(spec.max, 0.5))
  let end = '#ffffff'
  if (spec.kind !== 'color') {
    const step = spec.max > value ? 0.1 : 0
    end = Math.max(spec.min, Math.min(spec.max, value + step))
  }
  return visualArchiveCase({
    id: 'role-' + name,
    sample: 'river',
    category: 'effects',
    document: {
      schema: 1,
      match: {role: name},
      driver,
      capabilities: [...new Set([inputCapability, 'visual.keyframes'])],
      platforms: fullPlatforms,
      tracks: [
        {
          target: name,
          property,
          keys: [
            [0, value],
            [1, end]
          ]
        }
      ],
      fallback: 'host'
    },
    contribution: 'depth',
    path: `effects/role-${index}.json`,
    patch(manifest) {
      manifest.contributes.effects = [{id: 'role-' + index, title: '角色样本', entry: `effects/role-${index}.json`}]
    }
  })
})

const featureSample = visualArchiveCase({
  id: 'features-nodes-paths-masks-states',
  sample: 'river',
  category: 'effects',
  document: {
    schema: 1,
    match: {role: 'navigation.stack', intent: 'back'},
    driver: 'navigation.progress',
    capabilities: ['navigation.progress', 'visual.keyframes', 'visual.paths', 'visual.masks', 'visual.states'],
    platforms: fullPlatforms,
    params: [
      {id: 'strength', type: 'number', default: 0.5, min: 0, max: 1, step: 0.01, unit: 'ratio', label: '强度'},
      {id: 'ink', type: 'color', default: '#51dbea'},
      {id: 'enabled', type: 'boolean', default: true},
      {id: 'mode', type: 'enum', default: 'soft', values: ['soft', 'sharp']},
      {id: 'label', type: 'string', default: '返回', maxLength: 32}
    ],
    nodes: [
      {id: 'progress', op: 'input', name: 'navigation.progress'},
      {id: 'clamped', op: 'clamp', inputs: ['progress'], min: 0, max: 1},
      {id: 'eased', op: 'mul', inputs: ['clamped', 'clamped']},
      {id: 'offset', op: 'range', inputs: ['eased'], min: 0, max: 1, outMin: 0, outMax: 24},
      {id: 'wave', op: 'sin', inputs: ['eased']},
      {id: 'amount', op: 'param', name: 'strength'},
      {id: 'mixed', op: 'add', inputs: ['offset', 'amount']},
      {id: 'tone', op: 'mixColor', inputs: ['mixed', 'wave', 'amount']},
      {id: 'seed', op: 'seededRandom', seed: 7}
    ],
    paths: [
      {id: 'line', kind: 'line', from: [0, 0], to: [1, 1]},
      {id: 'curve', kind: 'cubic', from: [0, 1], control1: [0.25, 0], control2: [0.75, 0], to: [1, 1]},
      {id: 'arc', kind: 'arc', center: [0.5, 0.5], radius: 0.4, startAngle: -90, endAngle: 90}
    ],
    masks: [
      {
        id: 'wipe',
        kind: 'linear-gradient',
        from: [0, 0],
        to: [1, 0],
        stops: [
          {at: 0, color: '#000000ff'},
          {at: 1, color: '#00000000'}
        ]
      },
      {id: 'shape', kind: 'path', path: 'curve', fillRule: 'nonzero'}
    ],
    states: {
      initial: 'idle',
      states: ['idle', 'pressed', 'released'],
      transitions: [
        {from: 'idle', to: 'pressed', on: 'pointer.down'},
        {from: 'pressed', to: 'released', on: 'pointer.up'},
        {from: 'released', to: 'idle', on: 'release'}
      ]
    },
    tracks: [
      {
        target: 'destination.content',
        property: 'scale',
        keys: [
          [0, 0.96],
          [1, 1]
        ],
        easing: 'ease-out'
      },
      {
        target: 'node.clamped',
        property: 'value',
        keys: [
          [0, 0],
          [1, 1]
        ]
      },
      {
        target: 'path.curve',
        property: 'offsetDistance',
        keys: [
          [0, 0],
          [1, 1]
        ]
      },
      {
        target: 'mask.wipe',
        property: 'progress',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }
    ],
    fallback: 'host'
  },
  contribution: 'depth'
})

export const visualCases = [
  ...cleanRoleSamples,
  featureSample,
  visualArchiveCase({id: 'layout-derived-sample', sample: 'derived', category: 'layouts', document: clone(derivedLayout), contribution: 'derived'}),
  visualArchiveCase({
    id: 'layout-derived-version-too-low',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedLayout),
    contribution: 'derived',
    manifest: {...clone(derivedManifest), minAppVersion: '0.6.2'},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-hide-title',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', base: 'builtin/player@1', adjustments: [{op: 'hide', region: 'player.title'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-hidden-region',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'column', children: [{type: 'region', id: 'player.title', accept: 'title', hidden: true}]}},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-hidden-required-action',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', hidden: true}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-hidden-invalid-type',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'region', id: 'player.title', accept: 'title', hidden: 'yes'}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-base-object',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: {kind: 'builtin', surface: 'player', version: 1}},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-mini-player-window',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'mini-player-window', base: 'builtin/mini-player-window@1', adjustments: [{op: 'hide', region: 'player.lyrics_toggle'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-player-bar',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player-bar', base: {kind: 'builtin', surface: 'player-bar', version: 1}, adjustments: [{op: 'remove', region: 'player.queue'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-cross-package-authorized',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedCrossReference),
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-sequential-replace',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'control', optional: true}},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-removed-unauthorized-ref',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true, children: [{type: 'component', ref: 'studio.split/widgets/dial'}]}},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'control', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    manifest: {...clone(derivedManifest), dependencies: []},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-base',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: 'builtin/player@9'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-plugin-base',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: 'studio.split/layouts/compact'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-surface-mismatch',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), surface: 'lyrics'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-mixed-root',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), root: {type: 'space'}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-field',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), extra: true},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-missing-adjustments',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', base: 'builtin/player@1', capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-region',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'hide', region: 'player.missing'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-anchor',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', after: 'player.missing'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-move-both-anchors',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', before: 'player.back', after: 'player.title'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-move-self',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', before: 'player.favorite'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-hide',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'compact-player', base: 'builtin/compact-player@1', adjustments: [{op: 'hide', region: 'player.primary'}], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-remove',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'compact-player', base: 'builtin/compact-player@1', adjustments: [{op: 'remove', region: 'player.primary'}], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-replace',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'compact-player',
      base: 'builtin/compact-player@1',
      adjustments: [{op: 'replace', region: 'player.primary', node: {type: 'region', id: 'player.primary', accept: 'control'}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-region-id',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.title', accept: 'title'}}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-nested-region',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'remove', region: 'player.queue'},
        {op: 'replace', region: 'player.accessory', node: {type: 'column', children: [{type: 'region', id: 'player.queue', accept: 'control'}]}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-hidden-base-region',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'hide', region: 'player.commands'},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.commands', accept: 'control', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-added-regions',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'floating-lyrics',
      base: 'builtin/floating-lyrics@1',
      adjustments: [
        {
          op: 'replace',
          region: 'lyrics.content',
          node: {
            type: 'column',
            gap: 'small',
            padding: 'small',
            children: [
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                children: [
                  {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
                  {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, width: 148}
                ]
              },
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                grow: 1,
                children: [
                  {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1, minHeight: 48},
                  {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true, width: 64}
                ]
              },
              {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
            ]
          }
        }
      ],
      platforms: ['macos', 'windows', 'linux', 'android'],
      capabilities: ['visual.layout']
    },
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-platform-not-in-manifest',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), platforms: ['windows']},
    contribution: 'derived',
    manifest: {...clone(derivedManifest), platforms: ['macos']},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-platform-unsupported-by-surface',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'mini-player-window', base: 'builtin/mini-player-window@1', adjustments: [], platforms: ['android'], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-cross-package-unauthorized',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedCrossReference),
    contribution: 'derived',
    manifest: {...clone(derivedManifest), dependencies: []},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-depth-limit',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {
          op: 'replace',
          region: 'player.lyrics',
          node: Array.from({length: 12}).reduce(inner => ({type: 'row', children: [inner]}), {type: 'space'})
        }
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-node-limit',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'compact-player',
      base: 'builtin/compact-player@1',
      adjustments: [{op: 'replace', region: 'player.lyrics', node: {type: 'row', children: Array.from({length: 250}, () => ({type: 'space'}))}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unsupported-capability',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), capabilities: ['visual.layout', 'render.worker']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-missing-required-capability',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), capabilities: []},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-sensitive-param',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [{op: 'replace', region: 'player.accessory', node: {type: 'component', ref: 'studio.split/widgets/dial', params: {accountToken: 'x'}}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-node-type',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'replace', region: 'player.volume', node: {type: 'iframe'}}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-mini-window-full',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(studioLayout), surface: 'mini-player-window', platforms: ['macos'], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-mini-window-platform-unsupported',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(studioLayout), surface: 'mini-player-window', platforms: ['android'], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'depth-derived-capabilities', sample: 'river', category: 'effects', document: baseDepth, contribution: 'depth'}),
  visualArchiveCase({id: 'highlight-derived-capabilities', sample: 'luna', category: 'effects', document: baseHighlight, contribution: 'word-highlight'}),
  visualArchiveCase({id: 'layout-derived-capabilities', sample: 'studio', category: 'layouts', document: baseLayout, contribution: 'compact'}),
  visualArchiveCase({id: 'widget-derived-capabilities', sample: 'studio', category: 'widgets', document: baseWidget, contribution: 'dial'}),
  visualArchiveCase({id: 'preset-derived-capabilities', sample: 'studio', category: 'presets', document: basePreset, contribution: 'clear-dream'}),
  visualArchiveCase({id: 'audio-time-fallback', sample: 'wave', category: 'effects', document: clone(waveDrawing), contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-canvas2d', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['audio.bands', 'visual.keyframes', 'visual.paths', 'render.canvas2d'], drawing: {...clone(waveDrawing.drawing), backend: 'canvas2d'}}, contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-three', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), backend: 'three'}}, contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-missing-webgl-capability', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['audio.bands', 'visual.keyframes', 'visual.paths', 'render.canvas2d']}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-unknown-backend', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), backend: 'webgpu'}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-oversized-instances', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [{...clone(waveDrawing.drawing.layers[3]), count: 257}]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-unknown-path', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [{...clone(waveDrawing.drawing.layers[2]), path: 'missing'}]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-duplicate-layer', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [clone(waveDrawing.drawing.layers[0]), clone(waveDrawing.drawing.layers[0])]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-bars-without-audio', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['visual.keyframes', 'visual.paths', 'render.webgl2']}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'depth-duplicate-sample', sample: 'river', category: 'effects', document: clone(riverDepth), contribution: 'depth'}),
  visualArchiveCase({id: 'highlight-duplicate-sample', sample: 'luna', category: 'effects', document: clone(lunaHighlight), contribution: 'word-highlight'}),
  visualArchiveCase({id: 'layout-sample', sample: 'studio', category: 'layouts', document: clone(studioLayout), contribution: 'compact'}),
  visualArchiveCase({id: 'widget-sample', sample: 'studio', category: 'widgets', document: clone(studioWidget), contribution: 'dial'}),
  visualArchiveCase({id: 'preset-sample', sample: 'studio', category: 'presets', document: clone(studioPreset), contribution: 'clear-dream'}),
  visualArchiveCase({id: 'unknown-field', sample: 'river', category: 'effects', document: {...baseDepth, style: 'opacity:0'}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'wrong-schema', sample: 'river', category: 'effects', document: {...baseDepth, schema: 2}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-role', sample: 'river', category: 'effects', document: {...baseDepth, match: {role: 'cassette'}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-intent', sample: 'river', category: 'effects', document: {...baseDepth, match: {role: 'navigation.stack', intent: 'teleport'}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-driver', sample: 'river', category: 'effects', document: {...baseDepth, driver: 'page.timeline'}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'missing-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress', 'visual.keyframes', 'render.shader']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unsupported-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress', 'visual.keyframes', 'render.worker']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'platform-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['visual.keyframes', 'input.wheel']}, contribution: 'depth', error: 'invalid_argument', platforms: ['car'], manifest: {...clone(riverManifest), platforms: ['car']}}),
  visualArchiveCase({id: 'document-platform-outside-manifest', sample: 'river', category: 'effects', document: {...baseDepth, platforms: ['windows']}, contribution: 'depth', error: 'invalid_argument', manifest: {...clone(riverManifest), platforms: ['ios']}}),
  visualArchiveCase({
    id: 'unknown-property',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'zIndex',
          keys: [
            [0, 0],
            [1, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'unknown-target',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: '../../style',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'over-tracks',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: Array.from({length: 65}, () => ({
        target: 'destination.content',
        property: 'opacity',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }))
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'over-keyframes', sample: 'river', category: 'effects', document: {...baseDepth, tracks: [{target: 'destination.content', property: 'opacity', keys: Array.from({length: 129}, (_, i) => [i / 128, 0.5])}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'keyframe-order',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0.5, 0],
            [0.2, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'keyframe-range',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 2]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'non-finite-number',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 1e308 * 1e308]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'node-cycle',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      capabilities: ['navigation.progress', 'visual.keyframes'],
      nodes: [
        {id: 'a', op: 'add', inputs: ['b', 'b']},
        {id: 'b', op: 'add', inputs: ['a', 'a']}
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'node-unknown-ref', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'sin', inputs: ['missing']}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-over-limit', sample: 'river', category: 'effects', document: {...baseDepth, nodes: Array.from({length: 257}, (_, index) => ({id: `n${index}`, op: 'const', value: 0}))}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-depth-limit', sample: 'river', category: 'effects', document: {...baseDepth, nodes: Array.from({length: 13}, (_, index) => (index === 0 ? {id: 'n0', op: 'const', value: 0} : {id: `n${index}`, op: 'sin', inputs: [`n${index - 1}`]}))}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-unknown-op', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'eval', value: 'alert(1)'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-unknown-param', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'param', name: 'missing'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'path-bad-kind', sample: 'river', category: 'effects', document: {...baseDepth, paths: [{id: 'p', kind: 'bezier', from: [0, 0], to: [1, 1]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'path-bad-points', sample: 'river', category: 'effects', document: {...baseDepth, paths: [{id: 'p', kind: 'polyline', points: [[0, 0]]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'mask-unknown-path', sample: 'river', category: 'effects', document: {...baseDepth, masks: [{id: 'm', kind: 'path', path: 'missing'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'mask-bad-stop', sample: 'river', category: 'effects', document: {...baseDepth, masks: [{id: 'm', kind: 'linear-gradient', from: [0, 0], to: [1, 0], stops: [{at: 0, color: '#000'}]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-unknown-target', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle'], transitions: [{from: 'idle', to: 'pressed', on: 'pointer.down'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-unknown-event', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle', 'pressed'], transitions: [{from: 'idle', to: 'pressed', on: 'command.execute'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-command-action', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle', 'pressed'], transitions: [{from: 'idle', to: 'pressed', on: 'pointer.down', action: 'player.play'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'param-bad-default', sample: 'river', category: 'effects', document: {...baseDepth, params: [{id: 'strength', type: 'number', default: 2, min: 0, max: 1}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'param-duplicate',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      params: [
        {id: 'x', type: 'number', default: 0},
        {id: 'x', type: 'number', default: 1}
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-unknown-action',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'tap', bindings: [{event: 'tap', action: 'player.destroy'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-missing-permission',
    sample: 'studio',
    category: 'widgets',
    document: {...clone(studioWidget), gestures: [{id: 'g', kind: 'rotation', axis: 'angle', bindings: [{event: 'update', action: 'player.setVolume', mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1}}]}]},
    contribution: 'dial',
    error: 'invalid_argument',
    manifest: {...clone(studioManifest), permissions: []}
  }),
  visualArchiveCase({
    id: 'widget-out-of-range-action',
    sample: 'studio',
    category: 'widgets',
    document: {...clone(studioWidget), gestures: [{id: 'g', kind: 'drag', axis: 'x', bindings: [{event: 'update', action: 'player.setVolume', mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 2}}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'widget-unknown-surface', sample: 'studio', category: 'widgets', document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], surfaces: ['hologram']}, contribution: 'dial', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'widget-bad-gesture',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'rotate-forever', bindings: [{event: 'tap', action: 'display.next'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-bad-binding-event',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'tap', bindings: [{event: 'explode', action: 'display.next'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'widget-missing-gesture-capability', sample: 'studio', category: 'widgets', document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'input.gesture', 'input.pointer']}, contribution: 'dial', error: 'invalid_argument'}),
  visualArchiveCase({id: 'layout-unknown-surface', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], surface: 'shader'}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'layout-depth-limit',
    sample: 'studio',
    category: 'layouts',
    document: {
      ...baseLayout,
      capabilities: ['visual.layout'],
      root: (() => {
        let node = {type: 'space'}
        for (let i = 0; i < 13; i++) node = {type: 'column', children: [node]}
        return node
      })()
    },
    contribution: 'compact',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-duplicate-region',
    sample: 'studio',
    category: 'layouts',
    document: {
      ...baseLayout,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'same', accept: 'text.line'},
          {type: 'region', id: 'same', accept: 'control'}
        ]
      }
    },
    contribution: 'compact',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'layout-unknown-action', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], root: {type: 'region', id: 'p', accept: 'control', requiredAction: 'destroyAll'}}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({id: 'layout-unknown-ref', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], root: {type: 'component', ref: 'other.author/widgets/unknown'}}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-unauthorized-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.lyrics': 'other.author/effects/arc'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-private-host-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.primary': 'host/private/internal'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-unknown-host-control', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.primary': 'host/controls/secret'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-dangling-own-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.lyrics': 'studio.split/effects/missing'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-sensitive-param-key', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], params: {accountToken: 'x'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-url-param', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], params: {accent: 'https://example.com/a'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-bad-layout-category', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], layout: 'luna.type/effects/word-highlight'}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-host-control-layout', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], layout: 'host/controls/playPause'}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'manifest-entry-missing', sample: 'river', category: 'effects', document: baseDepth, contribution: 'depth', error: 'invalid_argument', dropFile: 'effects/depth.json'}),
  visualArchiveCase({id: 'manifest-entry-too-large', sample: 'river', category: 'effects', document: {...baseDepth, padding: 'x'.repeat(70000)}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'manifest-path-traversal',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'effects/../depth.json'
      files['depth.json'] = doc
    }
  }),
  visualArchiveCase({
    id: 'manifest-wrong-root',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'layouts/depth.json'
      files['layouts/depth.json'] = doc
    }
  }),
  visualArchiveCase({
    id: 'manifest-non-json-entry',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'effects/depth.txt'
      files['effects/depth.txt'] = doc
    }
  })
]

export const visualMetadata = visual

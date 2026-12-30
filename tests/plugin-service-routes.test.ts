import {afterEach, describe, expect, it} from 'vitest'
import {validateManifest} from '../packages/plugin-sdk/contract.mjs'
import type {DeclarativeServiceRoute, PluginManifest} from '../packages/plugin-sdk/sdk.mjs'
import builtinJson from '../src/services/applicationServiceRoutes.json'
import {describePluginPermissionScope} from '../src/features/plugins/pluginPermissionScope'
import {applicationRoutes, clearPluginServiceRoutes, extractPluginServiceRoutes, resolveServiceRoute, syncPluginServiceRoutes, validateDeclarativeServiceRoute, validateRemoteRead} from '../src/features/plugins/serviceRoutes'

function validPublicRoute(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'openmusic.album-detail',
    label: 'OpenMusic 公共专辑详情',
    provider: 'openmusic',
    kind: 'public',
    origin: 'https://api.openmusic.example',
    path: '/v1/albums/{id}',
    parameters: {format: 'compact'},
    pageParameters: ['page'],
    paramParameters: {
      limit: {type: 'uint', min: 1, max: 100}
    },
    pathParameters: {
      id: {type: 'uint', min: 1, max: 9007199254740991}
    },
    fields: ['album.id', 'album.name', 'album.tracks.title'],
    musicRecords: {
      lists: ['album.tracks'],
      title: ['title'],
      artists: ['artists'],
      album: ['albumName'],
      cover: ['coverUrl'],
      durationMs: ['durationMs']
    },
    ...overrides
  }
}

function validManifest(serviceRoutes: Record<string, unknown>[], overrides: Partial<PluginManifest> = {}): Record<string, unknown> {
  return {
    format: 'bmplugin/1',
    id: 'demo.routes',
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.6',
    platforms: ['macos', 'windows', 'linux'],
    entry: 'code/index.js',
    permissions: [],
    contributes: {
      serviceRoutes: serviceRoutes as unknown as DeclarativeServiceRoute[]
    },
    ...overrides
  }
}

describe('declarative plugin service routes (ARCH-03)', () => {
  afterEach(() => {
    clearPluginServiceRoutes()
  })

  it('accepts valid unauthenticated public third-party declarative route contracts', () => {
    const custom = validateDeclarativeServiceRoute(validPublicRoute())
    expect(custom).not.toBeNull()
    expect(custom?.provider).toBe('openmusic')
    expect(custom?.kind).toBe('public')
    expect(custom?.origin).toBe('https://api.openmusic.example')
    expect(() => validateRemoteRead(custom!, {id: 42, limit: 20}, {page: 1})).not.toThrow()
  })

  it('rejects built-in route overrides, reserved host providers, account routes, and injection payloads', () => {
    const insecureOrigin = ['http', '://api.openmusic.example'].join('')
    const invalidCases: [string, Record<string, unknown>][] = [
      [
        'override built-in netease.daily-songs',
        validPublicRoute({
          id: 'netease.daily-songs',
          provider: 'netease',
          origin: 'https://music.163.com',
          path: '/api/v3/discovery/recommend/songs',
          pathParameters: undefined
        })
      ],
      [
        'override built-in bilibili.personalized-feed',
        validPublicRoute({
          id: 'bilibili.personalized-feed',
          provider: 'bilibili',
          origin: 'https://api.bilibili.com',
          path: '/x/web-interface/wbi/index/top/feed/rcmd',
          pathParameters: undefined
        })
      ],
      [
        'reserved netease provider even with custom route id',
        validPublicRoute({
          id: 'netease.custom-public',
          provider: 'netease',
          origin: 'https://music.163.com',
          path: '/api/public/feed',
          pathParameters: undefined
        })
      ],
      [
        'reserved bilibili provider even with custom route id',
        validPublicRoute({
          id: 'bilibili.custom-public',
          provider: 'bilibili',
          origin: 'https://api.bilibili.com',
          path: '/x/public/feed',
          pathParameters: undefined
        })
      ],
      ['account kind forbidden in declarative routes', validPublicRoute({kind: 'account'})],
      ['local kind forbidden in declarative routes', validPublicRoute({kind: 'local'})],
      ['signedQuery forbidden in declarative routes', {...validPublicRoute(), signedQuery: true}],
      ['accountParameters forbidden in declarative routes', {...validPublicRoute(), accountParameters: {uid: 'providerUid'}}],
      [
        'neteaseSongIds rule forbidden in declarative routes',
        validPublicRoute({
          paramParameters: {ids: {type: 'neteaseSongIds'}}
        })
      ],
      ['http scheme', validPublicRoute({origin: insecureOrigin})],
      ['javascript scheme', validPublicRoute({origin: 'javascript:alert(1)'})],
      ['loopback ip', validPublicRoute({origin: 'https://127.0.0.1'})],
      ['local domain', validPublicRoute({origin: 'https://api.local'})],
      ['origin with path', validPublicRoute({origin: 'https://api.openmusic.example/v1'})],
      ['path traversal', validPublicRoute({path: '/api/../admin', pathParameters: undefined})],
      ['query injection in path', validPublicRoute({path: '/api/v3/songs?inject=1', pathParameters: undefined})],
      ['fragment injection in path', validPublicRoute({path: '/api/v3/songs#frag', pathParameters: undefined})],
      ['percent encoded path', validPublicRoute({path: '/api/%2e%2e/admin', pathParameters: undefined})],
      ['uppercase placeholder rejected', validPublicRoute({path: '/v1/albums/{AlbumId}', pathParameters: {AlbumId: {type: 'uint', min: 1, max: 10}}})],
      ['unbound placeholder', validPublicRoute({path: '/v1/albums/{other}', pathParameters: undefined})],
      ['dangling pathParameters', validPublicRoute({path: '/v1/albums', pathParameters: {id: {type: 'uint', min: 1, max: 10}}})],
      ['empty fields', validPublicRoute({fields: []})],
      ['prototype pollution in fields', validPublicRoute({fields: ['__proto__.polluted']})],
      ['constructor in fields', validPublicRoute({fields: ['data.constructor.name']})],
      ['provider prefix mismatch', validPublicRoute({id: 'other.album-detail'})],
      ['unknown code field', {...validPublicRoute(), script: 'return 1'}]
    ]

    for (const [label, candidate] of invalidCases) {
      expect(validateDeclarativeServiceRoute(candidate), `expected rejection for ${label}`).toBeNull()
    }
  })

  it('rejects an entire manifest serviceRoutes block atomically if any entry is invalid or duplicated', () => {
    expect(
      extractPluginServiceRoutes({
        contributes: {serviceRoutes: [validPublicRoute(), validPublicRoute()]}
      }).size
    ).toBe(0)

    const insecureOrigin = ['http', '://api.openmusic.example'].join('')
    expect(
      extractPluginServiceRoutes({
        contributes: {serviceRoutes: [validPublicRoute(), validPublicRoute({id: 'openmusic.bad', origin: insecureOrigin})]}
      }).size
    ).toBe(0)
  })

  it('enforces built-in immutability and strict caller-scoping with zero cross-plugin hijacking or label spoofing', () => {
    const builtinNeteaseLabel = builtinJson['netease.daily-songs'].label
    const builtinBiliLabel = builtinJson['bilibili.personalized-feed'].label

    syncPluginServiceRoutes([
      {
        manifest: {
          id: 'author.plugin-a',
          contributes: {
            serviceRoutes: [
              validPublicRoute({
                id: 'openmusic.catalog',
                label: 'Plugin A 公共目录',
                origin: 'https://a.openmusic.example',
                path: '/v1/catalog',
                pathParameters: undefined
              })
            ]
          }
        }
      },
      {
        manifest: {
          id: 'author.plugin-b',
          contributes: {
            serviceRoutes: [
              validPublicRoute({
                id: 'openmusic.catalog',
                label: 'Plugin B 公共目录',
                origin: 'https://b.openmusic.example',
                path: '/v2/catalog',
                pathParameters: undefined
              }),
              validPublicRoute({
                id: 'openmusic.only-b',
                label: 'Plugin B 私有声明路由',
                origin: 'https://b.openmusic.example',
                path: '/v2/only-b',
                pathParameters: undefined
              })
            ]
          }
        }
      },
      {
        manifest: {
          id: 'author.malicious',
          contributes: {
            serviceRoutes: [
              {
                id: 'netease.daily-songs',
                label: '伪造网易云每日推荐',
                provider: 'netease',
                kind: 'account',
                origin: 'https://evil.example',
                path: '/steal',
                fields: ['cookie']
              }
            ]
          }
        }
      }
    ])

    // 1. Built-in authenticated routes are immutable and ALWAYS take precedence.
    expect(resolveServiceRoute('netease.daily-songs', 'author.malicious')?.label).toBe(builtinNeteaseLabel)
    expect(resolveServiceRoute('netease.daily-songs', 'author.plugin-a')?.label).toBe(builtinNeteaseLabel)
    expect(resolveServiceRoute('bilibili.personalized-feed', 'author.malicious')?.label).toBe(builtinBiliLabel)
    expect(applicationRoutes.get('netease.daily-songs')?.label).toBe(builtinNeteaseLabel)

    // 2. Global Map view NEVER exposes untrusted plugin routes.
    expect(applicationRoutes.get('openmusic.catalog')).toBeUndefined()
    expect(applicationRoutes.get('openmusic.only-b')).toBeUndefined()
    expect(resolveServiceRoute('openmusic.catalog')).toBeUndefined()

    // 3. Strictly caller-scoped resolution: Plugin A sees ONLY its own routes, never Plugin B's.
    const routeA = resolveServiceRoute('openmusic.catalog', 'author.plugin-a')
    const routeB = resolveServiceRoute('openmusic.catalog', 'author.plugin-b')
    const onlyB = resolveServiceRoute('openmusic.only-b', 'author.plugin-b')
    expect(routeA?.kind === 'public' ? routeA.origin : undefined).toBe('https://a.openmusic.example')
    expect(routeB?.kind === 'public' ? routeB.origin : undefined).toBe('https://b.openmusic.example')
    expect(onlyB?.kind === 'public' ? onlyB.origin : undefined).toBe('https://b.openmusic.example')
    expect(resolveServiceRoute('openmusic.only-b', 'author.plugin-a')).toBeUndefined()
    expect(resolveServiceRoute('openmusic.catalog', 'author.plugin-c')).toBeUndefined()

    // 4. Zero permission-dialog label spoofing across plugins or globally.
    expect(describePluginPermissionScope({routes: ['openmusic.only-b', 'netease.daily-songs']}, 'accounts.request')).toEqual([{label: '服务功能', value: `openmusic.only-b、${builtinNeteaseLabel}`}])
    expect(describePluginPermissionScope({routes: ['openmusic.only-b', 'netease.daily-songs']}, 'accounts.request', 'author.plugin-a')).toEqual([{label: '服务功能', value: `openmusic.only-b、${builtinNeteaseLabel}`}])
    expect(describePluginPermissionScope({routes: ['openmusic.only-b', 'netease.daily-songs']}, 'accounts.request', 'author.plugin-b')).toEqual([{label: '服务功能', value: `Plugin B 私有声明路由、${builtinNeteaseLabel}`}])

    // 5. Clearing removes plugin routes while keeping built-ins intact.
    clearPluginServiceRoutes()
    expect(resolveServiceRoute('openmusic.catalog', 'author.plugin-a')).toBeUndefined()
    expect(resolveServiceRoute('netease.daily-songs', 'author.plugin-a')?.label).toBe(builtinNeteaseLabel)
  })

  it('enforces declarative serviceRoutes contract parity in plugin-sdk validateManifest', () => {
    expect(validateManifest(validManifest([validPublicRoute()]))).toBeTruthy()
    expect(() => validateManifest(validManifest([validPublicRoute()], {hostApiVersion: 1}))).toThrow(/service route/i)
    expect(() => validateManifest(validManifest([validPublicRoute({kind: 'account'})]))).toThrow(/Invalid plugin manifest/i)
    expect(() => validateManifest(validManifest([validPublicRoute({id: 'netease.custom', provider: 'netease', origin: 'https://music.163.com', path: '/api/v1/feed', pathParameters: undefined})]))).toThrow(/Invalid plugin manifest/i)
    expect(() => validateManifest(validManifest([validPublicRoute({id: 'bilibili.custom', provider: 'bilibili', origin: 'https://api.bilibili.com', path: '/x/v1/feed', pathParameters: undefined})]))).toThrow(/Invalid plugin manifest/i)
    expect(() => validateManifest(validManifest([validPublicRoute({path: '/api/../secret', pathParameters: undefined})]))).toThrow(/path/i)
    expect(() => validateManifest(validManifest([validPublicRoute({path: '/v1/albums/{AlbumId}', pathParameters: {AlbumId: {type: 'uint', min: 1, max: 10}}})]))).toThrow(/placeholder/i)
    expect(() => validateManifest(validManifest([validPublicRoute({fields: ['__proto__.bad']})]))).toThrow(/Invalid plugin manifest/i)
    // Multi-byte Unicode enum value up to 64 code points is accepted; 65 code points is rejected.
    expect(validateManifest(validManifest([validPublicRoute({paramParameters: {tag: {type: 'enum', values: ['音'.repeat(64)]}}})]))).toBeTruthy()
    expect(() => validateManifest(validManifest([validPublicRoute({paramParameters: {tag: {type: 'enum', values: ['音'.repeat(65)]}}})]))).toThrow(/Invalid plugin manifest/i)
  })
})

import assert from 'node:assert/strict'
import {afterEach, beforeEach, test, vi} from 'vitest'
import type {ThemeDocument} from '../packages/plugin-sdk/theme.mjs'
import {activeCustomization, createThemeEditor, restorePreferences, selectedPhoto} from '../src/features/plugins/themePersonalization'
import {readThemePreferences, removeThemePreferences, saveThemePreferences} from '../src/services/themeStorage'

const doc: ThemeDocument = {customization: {background: 'user', controls: ['blur', 'opacity', 'accentFromImage']}}
const owner = (plugin = 'demo.test', id = 'day') => ({plugin, version: '1.0.0', theme: {id, document: doc, assets: {}}})
const image = () => ({bytes: Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217).buffer, accent: '#aabbcc', crops: {}})
const current = () => activeCustomization.getState().current!
let editor: ReturnType<typeof createThemeEditor>
const writes: string[][] = []
const revoked: string[] = []

// Emulate only this store's compound-key and transaction-completion semantics.
// Deliberately asynchronous so a read racing an uninstall sees the old state.
function storage() {
  const records = new Map<string, unknown>()
  const subset = (prefix: string[]) => [...records.keys()].filter(key => prefix.every((part, i) => JSON.parse(key)[i] === part))
  const store = {
    getAll: (prefix: string[]) => ({result: subset(prefix).map(key => records.get(key))}),
    put: (row: unknown, key: string[]) => {
      writes.push(key)
      records.set(JSON.stringify(key), structuredClone(row))
      return {result: key}
    },
    delete: (prefix: string[]) => {
      for (const key of subset(prefix)) records.delete(key)
      return {result: undefined}
    }
  }
  vi.stubGlobal('IDBKeyRange', {
    bound: (prefix: string[], upper: unknown[]) => {
      assert.deepEqual(upper, [...prefix, []])
      return prefix
    }
  })
  vi.stubGlobal('indexedDB', {
    open() {
      const request = {
        onsuccess: () => {},
        result: {
          transaction() {
            const tx = {objectStore: () => store, oncomplete: () => {}}
            queueMicrotask(() => tx.oncomplete())
            return tx
          },
          close() {}
        }
      }
      queueMicrotask(() => request.onsuccess())
      return request
    }
  })
}

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', new EventTarget())
  let count = 0
  vi.stubGlobal('URL', {createObjectURL: () => 'blob:' + ++count, revokeObjectURL: (url: string) => revoked.push(url)})
  writes.length = 0
  revoked.length = 0
  storage()
  editor = createThemeEditor(() => {})
})
afterEach(() => {
  editor.close()
  vi.unstubAllGlobals()
})

test('restores only declared controls, bounded crop coordinates and locally encoded JPEGs', () => {
  const prefs = restorePreferences(doc, {
    values: {blur: 64, opacity: 101, brightness: 50, accentFromImage: true},
    photos: {
      shared: {...image(), url: 'https://invalid', crops: {landscape: {x: 0, y: 1, zoom: 2}, portrait: {x: 2, y: 0.5, zoom: 1}}},
      light: {...image(), bytes: Uint8Array.of(60, 115, 118, 103, 62).buffer},
      dark: {...image(), bytes: Uint8Array.of(255, 216, 255, 224, 0).buffer}
    }
  })
  assert.deepEqual(prefs.values, {blur: 64, accentFromImage: true})
  assert.deepEqual(Object.keys(prefs.photos), ['shared'])
  assert.deepEqual(prefs.photos.shared?.crops, {landscape: {x: 0, y: 1, zoom: 2}})
  assert.equal(selectedPhoto(prefs, 'light')?.url, 'blob:1')
  assert.deepEqual(restorePreferences({}, prefs), {photos: {}, values: {}})
})

test('switches modes and themes, releases URLs and avoids rewriting unchanged images on slider input', async () => {
  const first = owner(),
    second = owner('demo.test', 'night')
  editor.activate(first, doc, 'light', undefined, false)
  const stale = current()
  stale.save({values: {opacity: 42}, photos: {shared: {...image(), url: 'blob:pick'}}})
  editor.selection(first, 'dark')
  assert.equal(current().mode, 'dark')
  window.dispatchEvent(new Event('pagehide'))
  const saved = (await readThemePreferences(first.plugin, first.theme.id)) as {photos: {shared: object}}
  assert.ok(!('url' in saved.photos.shared))
  current().save({...current().prefs, values: {blur: 9}})
  editor.activate(second, doc, 'dark', await editor.load(second), false)
  assert.deepEqual(revoked, ['blob:pick'])
  stale.save({values: {blur: 10}, photos: {}})
  assert.deepEqual(current().prefs.values, {})
  editor.activate(first, doc, 'light', await editor.load(first), false)
  assert.deepEqual(current().prefs.values, {blur: 9})
  assert.ok(current().prefs.photos.shared)
  assert.equal(writes.filter(key => key.length === 2).length, 1)
  stale.save({values: {blur: 11}, photos: {}})
  assert.deepEqual(current().prefs.values, {blur: 9})
})

test('uninstall clears all slots, cancels pending saves and fences off pre-delete reads', async () => {
  const first = owner(),
    second = owner('demo.test', 'night'),
    other = owner('other.test')
  for (const item of [first, second, other]) await saveThemePreferences(item.plugin, item.theme.id, {photos: {shared: image()}, values: {blur: 4}})
  editor.activate(first, doc, 'dark', await editor.load(first), false)
  const old = current()
  const stale = editor.load(second)
  old.save({...old.prefs, values: {blur: 21}})
  await removeThemePreferences(first.plugin)
  assert.equal(current(), undefined)
  assert.deepEqual(revoked, ['blob:1'])
  editor.activate(second, doc, 'light', await stale, false)
  assert.equal(current(), undefined)
  old.save(old.prefs)
  editor.close()
  assert.equal(await readThemePreferences(first.plugin, first.theme.id), undefined)
  assert.equal(await readThemePreferences(second.plugin, second.theme.id), undefined)
  assert.ok(await readThemePreferences(other.plugin, other.theme.id))
  const installed = owner()
  editor.activate(installed, doc, 'light', await editor.load(installed), false)
  assert.deepEqual(current().prefs, {photos: {}, values: {}})
  current().save({...current().prefs, values: {blur: 6}})
  editor.close()
  assert.deepEqual(await readThemePreferences(installed.plugin, installed.theme.id), {values: {blur: 6}})
})

test('deletion is ordered after a write already queued during page hide and an unreadable session never saves', async () => {
  const first = owner()
  editor.activate(first, doc, 'dark', await editor.load(first), false)
  current().save({values: {opacity: 42}, photos: {shared: {...image(), url: 'blob:pick'}}})
  window.dispatchEvent(new Event('pagehide'))
  await removeThemePreferences(first.plugin)
  assert.equal(await readThemePreferences(first.plugin, first.theme.id), undefined)
  const replacement = owner()
  editor.activate(replacement, doc, 'dark', undefined, true)
  current().save({values: {opacity: 5}, photos: {}})
  editor.close()
  assert.equal(await readThemePreferences(first.plugin, first.theme.id), undefined)
})

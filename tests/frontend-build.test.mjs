import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {scanJsRuntimeCompat, verifyFrontendBuild, verifyStandaloneJsFiles} from '../scripts/verify-frontend-build.mjs'

async function writeBundleFixture(directory, {edition = 'standard', platform = 'shared', target = 'chrome66', files}) {
  await mkdir(join(directory, 'assets'), {recursive: true})
  const manifest = {edition, platform, target, files: {}}
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(directory, name), content)
    manifest.files[name] = createHash('sha256').update(content).digest('hex')
  }
  await writeFile(join(directory, 'frontend-build.json'), JSON.stringify(manifest))
  return manifest
}

test('frontend verification checks the edition, target and the bytes passed to the packager', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-frontend-build-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const manifest = await writeBundleFixture(directory, {
    edition: 'standard',
    platform: 'android',
    target: 'chrome105',
    files: {
      'index.html': 'index.html',
      'boot.js': 'boot.js',
      'boot.css': 'boot.css',
      'assets/app.js': 'assets/app.js'
    }
  })
  assert.deepEqual(await verifyFrontendBuild(directory, 'standard', 'chrome105', 'android'), manifest)
  await assert.rejects(verifyFrontendBuild(directory, 'large-screen', 'chrome105'), /Unexpected frontend edition/)
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'chrome66'), /Unexpected Vite target/)
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'chrome105', 'windows'), /Unexpected frontend platform/)
  await writeFile(join(directory, 'boot.js'), 'changed')
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'chrome105'), /checksum mismatch for boot.js/)
  delete manifest.files['boot.js']
  await writeFile(join(directory, 'frontend-build.json'), JSON.stringify(manifest))
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'chrome105'), /Missing frontend asset boot.js/)
})

test('frontend verification bans unpolyfilled replaceChildren and queueMicrotask on legacy targets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-frontend-compat-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const html = '<!doctype html><script type="module" src="/assets/index.js"></script>'
  await writeBundleFixture(directory, {
    edition: 'large-screen',
    target: 'chrome66',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': 'export const ok = 1;',
      'assets/lazy.js': 'export function render(el, fn){ el.replaceChildren(); queueMicrotask(fn); }'
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'large-screen', 'chrome66'), /replaceChildren[\s\S]*queueMicrotask/)

  // Safari 13 supports queueMicrotask (12.1+) but still rejects unpolyfilled replaceChildren (14+).
  await writeBundleFixture(directory, {
    edition: 'standard',
    target: 'safari13',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': 'export const ok = 1;',
      'assets/lazy.js': 'export function render(el, fn){ el.replaceChildren(); queueMicrotask(fn); }'
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'safari13'), error => {
    assert.match(error.message, /replaceChildren/)
    assert.doesNotMatch(error.message, /queueMicrotask/)
    return true
  })

  // Installing polyfills in the module entry chunk satisfies lazy chunks on chrome66.
  const entryWithPolyfills = `
    if (typeof globalThis.queueMicrotask !== 'function') {
      Object.defineProperty(globalThis, 'queueMicrotask', {value: fn => Promise.resolve().then(fn)});
    }
    if (typeof Element.prototype.replaceChildren !== 'function') {
      Object.defineProperty(Element.prototype, 'replaceChildren', {value: function(){}});
    }
    if (typeof Object.hasOwn !== 'function') {
      Object.defineProperty(Object, 'hasOwn', {value: (o, k) => Object.prototype.hasOwnProperty.call(o, k)});
    }
    if (typeof Array.prototype.at !== 'function') {
      Object.defineProperty(Array.prototype, 'at', {value: function(i){ return this[i < 0 ? this.length + i : i]; }});
    }
  `
  await writeBundleFixture(directory, {
    edition: 'large-screen',
    target: 'chrome66',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': entryWithPolyfills,
      'assets/lazy.js': 'export function render(el, xs, fn){ el.replaceChildren(); queueMicrotask(fn); return Object.hasOwn(xs, "a") ? xs.at(-1) : null; }'
    }
  })
  await verifyFrontendBuild(directory, 'large-screen', 'chrome66')

  // boot.js runs before the module entry, so entry polyfills do not cover boot.js.
  await writeBundleFixture(directory, {
    edition: 'large-screen',
    target: 'chrome66',
    files: {
      'index.html': html,
      'boot.js': 'queueMicrotask(function(){});',
      'boot.css': 'body{}',
      'assets/index.js': entryWithPolyfills
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'large-screen', 'chrome66'), /queueMicrotask call in boot\.js/)
})

test('runtime compat scanner allows typeof-guarded calls and catches unpolyfilled standalone SDK built-ins', async t => {
  const guarded = scanJsRuntimeCompat(
    [
      {
        name: 'assets/vendor.js',
        entry: true,
        code: 'export const schedule = fn => typeof queueMicrotask === "function" ? queueMicrotask(fn) : Promise.resolve().then(fn);'
      }
    ],
    'chrome66'
  )
  assert.deepEqual(guarded.violations, [])

  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-sdk-compat-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const badSdk = join(directory, 'sdk-bad.mjs')
  const goodSdk = join(directory, 'sdk-good.mjs')
  await writeFile(badSdk, 'export function call(args, map){ return Object.hasOwn(map, "k") ? args.at(-1) : null }\n')
  await writeFile(goodSdk, 'const hasOwn = Object.prototype.hasOwnProperty; export function call(args, map){ return hasOwn.call(map, "k") ? args[args.length - 1] : null }\n')
  await assert.rejects(verifyStandaloneJsFiles([badSdk], 'chrome66'), /Object\.hasOwn[\s\S]*Array\.prototype\.at|Array\.prototype\.at[\s\S]*Object\.hasOwn/)
  await assert.rejects(verifyStandaloneJsFiles([badSdk], 'safari13'), /Object\.hasOwn/)
  const clean = await verifyStandaloneJsFiles([goodSdk], 'chrome66')
  assert.deepEqual(clean.violations, [])
})

test('L-19: frontend build verifier catches unpolyfilled replaceAll, toggleAttribute, and inert assignments on legacy targets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-l19-compat-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const html = '<!doctype html><script type="module" src="/assets/index.js"></script>'
  const lazyCode = `
    export function apply(el, text) {
      el.toggleAttribute('data-open', true);
      el.inert = true;
      return text.replaceAll('-', ' / ');
    }
  `

  // chrome66 lacks all three APIs
  await writeBundleFixture(directory, {
    edition: 'large-screen',
    target: 'chrome66',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': 'export const ok = 1;',
      'assets/lazy.js': lazyCode
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'large-screen', 'chrome66'), error => {
    assert.match(error.message, /String\.prototype\.replaceAll/)
    assert.match(error.message, /Element\.prototype\.toggleAttribute/)
    assert.match(error.message, /HTMLElement\.prototype\.inert/)
    return true
  })

  // safari13 supports toggleAttribute (12+), but rejects replaceAll (13.1+) and inert (15.5+)
  await writeBundleFixture(directory, {
    edition: 'standard',
    target: 'safari13',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': 'export const ok = 1;',
      'assets/lazy.js': lazyCode
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'safari13'), error => {
    assert.match(error.message, /String\.prototype\.replaceAll/)
    assert.match(error.message, /HTMLElement\.prototype\.inert/)
    assert.doesNotMatch(error.message, /Element\.prototype\.toggleAttribute/)
    return true
  })

  // chrome91 supports replaceAll (85+) and toggleAttribute (69+), but still rejects inert (102+)
  await writeBundleFixture(directory, {
    edition: 'standard',
    target: 'chrome91',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': 'export const ok = 1;',
      'assets/lazy.js': lazyCode
    }
  })
  await assert.rejects(verifyFrontendBuild(directory, 'standard', 'chrome91'), error => {
    assert.match(error.message, /HTMLElement\.prototype\.inert/)
    assert.doesNotMatch(error.message, /replaceAll|toggleAttribute/)
    return true
  })

  // Polyfilling all three in the module entry chunk satisfies lazy chunks on chrome66 & safari13
  const entryWithPolyfills = `
    if (typeof String.prototype.replaceAll !== 'function') {
      Object.defineProperty(String.prototype, 'replaceAll', {value: function(a, b){ return this.split(a).join(b); }});
    }
    if (typeof Element.prototype.toggleAttribute !== 'function') {
      Object.defineProperty(Element.prototype, 'toggleAttribute', {value: function(){ return true; }});
    }
    if (!('inert' in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, 'inert', {
        get(){ return this.hasAttribute('inert'); },
        set(v){ if (v) this.setAttribute('inert', ''); else this.removeAttribute('inert'); }
      });
    }
  `
  await writeBundleFixture(directory, {
    edition: 'large-screen',
    target: 'chrome66',
    files: {
      'index.html': html,
      'boot.js': 'window.__boot = true;',
      'boot.css': 'body{}',
      'assets/index.js': entryWithPolyfills,
      'assets/lazy.js': lazyCode
    }
  })
  await verifyFrontendBuild(directory, 'large-screen', 'chrome66')

  // Guarding inert assignment with `'inert' in el` is allowed even without a global polyfill
  const guarded = scanJsRuntimeCompat(
    [
      {
        name: 'assets/guarded.js',
        entry: true,
        code: 'export function lock(el){ if ("inert" in el) el.inert = true; }'
      }
    ],
    'chrome66'
  )
  assert.deepEqual(guarded.violations, [])
})

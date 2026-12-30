import assert from 'node:assert/strict'
import {readdir, readFile} from 'node:fs/promises'
import {join} from 'node:path'
import test from 'node:test'
import {buildRuntimeGraph} from '../scripts/architecture-baseline.mjs'

test('appShellCore remains zero-DOM (.ts only, no JSX) and never imports shell layers or @react-aria/@floating-ui', async () => {
  const dir = 'src/runtime/appShellCore'
  const entries = await readdir(dir, {withFileTypes: true})
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name)
  assert.ok(files.length >= 6, 'Expected headless modules in src/runtime/appShellCore')
  for (const name of files) {
    assert.ok(name.endsWith('.ts') && !name.endsWith('.tsx'), `appShellCore must stay zero-DOM (.ts only): ${name}`)
    const source = await readFile(join(dir, name), 'utf8')
    assert.doesNotMatch(source, /@react-aria|@floating-ui|react-dom/, `Forbidden UI dependency in ${name}`)
    assert.doesNotMatch(source, /from ['"]\.\.\/\.\.\/(?:app|large-screen)\//, `appShellCore must not depend on shell layers: ${name}`)
    assert.doesNotMatch(source, /from ['"]@tauri-apps\/api\/core['"]/, `appShellCore must not import raw invoke: ${name}`)
  }
})

test('large-screen runtime graph stays free of @react-aria, @floating-ui, and src/app imports', async () => {
  const {metafile} = await buildRuntimeGraph(['src/large-screen/main.tsx'])
  for (const [file, input] of Object.entries(metafile.inputs)) {
    assert.doesNotMatch(file, /^src\/app\//, `large-screen must never bundle src/app: ${file}`)
    assert.doesNotMatch(file, /@react-aria|@floating-ui/, `large-screen must never bundle @react-aria/@floating-ui: ${file}`)
    for (const dep of input.imports) {
      assert.doesNotMatch(dep.path, /@react-aria|@floating-ui/, `Forbidden large-screen import ${file} -> ${dep.path}`)
    }
  }
})

test('both shells consume shared appShellCore hooks and LargeSleep never hardcodes controlMobileAudio', async () => {
  const [appSource, largeAppSource, largeSleepSource, largeMainSource] = await Promise.all([readFile('src/app/App.tsx', 'utf8'), readFile('src/large-screen/LargeScreenApp.tsx', 'utf8'), readFile('src/large-screen/Sleep.tsx', 'utf8'), readFile('src/large-screen/main.tsx', 'utf8')])
  assert.match(appSource, /from '\.\.\/runtime\/appShellCore'/)
  assert.match(largeAppSource, /from '\.\.\/runtime\/appShellCore'/)
  assert.match(largeAppSource, /useExtensionNavigation\(/)
  assert.match(largeAppSource, /useSharedPlaylistSelection\(/)
  assert.match(largeAppSource, /useKeepScreenAwake\(/)
  assert.match(largeSleepSource, /useSleepTimerController\(/)
  assert.doesNotMatch(largeSleepSource, /controlMobileAudio/)
  assert.match(largeMainSource, /import '\.\.\/styles\/safe-area\.css'/)
})

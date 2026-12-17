import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const MIB = 1024 * 1024
const effects = []
const frames = new Map()
let frameNumber = 0

const {outputFiles} = await build({
  stdin: {
    contents: `
      export {DanmakuCanvas} from './src/features/lyrics/DanmakuCanvas'
      export {memorySnapshot, memoryAvailable, reserveMemory, resetMemoryPeaks, MEMORY_LIMITS} from './src/shared/memoryBudget'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'esm',
  jsx: 'transform',
  jsxFactory: 'globalThis.__dmJSX',
  plugins: [
    {
      name: 'danmaku-memory-mocks',
      setup(build) {
        build.onResolve({filter: /^react\/jsx-runtime$/}, () => ({path: 'jsx', namespace: 'mock'}))
        build.onResolve({filter: /^react$/}, () => ({path: 'react', namespace: 'mock'}))
        build.onResolve({filter: /playerStore$/}, () => ({path: 'player', namespace: 'mock'}))
        build.onLoad({filter: /.*/, namespace: 'mock'}, args => {
          let contents = `export const playbackClock=()=>globalThis.__dmClock; export const usePlayerStore={getState:()=>({status:'paused'}),subscribe:()=>()=>{}}`
          if (args.path === 'jsx') contents = 'export const jsx=()=>null; export const jsxs=()=>null;'
          if (args.path === 'react') contents = 'export const memo=x=>x; export const useRef=()=>({current:globalThis.__dmCanvas}); export const useEffect=f=>globalThis.__dmEffects.push(f); export const createElement=()=>null; export default {createElement}'
          return {contents, loader: 'js'}
        })
      }
    }
  ]
})

globalThis.__dmJSX = () => null
globalThis.__dmEffects = effects
globalThis.__dmClock = 0
globalThis.window = {
  devicePixelRatio: 2,
  addEventListener() {},
  removeEventListener() {},
  visualViewport: {
    addEventListener() {},
    removeEventListener() {}
  }
}
globalThis.screen = {
  orientation: {
    addEventListener() {},
    removeEventListener() {}
  }
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
globalThis.requestAnimationFrame = callback => {
  const id = ++frameNumber
  frames.set(id, callback)
  return id
}
globalThis.cancelAnimationFrame = id => frames.delete(id)

const draws = {drawImage: 0, strokeText: [], fillText: [], clears: 0}
const context = {
  font: '',
  globalAlpha: 1,
  textBaseline: '',
  lineWidth: 0,
  strokeStyle: '',
  fillStyle: '',
  measureText(text) {
    return {width: Math.max(100, String(text).length * 20)}
  },
  setTransform() {},
  clearRect() {
    draws.clears++
  },
  scale() {},
  fillText(text, x, y) {
    draws.fillText.push({text, x, y})
  },
  strokeText(text, x, y) {
    draws.strokeText.push({text, x, y})
  },
  drawImage() {
    draws.drawImage++
  }
}

globalThis.document = {
  hidden: false,
  addEventListener() {},
  removeEventListener() {},
  createElement() {
    const canvas = {width: 0, height: 0, getContext: () => context}
    globalThis.__dmSprites.push(canvas)
    return canvas
  }
}

const module = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)

function runFrames() {
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback()
}

function canvasWith(width, height) {
  return {
    clientWidth: width,
    clientHeight: height,
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({width, height}),
    getContext: () => context
  }
}

function resetDraws() {
  draws.drawImage = 0
  draws.strokeText.length = 0
  draws.fillText.length = 0
  draws.clears = 0
}

test('drawing budget shrinks the canvas backing store and releases it on cleanup', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const reserved = module.reserveMemory('draw', budget - 2 * MIB)
  const canvas = canvasWith(960, 420)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  try {
    module.DanmakuCanvas({items: [], scale: 1, opacity: 1, density: 1})
    assert.equal(effects.length, 1)
    const cleanup = effects.shift()()
    const bytes = canvas.width * canvas.height * 4
    assert.ok(bytes > 0)
    assert.ok(bytes <= 2 * MIB)
    assert.ok(canvas.width < 1920)
    assert.equal(module.memorySnapshot().draw.used, before + (budget - 2 * MIB) + bytes)
    assert.ok(module.memorySnapshot().draw.peak >= module.memorySnapshot().draw.used)
    cleanup()
    assert.equal(canvas.width, 0)
    assert.equal(canvas.height, 0)
    assert.equal(module.memorySnapshot().draw.used, before + (budget - 2 * MIB))
  } finally {
    reserved.release()
  }
  assert.equal(module.memorySnapshot().draw.used, before)
})

test('danmaku sprites evict reconstructable glyph caches under pressure and release on unmount', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const canvasBytes = 100 * 300 * 4 * 4
  const spriteBytes = Math.ceil(640 * 2) * Math.ceil(56 * 1.4 * 2) * 4
  const reserved = module.reserveMemory('draw', budget - canvasBytes - spriteBytes - 100_000)
  const canvas = canvasWith(100, 300)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  const item = {mode: 1, timeSeconds: 0, fontSize: 56, color: 0xffffff, text: 'x'.repeat(120)}
  try {
    module.DanmakuCanvas({items: [item, {...item}], scale: 1, opacity: 1, density: 1})
    assert.equal(effects.length, 1)
    const cleanup = effects.shift()()
    assert.equal(canvas.width, 200)
    assert.equal(canvas.height, 600)
    runFrames()
    assert.equal(globalThis.__dmSprites.length, 2)
    assert.equal(globalThis.__dmSprites[0].width, 0)
    assert.equal(globalThis.__dmSprites[0].height, 0)
    assert.equal(globalThis.__dmSprites[1].width, 1280)
    assert.equal(globalThis.__dmSprites[1].height, 157)
    assert.equal(module.memorySnapshot().draw.entries, 3)
    assert.equal(module.memorySnapshot().draw.used, before + budget - 100_000)
    assert.ok(module.memorySnapshot().draw.used <= budget)
    cleanup()
    assert.equal(globalThis.__dmSprites[1].width, 0)
    assert.equal(globalThis.__dmSprites[1].height, 0)
    assert.equal(canvas.width, 0)
    assert.equal(module.memorySnapshot().draw.entries, 1)
    assert.equal(module.memorySnapshot().draw.used, before + (budget - canvasBytes - spriteBytes - 100_000))
  } finally {
    reserved.release()
  }
  assert.equal(module.memorySnapshot().draw.used, before)
  module.resetMemoryPeaks()
  assert.equal(module.memorySnapshot().draw.peak, module.memorySnapshot().draw.used)
})

test('large screen canvas leaves sprite headroom and draws danmaku content', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const canvas = canvasWith(2048, 1024)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  resetDraws()
  const item = {mode: 1, timeSeconds: 0, fontSize: 28, color: 0xffffff, text: 'hello'}
  module.DanmakuCanvas({items: [item, {...item}], scale: 1, opacity: 1, density: 1})
  const cleanup = effects.shift()()
  const canvasBytes = canvas.width * canvas.height * 4
  assert.ok(canvasBytes > 0)
  assert.ok(canvasBytes <= budget - 8 * MIB)
  assert.ok(module.memorySnapshot().draw.used <= budget)
  assert.ok(module.memoryAvailable('draw') >= 8 * MIB)
  runFrames()
  assert.ok(globalThis.__dmSprites.length >= 2)
  assert.equal(draws.drawImage, 2)
  assert.equal(draws.fillText.length, 2)
  assert.ok(draws.clears > 0)
  cleanup()
  assert.equal(module.memorySnapshot().draw.used, before)
})

test('draws danmaku directly on the canvas when sprite memory is insufficient', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const reserved = module.reserveMemory('draw', budget - 500_000)
  const canvas = canvasWith(100, 300)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  resetDraws()
  const item = {mode: 1, timeSeconds: 0, fontSize: 56, color: 0xffffff, text: 'x'.repeat(120)}
  try {
    module.DanmakuCanvas({items: [item], scale: 1, opacity: 1, density: 1})
    const cleanup = effects.shift()()
    assert.equal(canvas.width, 200)
    assert.equal(canvas.height, 600)
    assert.ok(module.memoryAvailable('draw') < 803_840)
    runFrames()
    assert.equal(draws.drawImage, 0)
    assert.equal(globalThis.__dmSprites.length, 0)
    assert.equal(draws.strokeText.length, 1)
    assert.equal(draws.fillText.length, 1)
    assert.deepEqual(draws.strokeText[0], {text: item.text, x: 104, y: 10})
    assert.deepEqual(draws.fillText[0], {text: item.text, x: 104, y: 10})
    assert.ok(module.memorySnapshot().draw.used <= budget)
    cleanup()
  } finally {
    reserved.release()
  }
  assert.equal(module.memorySnapshot().draw.used, before)
})

test('tiny drawing budget stays within the limit and keeps rendering without looping', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const reserved = module.reserveMemory('draw', budget - 1376)
  const canvas = canvasWith(100, 300)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  resetDraws()
  const item = {mode: 1, timeSeconds: 0, fontSize: 56, color: 0xffffff, text: 'x'.repeat(120)}
  try {
    module.DanmakuCanvas({items: [item], scale: 1, opacity: 1, density: 1})
    const cleanup = effects.shift()()
    const canvasBytes = canvas.width * canvas.height * 4
    assert.ok(canvasBytes > 0)
    assert.ok(canvasBytes <= 1376)
    assert.ok(module.memorySnapshot().draw.used <= budget)
    runFrames()
    assert.ok(draws.drawImage + draws.strokeText.length >= 1)
    cleanup()
  } finally {
    reserved.release()
  }
  assert.equal(module.memorySnapshot().draw.used, before)
})

test('zero drawing budget allocates nothing and does not exceed the limit', () => {
  const before = module.memorySnapshot().draw.used
  const budget = module.MEMORY_LIMITS.draw
  const reserved = module.reserveMemory('draw', budget)
  const canvas = canvasWith(100, 300)
  globalThis.__dmCanvas = canvas
  globalThis.__dmSprites = []
  effects.length = 0
  frames.clear()
  resetDraws()
  const item = {mode: 1, timeSeconds: 0, fontSize: 56, color: 0xffffff, text: 'blocked'}
  try {
    module.DanmakuCanvas({items: [item], scale: 1, opacity: 1, density: 1})
    const cleanup = effects.shift()()
    assert.equal(canvas.width, 0)
    assert.equal(canvas.height, 0)
    assert.equal(module.memorySnapshot().draw.used, budget)
    runFrames()
    assert.equal(draws.drawImage + draws.strokeText.length, 0)
    cleanup()
    assert.equal(canvas.width, 0)
    assert.equal(canvas.height, 0)
    assert.equal(module.memorySnapshot().draw.used, budget)
  } finally {
    reserved.release()
  }
  assert.equal(module.memorySnapshot().draw.used, before)
})

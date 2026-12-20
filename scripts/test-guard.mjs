// A timer on the test event loop cannot interrupt synchronous assertion formatting.
// Monitor the isolated test process from a separate, unreferenced worker.
import {writeSync, mkdirSync, statSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join, basename} from 'node:path'
import {isMainThread, Worker, workerData} from 'node:worker_threads'

function budget(value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

function monitor({limit, deadline, file, marker}) {
  const start = Date.now()
  setInterval(() => {
    const rss = Math.ceil(process.memoryUsage.rss() / 1048576)
    if (rss < limit && Date.now() - start < deadline) return
    const reason = rss >= limit ? 'memory' : 'timeout'
    const message = '[test-guard] ' + reason + ' ' + file + ' pid=' + process.pid + ' rssMiB=' + rss + ' elapsedMs=' + (Date.now() - start)
    try {
      if (marker) writeFileSync(marker, message)
    } finally {
      writeSync(2, message + '\n')
      process.kill(process.pid, 'SIGKILL')
    }
  }, 50)
}

function start(file) {
  const limit = budget(process.env.BM_TEST_RSS_MB, 1024)
  const deadline = budget(process.env.BM_TEST_TIMEOUT_MS, 180000)
  let marker
  if (!process.env.CI && /\.test\.[cm]?[jt]sx?$/.test(file)) {
    const dir = join(process.cwd(), 'artifacts', 'test-guard')
    mkdirSync(dir, {recursive: true})
    marker = join(dir, createHash('sha256').update(file).digest('hex') + '.log')
    const last = statSync(marker, {throwIfNoEntry: false})?.mtimeMs
    if (last && Date.now() - last < 60000 && statSync(file).mtimeMs <= last) {
      throw Error('[test-guard] cooldown for ' + file + '. Inspect ' + marker + ' before retrying.')
    }
  }
  const worker = new Worker(new URL(import.meta.url), {execArgv: [], workerData: {guard: true, limit, deadline, file: basename(file), marker}})
  worker.unref()
}

if (isMainThread) {
  const file = process.argv[1] ?? ''
  if (/\.test\.[cm]?[jt]sx?$/.test(file)) start(file)
  else if (process.env.VITEST_WORKER_ID) {
    const {expect} = await import('vitest')
    start(expect.getState().testPath || file)
  }
} else if (workerData?.guard) monitor(workerData)

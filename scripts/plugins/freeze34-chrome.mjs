#!/usr/bin/env node
// R34 Chrome verification: render the eight effects, six R33 presets and the
// three-author composition with the production visual host, lyric stage,
// navigation/shared-element runtime, task-progress wiring and DownloadsView.
// Package documents are read from the deterministic .bmplugin archives in
// --packages. The Vite harness is created under a temporary directory and
// removed afterwards; reports and screenshots go to --out-dir or a temp dir.
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {createDefaultOutputDir, parseFlags, sha256} from './freeze34-common.mjs'
import {DRAWING_BUDGET_LIMITS, createDrawingBudgetHost, verifyDrawingBudgetHostContract} from './freeze34-drawing-budget.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const parsed = parseFlags(process.argv.slice(2))
const repo = path.resolve(parsed.values['--repo'] ?? process.env.BILIMUSIC_REPO ?? path.resolve(scriptDir, '../..'))
const outDir = path.resolve(parsed.values['--out-dir'] ?? parsed.values['--out'] ?? (await createDefaultOutputDir('bilimusic-freeze34-chrome-')))
const packagesDir = path.resolve(parsed.values['--packages'] ?? path.join(repo, 'plugins/visual-r34/packages'))
const reportFile = path.join(outDir, 'freeze34-chrome.json')

async function buildFixtures() {
  const archive = await import(pathToFileURL(path.join(repo, 'packages/plugin-tools/dist/archive.js')).href)
  const extensions = []
  const documents = {}
  const packageFiles = (await fsp.readdir(packagesDir)).filter(name => name.endsWith('.bmplugin')).sort()
  for (const name of packageFiles) {
    const bytes = await fsp.readFile(path.join(packagesDir, name))
    const read = archive.readPluginArchive(bytes)
    const manifest = read.manifest
    const digest = sha256(bytes)
    const grants = (manifest.permissions ?? []).map(permission => ({name: permission.name, ...(permission.scope !== undefined ? {scope: permission.scope} : {})}))
    extensions.push({manifest, grants, digest})
    for (const category of ['effects', 'layouts', 'widgets', 'presets']) {
      for (const item of manifest.contributes?.[category] ?? []) {
        const raw = read.files.get(item.entry)
        if (!raw) continue
        documents[`${manifest.id}|${category}|${item.id}`] = {digest, document: JSON.parse(Buffer.from(raw).toString('utf8'))}
      }
    }
  }
  return {extensions, documents, packages: packageFiles}
}

const detailRecords = [
  {
    id: 'download-0001',
    trackId: 'bilibili:BVFREEZE0001:1',
    targetPath: '/music/星河流转.flac',
    status: 'downloading',
    receivedBytes: 4200000,
    totalBytes: 10000000,
    track: {
      id: 'bilibili:BVFREEZE0001:1',
      bvid: 'BVFREEZE0001',
      aid: 1,
      cid: 1,
      page: 1,
      title: '星河流转',
      sourceDisplayTitle: '星河流转',
      artist: '示例作者',
      album: '冻结演练',
      coverUrl: '',
      durationSeconds: 215,
      liked: false
    }
  },
  {
    id: 'download-0002',
    trackId: 'bilibili:BVFREEZE0002:1',
    targetPath: '/music/满船清梦.flac',
    status: 'paused',
    receivedBytes: 1200000,
    totalBytes: 8000000,
    track: {
      id: 'bilibili:BVFREEZE0002:1',
      bvid: 'BVFREEZE0002',
      aid: 2,
      cid: 1,
      page: 1,
      title: '满船清梦',
      sourceDisplayTitle: '满船清梦',
      artist: '示例作者',
      album: '冻结演练',
      coverUrl: '',
      durationSeconds: 186,
      liked: true
    }
  }
]

const harnessMain = `
import React, {useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import '@freeze-repo/src/styles/global.css'
import '@freeze-repo/src/styles/theme.css'
import '@freeze-repo/src/styles/safe-area.css'
import '@freeze-repo/src/styles/mobile.css'
import '@freeze-repo/src/styles/immersive.css'
import '@freeze-repo/src/styles/mobile-pages.css'
import '@freeze-repo/src/styles/components/layout.css'
import '@freeze-repo/src/styles/components/lyrics.css'
import '@freeze-repo/src/styles/visual-motion.css'
import '@freeze-repo/src/styles/visual-composition.css'
import '@freeze-repo/src/styles/mini-player.css'
import '@freeze-repo/src/styles/editor-polish.css'
import '@freeze-repo/src/styles/controls.css'
import '@freeze-repo/src/styles/downloads.css'
import '@freeze-repo/src/styles/extension-theme.css'
import './preview.css'
import {extensions, documents} from './fixtures'
import {
  clearVisualPreference,
  getVisualComposition,
  getVisualSelection,
  installVisualHost,
  refreshVisualExtensions,
  resolveVisualSurface,
  setVisualPreference,
  subscribeVisualSelection,
  whenVisualSelectionSettled
} from '@freeze-repo/src/features/visual/index'
import {VisualLayoutView} from '@freeze-repo/src/features/visual/VisualLayoutView'
import {createLyricStageController, resolveLyricStage} from '@freeze-repo/src/features/lyrics/lyricStageRuntime'
import {createLyricStageModel} from '@freeze-repo/src/features/lyrics/lyricStage'
import {StageLineContent} from '@freeze-repo/src/features/lyrics/lyricStageContent'
import {createNavigationVisualController} from '@freeze-repo/src/features/motion/navigationRuntime'
import {DownloadsView} from '@freeze-repo/src/features/downloads/DownloadsView'
import {usePlayerStore} from '@freeze-repo/src/features/player/playerStore'

const params = new URLSearchParams(location.search)
const scene = params.get('scene') || 'lyric'
const effectKey = params.get('effect') || 'arc-word'
const presetId = params.get('preset') || 'clear.dream'
const theme = params.get('theme') || 'dark'
const platform = params.get('platform') || 'macos'
const device = params.get('device') || 'phone'
const layoutMode = params.get('layout') || (device === 'desktop' || device === 'car' ? 'desktop' : 'mobile')
const reducedMotion = params.get('motion') === 'reduce'
const textScale = params.get('text') === 'large'
const rootElement = document.documentElement
rootElement.dataset.platform = platform === 'car' ? 'desktop' : platform
rootElement.dataset.layout = layoutMode === 'desktop' ? 'desktop' : 'mobile'
rootElement.dataset.theme = theme === 'light' ? 'light' : 'dark'
if (textScale) rootElement.style.setProperty('--text-scale', '1.28')
if (theme === 'plugin') {
  rootElement.dataset.extensionTheme = 'true'
  const vars = {
    '--base': '#0b1210', '--panel': '#121e19', '--panel-raised': '#1b2d24', '--line': '#2d4a3b', '--ink': '#eef8f0',
    '--muted': '#9db8a6', '--faint': '#7e9c88', '--cyan': '#8ef0b4', '--brand-accent': '#8ef0b4', '--coral': '#ff9877',
    '--extension-theme-accent-text': '#06130c'
  }
  for (const [key, value] of Object.entries(vars)) rootElement.style.setProperty(key, value)
}
window.__FREEZE34__ = {scene, effect: effectKey, preset: presetId, theme, platform, device, motion: reducedMotion ? 'reduce' : 'normal', ready: false, errors: [], result: {}}
function drawingBudgetSnapshot() {
  return window.__FREEZE34_MOCK__?.drawingBudgetSnapshot?.() ?? null
}
function markReady() {
  window.__FREEZE34__.result.drawingBudget = drawingBudgetSnapshot()
  window.__FREEZE34__.ready = true
}

const coverSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6fe3ef"/><stop offset=".52" stop-color="#4e6be0"/><stop offset="1" stop-color="#ff9a6a"/></linearGradient></defs><rect width="320" height="320" fill="url(#g)"/><circle cx="236" cy="74" r="48" fill="#fff" fill-opacity=".2"/><path d="M0 236C72 190 132 268 202 224s94-26 118-4v100H0Z" fill="#09141f" fill-opacity=".34"/><path d="M28 156c48-28 88-28 128 0s88 28 136 0" fill="none" stroke="#fff" stroke-opacity=".36" stroke-width="3"/></svg>'
const cover = 'data:image/svg+xml;utf8,' + encodeURIComponent(coverSvg)
const track = {
  id: 'freeze34:track:1', title: '星河入梦', artist: '冻结演练', album: 'M9 合奏', coverUrl: cover, liked: true, durationSeconds: 215,
  source: {provider: 'bilibili', bvid: 'BVFREEZE0001', cid: 1, title: '星河入梦', uploaderName: '冻结演练'}
}
const nextTrack = {...track, id: 'freeze34:track:2', title: '下一首微风', liked: false}
usePlayerStore.setState({
  current: track,
  queue: [track, nextTrack],
  occurrences: undefined,
  status: 'paused',
  progressSeconds: 47.2,
  durationSeconds: 215,
  volume: 0.62,
  muted: false,
  rate: 1,
  queueOpen: false,
  shuffled: false,
  repeatMode: 'off',
  error: null
})
usePlayerStore.setState({
  toggle: async () => { window.__FREEZE34__.result.toggle = (window.__FREEZE34__.result.toggle || 0) + 1 },
  previous: async () => { window.__FREEZE34__.result.previous = (window.__FREEZE34__.result.previous || 0) + 1 },
  next: async () => { window.__FREEZE34__.result.next = (window.__FREEZE34__.result.next || 0) + 1 },
  seek: seconds => { usePlayerStore.setState({progressSeconds: seconds}) },
  toggleQueue: () => { usePlayerStore.setState(state => ({queueOpen: !state.queueOpen})) },
  setVolume: volume => { usePlayerStore.setState({volume: Math.max(0, Math.min(1, volume)), muted: false}) },
  cyclePlaybackMode: () => {}
})

const effectInfo = {
  'arc-word': ['aurora.light', 'arc-word', 'region:lyrics.path'],
  'bilingual-stagger': ['aurora.light', 'bilingual-stagger', 'region:lyrics.bilingual'],
  'vinyl-stage': ['aurora.light', 'vinyl-stage', 'region:lyrics.vinyl'],
  'bands-backdrop': ['tide.flight', 'bands-backdrop', 'region:lyrics.background'],
  'page-depth': ['ridge.nav', 'page-depth', 'region:navigation.stack.back'],
  'back-scrub': ['ridge.nav', 'back-scrub', 'region:navigation.stack.back'],
  'cover-arc': ['tide.flight', 'cover-arc', 'region:artwork.back'],
  'download-gleam': ['tide.flight', 'download-gleam', 'region:task.download']
}
const presetByDesign = {
  'silver.classic': 'silver.classic/presets/player',
  'eclipse.glow': 'eclipse.glow/presets/player',
  'amber.glass': 'amber.glass/presets/player',
  'vinyl.retro': 'vinyl.retro/presets/player',
  'stardust.flow': 'stardust.flow/presets/player',
  'clear.dream': 'clear.dream/presets/player'
}

async function configure() {
  const found = documents
  installVisualHost({
    storage: window.localStorage,
    loadDocument: async request => {
      const entry = found[request.pluginId + '|' + request.category + '|' + request.id]
      if (!entry) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(entry.document)}
    }
  })
  await refreshVisualExtensions(extensions, {platform, device, reducedMotion})
  await whenVisualSelectionSettled()
  if (scene === 'lyric' || scene === 'nav' || scene === 'cover' || scene === 'download') {
    const info = effectInfo[effectKey]
    if (!info) throw new Error('Unknown effect ' + effectKey)
    await setVisualPreference({scope: 'region', target: info[2], choice: info[0] + '/effects/' + info[1]})
    if (effectKey === 'cover-arc') await setVisualPreference({scope: 'region', target: 'region:navigation.stack.back', choice: 'off'})
  } else if (scene === 'mix') {
    await setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
    await setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'studio.split/widgets/dial'})
    await setVisualPreference({scope: 'region', target: 'region:player.lyrics', choice: 'off'})
    await setVisualPreference({scope: 'region', target: 'region:lyrics.vertical', choice: 'luna.type/effects/vertical-columns'})
  } else if (scene === 'preset') {
    const preset = presetByDesign[presetId] || presetId
    await setVisualPreference({scope: 'global', target: 'preset', choice: preset})
  }
  await whenVisualSelectionSettled()
}

function useSelection() {
  return useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
}

function makeLines() {
  const line = (timeMs, text, translation, step = 180) => ({
    timeMs,
    text,
    translation,
    words: [...text].map((char, index) => ({text: char, startTimeMs: timeMs + index * step, endTimeMs: timeMs + (index + 1) * step}))
  })
  return [
    line(0, '春风十里不如你', 'Spring breeze cannot compare to you'),
    line(2200, '满船清梦压星河', 'A boat of clear dreams presses the star river'),
    line(4400, '星河落入梦里的船', 'The star river falls into the boat of dreams')
  ]
}

function makeTimeline(lines, timeMs) {
  const playback = {
    status: 'paused', playing: false, paused: true, buffering: false, rate: 1,
    progressSeconds: timeMs / 1000, durationSeconds: 180,
    clockSeconds: () => timeMs / 1000, trackId: 'freeze-track', playbackIdentity: 'freeze-session',
    title: '满船清梦', artist: '冻结演练'
  }
  return {
    source: 'lyrics', lines, biasMs: 0, timed: true, holdUntilNext: true, title: '满船清梦', artist: '冻结演练',
    activeChapterIndex: -1, playback,
    timeMsAt: positionSeconds => (positionSeconds === undefined ? playback.progressSeconds : positionSeconds) * 1000,
    lineIndexAt: positionSeconds => {
      const time = (positionSeconds === undefined ? playback.progressSeconds : positionSeconds) * 1000
      let index = -1
      for (let at = 0; at < lines.length; at++) {
        if (lines[at].timeMs <= time) index = at
        else break
      }
      return index
    }
  }
}

function StageView({timeMs = 720, embedded = false}) {
  const snapshot = useSelection()
  const stageSelection = useMemo(() => resolveLyricStage(snapshot), [snapshot])
  const rootRef = useRef(null)
  const decorationRef = useRef(null)
  const lines = useMemo(() => makeLines(), [])
  const model = useMemo(() => createLyricStageModel(makeTimeline(lines, timeMs), 'translation', {layout: stageSelection.layout}), [lines, stageSelection.layout, timeMs])
  const [activeIndex, setActiveIndex] = useState(0)
  useEffect(() => {
    window.__FREEZE34__.result.stage = {layout: stageSelection.layout, effects: stageSelection.effects.map(item => item.reference), reducedMotion: stageSelection.reducedMotion}
    if (!rootRef.current) return undefined
    let controller
    try {
      controller = createLyricStageController({
        root: rootRef.current,
        selection: stageSelection,
        model,
        reducedMotion: stageSelection.reducedMotion,
        decorationRoot: stageSelection.reducedMotion ? null : decorationRef.current,
        mode: 'base',
        onError: error => window.__FREEZE34__.errors.push(String(error))
      })
      window.__FREEZE34__.stageController = controller
      controller.start()
      const frame = controller.paint(timeMs)
      setActiveIndex(frame.activeIndex)
      window.__FREEZE34__.result.stage.activeIndex = frame.activeIndex
    } catch (error) {
      window.__FREEZE34__.errors.push(String(error))
    }
    const timer = setTimeout(() => {
      if (controller) {
        for (let index = 0; index < 10; index++) controller.paint(timeMs)
        const stats = controller.stats()
        window.__FREEZE34__.result.stage.available = controller.isAvailable
        window.__FREEZE34__.result.stage.frames = stats.frames
        window.__FREEZE34__.result.stage.drawing = stats.drawing
        window.__FREEZE34__.result.stage.decorationTargets = decorationRef.current ? [...decorationRef.current.querySelectorAll('[data-stage-target]')].map(item => item.getAttribute('data-stage-target')) : []
        window.__FREEZE34__.result.stage.paths = decorationRef.current ? [...decorationRef.current.querySelectorAll('[data-stage-path]')].map(item => item.getAttribute('data-stage-path')) : []
        window.__FREEZE34__.result.stage.canvas = Boolean(decorationRef.current && decorationRef.current.querySelector('canvas'))
      }
      markReady()
    }, scene === 'lyric' && (effectKey === 'vinyl-stage' || effectKey === 'bands-backdrop') ? 800 : 260)
    return () => {
      clearTimeout(timer)
      if (controller) controller.destroy()
      window.__FREEZE34__.stageController = undefined
    }
  }, [stageSelection, model, timeMs])
  const content = (
      <div className="lyrics-view freeze-lyrics-view" data-lyric-stage={stageSelection.reducedMotion ? 'reduced' : 'active'} ref={rootRef}>
        <div className="lyrics-scroll freeze-lyrics-scroll" data-lyric-stage={stageSelection.reducedMotion ? 'reduced' : 'active'}>
          <div className="lyric-scroll-content freeze-lyric-content">
            {model.lines.map((line, index) => (
              <p key={index} data-active={index === activeIndex ? '' : undefined}>
                <span className="lyric-line-body">
                  <span className="lyric-original" data-stage-line={index} data-stage-active={index === activeIndex ? '' : undefined} data-stage-typography={line.typography}>
                    <StageLineContent line={line} pathMode={stageSelection.layout === 'path'} />
                  </span>
                  {line.supplementText ? <span className="lyric-secondary" data-stage-translation={index}>{line.supplementText}</span> : null}
                </span>
              </p>
            ))}
          </div>
        </div>
        <div className="lyric-stage-decoration" ref={decorationRef} />
        <div className="freeze-caption">{theme === 'light' ? '浅色主题' : theme === 'plugin' ? '插件主题' : '深色主题'} · {stageSelection.layout} · {effectKey}</div>
      </div>
  )
  return embedded ? content : <div className="freeze-phone">{content}</div>
}

function LyricScene() {
  return <div className="freeze-stage-page"><StageView timeMs={720} /></div>
}

function NavigationScene() {
  const sourceRef = useRef(null)
  const destRef = useRef(null)
  const scrimRef = useRef(null)
  const decorationRef = useRef(null)
  useEffect(() => {
    const controller = createNavigationVisualController({document})
    const session = controller.begin({
      kind: 'route',
      intent: 'back',
      role: 'navigation.stack',
      interactive: true,
      shared: false,
      source: sourceRef.current,
      target: destRef.current,
      sourceDecoration: decorationRef.current,
      scrim: scrimRef.current,
      targets: {'destination.content': destRef.current, 'destination.scrim': scrimRef.current, 'source.decoration': decorationRef.current},
      durationMs: 300,
      reducedMotion: false,
      mode: 'base'
    })
    session.seek(0.55)
    window.__FREEZE34__.result.navigation = {
      reference: session.effectEntry && session.effectEntry.reference,
      destinationTransform: destRef.current.style.transform,
      destinationOpacity: destRef.current.style.opacity,
      scrimOpacity: scrimRef.current.style.opacity,
      sourceTransform: decorationRef.current.style.transform,
      sourceFilter: decorationRef.current.style.filter,
      sourceOpacity: decorationRef.current.style.opacity,
      progress: session.progress
    }
    window.__FREEZE34__.session = session
    window.__FREEZE34__.controller = controller
    markReady()
    return () => {
      if (!session.released) session.cancel({durationMs: 0})
      controller.dispose()
    }
  }, [])
  return (
    <div className="freeze-stage-page">
      <div className="freeze-phone freeze-nav-phone">
        <div className="freeze-nav-card freeze-nav-source" ref={sourceRef}>
          <div className="freeze-nav-decoration" ref={decorationRef}>
            <small>来源页</small>
            <strong>音乐榜</strong>
            <p>滑动返回，速度与方向决定跟手和回弹</p>
          </div>
        </div>
        <div className="freeze-nav-scrim" ref={scrimRef} />
        <div className="freeze-nav-card freeze-nav-destination" ref={destRef}>
          <small>目标页</small>
          <strong>满船清梦</strong>
          <p>甲作者歌词 · 乙作者布局 · 丙作者小组件</p>
        </div>
        <div className="freeze-caption freeze-nav-caption">{effectKey} · progress 0.55</div>
      </div>
    </div>
  )
}

function CoverScene() {
  const sourceRoot = useRef(null)
  const targetRoot = useRef(null)
  const sourceCover = useRef(null)
  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      const controller = createNavigationVisualController({document})
      const session = controller.begin({
        kind: 'route',
        intent: 'back',
        role: 'navigation.stack',
        shared: true,
        sourceRoot: sourceRoot.current,
        targetRoot: targetRoot.current,
        trigger: sourceCover.current,
        durationMs: 300,
        reducedMotion: false,
        mode: 'base'
      })
      session.seek(0.55)
      const proxy = session.flight && session.flight.layer ? session.flight.layer.children[0] : null
      const effectLayer = proxy ? proxy.querySelector('.visual-shared-effect-layer') : null
      window.__FREEZE34__.result.cover = {
        pairs: session.flight ? session.flight.pairs.length : 0,
        hasLayer: Boolean(session.flight && session.flight.layer),
        proxyTransform: proxy ? proxy.style.transform : '',
        effectTransform: effectLayer ? effectLayer.style.transform : '',
        effectOpacity: effectLayer ? effectLayer.style.opacity : '',
        progress: session.progress
      }
      window.__FREEZE34__.session = session
      window.__FREEZE34__.controller = controller
      markReady()
    }, 160)
    return () => {
      cancelled = true
      clearTimeout(timer)
      const session = window.__FREEZE34__.session
      const controller = window.__FREEZE34__.controller
      if (session && !session.released) session.cancel({durationMs: 0})
      if (controller) controller.dispose()
    }
  }, [])
  return (
    <div className="freeze-stage-page">
      <div className="freeze-phone freeze-cover-phone">
        <div className="freeze-list-page" ref={sourceRoot}>
          <small>音乐榜</small>
          <strong>从榜单点歌</strong>
          <div className="freeze-list-row">
            <span className="artwork freeze-cover-item" data-visual-role="artwork" data-visual-key="freeze34:track:1" ref={sourceCover}>
              <img className="freeze-cover-img" src={cover} alt="" />
            </span>
            <span><strong>星河入梦</strong><small>冻结演练 · 手选音源</small></span>
          </div>
        </div>
        <div className="freeze-player-page" ref={targetRoot}>
          <small>完整播放页</small>
          <span className="artwork freeze-cover-target" data-visual-role="artwork" data-visual-key="freeze34:track:1">
            <img className="freeze-cover-img" src={cover} alt="" />
          </span>
          <strong>星河入梦</strong>
          <small>封面弧线飞行 · progress 0.55</small>
        </div>
      </div>
    </div>
  )
}

function DownloadScene() {
  const client = useMemo(() => new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}}), [])
  useEffect(() => {
    const started = Date.now()
    const timer = setInterval(() => {
      const decoration = document.querySelector('.visual-task-decoration')
      const row = document.querySelector('.download-row')
      if ((decoration && row) || Date.now() - started > 5000) {
        clearInterval(timer)
        const progress = document.querySelector('.visual-task-deco[data-task-target="progress"]')
        const marker = document.querySelector('.visual-task-path-marker')
        const progressStyle = progress ? getComputedStyle(progress) : undefined
        const markerStyle = marker ? getComputedStyle(marker) : undefined
        const progressRect = progress ? progress.getBoundingClientRect() : undefined
        const markerRect = marker ? marker.getBoundingClientRect() : undefined
        window.__FREEZE34__.result.download = {
          rows: document.querySelectorAll('.download-row').length,
          decoration: document.querySelectorAll('.visual-task-decoration').length,
          targets: [...document.querySelectorAll('[data-task-target]')].map(item => item.getAttribute('data-task-target')),
          progressClip: progress ? progress.style.getPropertyValue('clip-path') : '',
          progressBackground: progress ? progress.style.getPropertyValue('background-color') : '',
          computedProgress: progressStyle ? {clipPath: progressStyle.clipPath, backgroundColor: progressStyle.backgroundColor, opacity: progressStyle.opacity} : null,
          markerLeft: marker ? marker.style.getPropertyValue('left') : '',
          computedMarker: markerStyle ? {left: markerStyle.left, top: markerStyle.top, opacity: markerStyle.opacity, transform: markerStyle.transform} : null,
          progressRect: progressRect ? {x: progressRect.x, y: progressRect.y, width: progressRect.width, height: progressRect.height} : null,
          markerRect: markerRect ? {x: markerRect.x, y: markerRect.y, width: markerRect.width, height: markerRect.height} : null,
          animations: progress && typeof progress.getAnimations === 'function' ? progress.getAnimations().length : 0
        }
        markReady()
      }
    }, 80)
    return () => clearInterval(timer)
  }, [])
  return (
    <div className="freeze-download-page">
      <QueryClientProvider client={client}>
        <DownloadsView active />
      </QueryClientProvider>
    </div>
  )
}

function LayoutScene() {
  const snapshot = useSelection()
  const resolution = useMemo(() => resolveVisualSurface(snapshot, getVisualComposition(), ['layout:player', 'layout:compact-player'], 'compact-player'), [snapshot])
  useEffect(() => {
    window.__FREEZE34__.result.layout = {
      preset: snapshot.preset ? snapshot.preset.reference : null,
      layout: resolution ? resolution.layoutRef : null,
      surface: resolution ? resolution.surface : null,
      lyrics: snapshot.byTarget['region:player.lyrics'] ? snapshot.byTarget['region:player.lyrics'].reference : null,
      vertical: snapshot.byTarget['region:lyrics.vertical'] ? snapshot.byTarget['region:lyrics.vertical'].reference : null,
      accessory: snapshot.byTarget['region:player.accessory'] ? snapshot.byTarget['region:player.accessory'].reference : null,
      background: snapshot.byTarget['region:lyrics.background'] ? snapshot.byTarget['region:lyrics.background'].reference : null,
      theme: document.documentElement.dataset.theme,
      reducedMotion: snapshot.reducedMotion
    }
  }, [snapshot, resolution])
  if (!resolution) return <div className="freeze-empty">内置播放页</div>
  return (
    <div className="freeze-stage-page">
      <div className="freeze-phone freeze-layout-phone">
        <VisualLayoutView
          snapshot={snapshot}
          layout={resolution.resolved.layout}
          layoutRef={resolution.layoutRef}
          surface={resolution.surface}
          params={resolution.params}
          override={resolution.override}
          lyrics={<StageView timeMs={720} embedded />}
          callbacks={{onBack: () => {}, onExpand: () => {}, onQueue: () => {}, onFavorite: () => {}, favoritePending: false}}
        />
      </div>
    </div>
  )
}

function App() {
  if (scene === 'lyric') return <LyricScene />
  if (scene === 'nav') return <NavigationScene />
  if (scene === 'cover') return <CoverScene />
  if (scene === 'download') return <DownloadScene />
  return <LayoutScene />
}

async function bootstrap() {
  try {
    await configure()
    createRoot(document.getElementById('root')).render(<App />)
  } catch (error) {
    window.__FREEZE34__.errors.push(error && error.stack ? error.stack : String(error))
    markReady()
    console.error(error)
  }
}
void bootstrap()
`

const harnessCss = `
.freeze-stage-page { min-height: 100vh; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--base); color: var(--ink); }
.freeze-phone { position: relative; width: 390px; max-width: 100%; height: min(700px, calc(100vh - 32px)); min-height: 520px; overflow: hidden; border: 1px solid var(--line); border-radius: 28px; background: var(--base); color: var(--ink); box-shadow: 0 20px 60px rgba(0,0,0,.25); }
.freeze-phone .lyrics-view.freeze-lyrics-view { position: relative; display: flex; flex-direction: column; width: 100%; height: 100%; box-sizing: border-box; padding: 34px 20px 18px; background: radial-gradient(circle at 76% 18%, color-mix(in srgb, var(--cyan) 18%, transparent), transparent 42%), linear-gradient(180deg, var(--base), var(--panel)); }
.freeze-phone .lyrics-scroll.freeze-lyrics-scroll { position: relative; z-index: 1; flex: 1 1 0; min-height: 0; overflow: hidden; display: flex; align-items: center; padding: 8px 4px; }
.freeze-phone .lyric-scroll-content.freeze-lyric-content { width: 100%; display: grid; gap: 16px; }
.freeze-phone .freeze-lyric-content p { margin: 0; opacity: .45; }
.freeze-phone .freeze-lyric-content p[data-active] { opacity: 1; }
.freeze-phone .freeze-lyric-content .lyric-line-body { display: block; }
.freeze-phone .freeze-lyric-content .lyric-original { display: block; font-size: 25px; line-height: 1.4; color: var(--muted); }
.freeze-phone .freeze-lyric-content .lyric-secondary { display: block; margin-top: 6px; font-size: 13px; line-height: 1.45; color: var(--muted); }
.freeze-caption { position: relative; z-index: 3; margin-top: 8px; font-size: 11px; color: var(--muted); letter-spacing: .03em; }
.freeze-nav-phone { background: linear-gradient(180deg, var(--panel), var(--base)); }
.freeze-nav-card { position: absolute; inset: 24px 18px; box-sizing: border-box; padding: 28px 22px; border: 1px solid var(--line); border-radius: 22px; background: var(--panel-raised); color: var(--ink); box-shadow: 0 18px 44px rgba(0,0,0,.2); }
.freeze-nav-card small { display: block; margin-bottom: 8px; color: var(--cyan); font-size: 12px; }
.freeze-nav-card strong { display: block; margin-bottom: 10px; font-size: 26px; }
.freeze-nav-card p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.6; }
.freeze-nav-source { transform-origin: center; }
.freeze-nav-decoration { position: absolute; inset: 0; padding: 28px 22px; box-sizing: border-box; border-radius: 22px; }
.freeze-nav-scrim { position: absolute; inset: 0; background: var(--base); opacity: 0; pointer-events: none; }
.freeze-nav-destination { z-index: 2; background: linear-gradient(160deg, var(--panel-raised), var(--panel)); }
.freeze-nav-caption { position: absolute; left: 20px; bottom: 10px; z-index: 4; }
.freeze-cover-phone { background: linear-gradient(180deg, var(--panel), var(--base)); }
.freeze-list-page, .freeze-player-page { position: absolute; inset: 0; box-sizing: border-box; padding: 28px 22px; display: flex; flex-direction: column; gap: 12px; }
.freeze-list-page small, .freeze-player-page small { color: var(--muted); font-size: 12px; }
.freeze-list-page > strong { font-size: 24px; }
.freeze-list-row { display: flex; align-items: center; gap: 12px; margin-top: 12px; padding: 10px; border: 1px solid var(--line); border-radius: 16px; background: var(--panel); }
.freeze-list-row > span:last-child { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.freeze-cover-item { width: 64px; height: 64px; border-radius: 12px; flex: none; overflow: hidden; background: var(--panel-raised); }
.freeze-cover-target { width: 230px; height: 230px; align-self: center; margin-top: 44px; border-radius: 14px; overflow: hidden; background: var(--panel-raised); }
.freeze-cover-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.freeze-player-page { align-items: center; text-align: center; }
.freeze-player-page > strong { font-size: 22px; }
.freeze-download-page { min-height: 100vh; box-sizing: border-box; padding: 26px 16px; background: var(--base); color: var(--ink); }
.freeze-download-page .downloads-view { max-width: 720px; margin: 0 auto; }
.freeze-layout-phone .visual-layout-surface { width: 100%; height: 100%; box-sizing: border-box; }
.freeze-layout-phone .lyrics-view.freeze-lyrics-view { padding: 0; background: transparent; }
.freeze-layout-phone .lyrics-view.freeze-lyrics-view .freeze-lyrics-scroll { padding: 0; }
.freeze-layout-phone .freeze-caption { display: none; }
.freeze-empty { min-height: 100vh; display: grid; place-items: center; background: var(--base); color: var(--ink); }
`

function tauriInitScript(records) {
  return `
    (() => {
      const records = ${JSON.stringify(records)};
      const createDrawingBudgetHost = ${createDrawingBudgetHost.toString()};
      const verifyDrawingBudgetHostContract = ${verifyDrawingBudgetHostContract.toString()};
      const drawingBudgetLimitBytes = ${DRAWING_BUDGET_LIMITS.desktop};
      const drawingBudgetHost = createDrawingBudgetHost({limitBytes: drawingBudgetLimitBytes});
      const invokeCounts = {};
      const metadata = {currentWindow: {label: 'main'}, currentWebview: {label: 'main', windowLabel: 'main'}};
      window.isTauri = true;
      window.__BM_DOCUMENT__ = 'freeze34-document';
      window.__TAURI_INTERNALS__ = {
        metadata,
        transformCallback: callback => { const id = Math.floor(Math.random() * 1e9); window['_' + id] = callback; return id; },
        invoke: async (command, args) => {
          invokeCounts[command] = (invokeCounts[command] || 0) + 1;
          if (command === 'drawing_budget_lease') return drawingBudgetHost.lease(metadata.currentWindow.label, args || {});
          if (command === 'account_session') return 'freeze34-session';
          if (command === 'downloads_list') return structuredClone(records);
          if (command === 'offline_playable_tracks' || command === 'library_tracks' || command === 'playlists_list' || command === 'collections_list' || command === 'collection_snapshots') return [];
          if (command === 'plugin:event|listen') return 1;
          if (command === 'plugin:event|unlisten' || command === 'plugin:event|emit') return null;
          if (command === 'plugin:event|emit_to') return null;
          return null;
        }
      };
      window.__FREEZE34_MOCK__ = {
        drawingBudgetLimitBytes,
        drawingBudgetSnapshot: () => ({...drawingBudgetHost.inspect(), invokeCounts: {...invokeCounts}}),
        verifyDrawingBudgetHost: () => verifyDrawingBudgetHostContract(createDrawingBudgetHost, drawingBudgetLimitBytes)
      };
    })();
  `
}

function freezeRepoAlias(repoRoot) {
  const prefix = '@freeze-repo/'
  return {
    name: 'freeze34-repo-alias',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (source.startsWith(prefix)) return this.resolve(path.join(repoRoot, source.slice(prefix.length)), importer, {skipSelf: true})
      return undefined
    }
  }
}

async function launchBrowser(chromium) {
  const executablePath = process.env.CHROME_PATH || process.env.CHROMIUM_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (executablePath) return chromium.launch({executablePath, headless: true})
  try {
    return await chromium.launch({channel: 'chrome', headless: true})
  } catch {
    // Fall back to Playwright's managed Chromium when system Chrome is absent.
  }
  try {
    return await chromium.launch({headless: true})
  } catch (error) {
    throw new Error(`No Chrome or Chromium found for the freeze drill: ${error && error.message ? error.message : String(error)}. Set CHROME_PATH to a browser executable.`)
  }
}

function toFsUrlPath(target) {
  return target.replaceAll('\\', '/').replace(/^\//u, '')
}

const EFFECT_BY_KEY = {
  'arc-word': ['aurora.light/effects/arc-word', 'path'],
  'bilingual-stagger': ['aurora.light/effects/bilingual-stagger', 'horizontal'],
  'vinyl-stage': ['aurora.light/effects/vinyl-stage', 'drawing'],
  'bands-backdrop': ['tide.flight/effects/bands-backdrop', 'drawing'],
  'page-depth': ['ridge.nav/effects/page-depth', 'navigation'],
  'back-scrub': ['ridge.nav/effects/back-scrub', 'navigation'],
  'cover-arc': ['tide.flight/effects/cover-arc', 'cover'],
  'download-gleam': ['tide.flight/effects/download-gleam', 'download']
}
const PRESET_BY_DESIGN = {
  'silver.classic': 'silver.classic/layouts/player',
  'eclipse.glow': 'eclipse.glow/layouts/player',
  'amber.glass': 'amber.glass/layouts/player',
  'vinyl.retro': 'vinyl.retro/layouts/player',
  'stardust.flow': 'stardust.flow/layouts/player',
  'clear.dream': 'clear.dream/layouts/player'
}
const EFFECT_SCREENS = [
  ['effect-arc-word', {scene: 'lyric', effect: 'arc-word'}],
  ['effect-bilingual-stagger', {scene: 'lyric', effect: 'bilingual-stagger'}],
  ['effect-vinyl-stage', {scene: 'lyric', effect: 'vinyl-stage'}],
  ['effect-bands-backdrop', {scene: 'lyric', effect: 'bands-backdrop'}],
  ['effect-page-depth', {scene: 'nav', effect: 'page-depth'}],
  ['effect-back-scrub', {scene: 'nav', effect: 'back-scrub'}],
  ['effect-cover-arc', {scene: 'cover', effect: 'cover-arc'}],
  ['effect-download-gleam', {scene: 'download', effect: 'download-gleam'}]
]
const PRESETS = ['silver.classic', 'eclipse.glow', 'amber.glass', 'vinyl.retro', 'stardust.flow', 'clear.dream']

function validateNavigationCapture(result, reference, effect) {
  if (result.navigation?.reference !== reference) return `navigation effect mismatch: ${result.navigation?.reference}`
  if (!result.navigation.destinationTransform) return 'navigation target has no transform'
  if (effect === 'page-depth' && !result.navigation.sourceFilter) return 'page-depth has no blur'
  if (effect === 'back-scrub' && !result.navigation.sourceTransform) return 'back-scrub has no source parallax'
  return undefined
}

function validateCoverCapture(result) {
  if (!result.cover?.pairs || !result.cover.hasLayer) return 'cover flight missing proxy layer'
  if (!/translate3d\([^)]*,\s*-\d/.test(result.cover.effectTransform)) return `cover arc has no upward path offset: ${result.cover.effectTransform}`
  if (!result.cover.effectTransform.includes('rotate(')) return 'cover arc has no composed artwork transform'
  return undefined
}

function validateDownloadCapture(result) {
  if (!result.download?.decoration || !result.download.targets?.includes('progress') || !result.download.targets?.includes('self.gleam')) return 'download effect targets missing'
  if (!result.download.progressRect?.width || !result.download.markerRect?.width) return 'download effect has no visible geometry'
  if (!result.download.computedProgress?.clipPath || result.download.computedProgress.clipPath === 'none') return 'download progress clip not applied'
  if (!result.download.animations) return 'download effect did not bind animations'
  return undefined
}

function validateDrawingLease(snapshot, limit) {
  const calls = snapshot?.calls ?? []
  if (!calls.length) return 'drawing budget lease was never requested'
  if (calls.some(call => call.error != null || !call.reply)) return 'drawing budget lease had a failed request'
  if (calls.some(call => call.reply.stale || call.reply.revoked)) return 'drawing budget lease had stale or revoked reply'
  if (calls.length !== 1) return `drawing budget lease expected one request for a static stage, got ${calls.length}`
  const call = calls[0]
  if (call.bytes <= 0 || !call.reply.applied || call.reply.sequence !== call.sequence || call.reply.grantedBytes !== call.bytes || call.reply.limitBytes !== limit) return `drawing budget lease reply mismatch: ${JSON.stringify(call.reply)}`
  if (call.reply.totalBytes > limit || call.reply.peakBytes > limit) return 'drawing budget lease exceeded host quota'
  if (snapshot.invokeCounts?.drawing_budget_lease !== calls.length) return 'drawing budget invoke count mismatch'
  return undefined
}

function validateDrawingHost(result, active, limit) {
  const hostStats = active.ledger?.host
  if (!hostStats) return 'drawing ledger did not use browser host lease'
  if (hostStats.limit !== limit) return `drawing host limit mismatch: ${hostStats.limit}`
  if (hostStats.granted <= 0 || hostStats.granted !== active.ledger.total) return `drawing host grant mismatch: ${hostStats.granted}/${active.ledger.total}`
  if (hostStats.total !== active.ledger.total) return `drawing host total mismatch: ${hostStats.total}/${active.ledger.total}`
  if (hostStats.total < hostStats.granted || hostStats.total > limit) return `drawing host total out of budget: ${hostStats.total}`
  const snapshot = result.drawingBudget
  if (!snapshot || snapshot.limitBytes !== limit) return 'drawing budget host snapshot missing'
  if (snapshot.totalBytes !== hostStats.total || snapshot.peakBytes < snapshot.totalBytes || snapshot.peakBytes > limit) return `drawing budget host totals invalid: ${snapshot.totalBytes}/${snapshot.peakBytes}`
  return validateDrawingLease(snapshot, limit)
}

function validateDrawingCapture(result) {
  const active = result.stage.drawing?.find(item => item.activeBackend === 'canvas2d')
  if (!result.stage.canvas || !active) return 'drawing effect did not render canvas2d'
  const frames = result.stage.frames ?? 0
  if (frames < 10) return `drawing stage rendered too few frames: ${frames}`
  return validateDrawingHost(result, active, DRAWING_BUDGET_LIMITS.desktop)
}

function validateStageCapture(result, reference, kind) {
  if (!result.stage?.effects?.includes(reference)) return `stage effect missing: ${result.stage?.effects}`
  if (!result.stage.available) return 'stage effect unavailable'
  if (kind === 'path' && (result.stage.layout !== 'path' || !result.stage.paths?.includes('arc'))) return 'arc-word did not use path layout'
  if (kind === 'drawing') return validateDrawingCapture(result)
  return undefined
}

function validateEffectCapture(result, query) {
  const [reference, kind] = EFFECT_BY_KEY[query.effect]
  if (kind === 'navigation') return validateNavigationCapture(result, reference, query.effect)
  if (kind === 'cover') return validateCoverCapture(result)
  if (kind === 'download') return validateDownloadCapture(result)
  return validateStageCapture(result, reference, kind)
}

function validateMixCapture(result, query) {
  if (result.layout?.layout !== 'clear.dream/layouts/player') return 'mix layout mismatch'
  if (result.layout?.accessory !== 'studio.split/widgets/dial') return 'mix widget mismatch'
  if (query.motion === 'reduce') {
    if (!result.layout?.reducedMotion || (result.stage?.effects?.length ?? 0) !== 0) return 'reduced motion fallback missing'
    return undefined
  }
  if (result.layout?.vertical !== 'luna.type/effects/vertical-columns') return 'mix lyric effect missing'
  if (result.stage?.layout !== 'vertical') return 'mix vertical stage layout missing'
  return undefined
}

function validateCapture(query, result, drawingBudgetProbe) {
  if (!drawingBudgetProbe?.ok) {
    const failed = drawingBudgetProbe?.checks?.filter(item => !item.passed).map(item => item.name) ?? ['missing-probe']
    return `drawing budget mock probe failed: ${failed.join(', ')}`
  }
  if (query.scene === 'lyric' || query.scene === 'nav' || query.scene === 'cover' || query.scene === 'download') return validateEffectCapture(result, query)
  if (query.scene === 'preset') {
    const expected = PRESET_BY_DESIGN[query.preset]
    if (!expected || result.layout?.layout !== expected) return `preset layout mismatch: ${result.layout?.layout}`
    if (query.preset === 'silver.classic' && result.layout.theme !== 'light') return 'light preset theme missing'
    return undefined
  }
  if (query.scene === 'mix') return validateMixCapture(result, query)
  return undefined
}

async function capture(context) {
  const {browser, outDirPath, report, pageUrl, name, query, viewport, options = {}} = context
  const browserContext = await browser.newContext({viewport, deviceScaleFactor: 1, reducedMotion: options.reducedMotion ? 'reduce' : 'no-preference'})
  const page = await browserContext.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('requestfailed', request => errors.push(`request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`))
  page.on('response', response => {
    if (response.status() >= 400 && !/favicon/.test(response.url())) errors.push(`response ${response.status()}: ${response.url()}`)
  })
  page.on('console', message => {
    if (message.type() === 'error' && !/favicon|Failed to load resource/.test(message.text())) errors.push(message.text())
  })
  await page.addInitScript({content: tauriInitScript(detailRecords)})
  page.setDefaultTimeout(20000)
  const file = path.join(outDirPath, `freeze34-${name}.png`)
  try {
    await page.goto(pageUrl(query))
    await page.waitForFunction(() => Boolean(window.__FREEZE34__ && window.__FREEZE34__.ready), undefined, {timeout: 20000})
    await page.evaluate(() => document.fonts?.ready?.then(() => true))
    await page.evaluate(
      wait =>
        new Promise(resolve => {
          setTimeout(resolve, wait)
        }),
      options.wait ?? 280
    )
    const state = await page.evaluate(() => ({
      result: window.__FREEZE34__.result,
      errors: window.__FREEZE34__.errors,
      viewport: {width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight},
      drawingBudget: window.__FREEZE34_MOCK__?.drawingBudgetSnapshot?.() ?? null,
      drawingBudgetProbe: window.__FREEZE34_MOCK__?.verifyDrawingBudgetHost?.() ?? null
    }))
    const invalid = validateCapture(query, state.result, state.drawingBudgetProbe)
    if (invalid) throw new Error(`${name}: ${invalid}`)
    await page.screenshot({path: file, fullPage: false, animations: 'disabled'})
    const info = await fsp.stat(file)
    report.screenshots.push({name, file: path.basename(file), bytes: info.size, query, viewport, ...state, errors})
    if (state.errors.length || errors.length) report.errors.push({name, errors: [...errors, ...state.errors]})
    return state.result
  } catch (error) {
    if (errors.length) error.message = `${error.message} | page errors: ${errors.join('; ')}`
    throw error
  } finally {
    await browserContext.close()
  }
}

function createCapturePlan() {
  const plan = []
  for (const [name, query] of EFFECT_SCREENS) plan.push({name, query, viewport: {width: 390, height: 720}, options: name === 'effect-download-gleam' ? {wait: 500} : {}})
  for (const preset of PRESETS) {
    plan.push({name: `preset-${preset}`, query: {scene: 'preset', preset, theme: preset === 'silver.classic' || preset === 'amber.glass' ? 'light' : 'dark'}, viewport: {width: 390, height: 720}, options: {}})
  }
  plan.push({name: 'preset-clear-dream-plugin', query: {scene: 'preset', preset: 'clear.dream', theme: 'plugin'}, viewport: {width: 390, height: 720}, options: {}})
  plan.push({name: 'three-author', query: {scene: 'mix', theme: 'dark'}, viewport: {width: 390, height: 720}, options: {}})
  plan.push({name: 'mix-light-large', query: {scene: 'mix', theme: 'light', text: 'large'}, viewport: {width: 320, height: 640}, options: {}})
  plan.push({name: 'mix-reduced', query: {scene: 'mix', theme: 'light', motion: 'reduce'}, viewport: {width: 390, height: 720}, options: {reducedMotion: true}})
  plan.push({name: 'mix-tablet', query: {scene: 'mix', device: 'tablet', layout: 'mobile'}, viewport: {width: 768, height: 1024}, options: {}})
  plan.push({name: 'mix-car', query: {scene: 'mix', device: 'car', platform: 'car', layout: 'desktop'}, viewport: {width: 1280, height: 720}, options: {}})
  return plan
}

async function writeHarness(harnessRoot, fixtures) {
  await fsp.mkdir(harnessRoot, {recursive: true})
  await fsp.symlink(path.join(repo, 'node_modules'), path.join(harnessRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  await fsp.writeFile(path.join(harnessRoot, 'fixtures.ts'), `export const extensions = ${JSON.stringify(fixtures.extensions)}\nexport const documents = ${JSON.stringify(fixtures.documents)}\n`)
  const preamble = '<script type="module">import {injectIntoGlobalHook} from "/@react-refresh"; injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => (type) => type;</script>'
  await fsp.writeFile(
    path.join(harnessRoot, 'index.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BiliMusic R34 Freeze Drill</title></head><body><div id="root"></div>${preamble}<script type="module" src="./main.tsx"></script></body></html>\n`
  )
  await fsp.writeFile(path.join(harnessRoot, 'main.tsx'), harnessMain)
  await fsp.writeFile(path.join(harnessRoot, 'preview.css'), harnessCss)
}

function createReport(fixtures, browser) {
  return {engine: browser.version(), generatedAt: new Date().toISOString(), packages: fixtures.packages, screenshots: [], errors: [], summary: null}
}

async function main() {
  await fsp.mkdir(outDir, {recursive: true})
  const fixtures = await buildFixtures()
  const harnessRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'bilimusic-freeze34-chrome-harness-'))
  const workspaceRequire = createRequire(path.join(repo, 'package.json'))
  const {createServer} = await import(pathToFileURL(workspaceRequire.resolve('vite')).href)
  const playwright = workspaceRequire('playwright')
  const chromium = playwright.chromium || playwright.default?.chromium
  let server
  let browser
  try {
    await writeHarness(harnessRoot, fixtures)
    server = await createServer({
      root: repo,
      configFile: path.join(repo, 'vite.config.ts'),
      cacheDir: path.join(harnessRoot, '.vite-cache'),
      plugins: [freezeRepoAlias(repo)],
      server: {host: '127.0.0.1', port: 0, strictPort: false, fs: {allow: [repo, harnessRoot]}},
      optimizeDeps: {entries: [path.join(harnessRoot, 'index.html')]},
      logLevel: 'error'
    })
    await server.listen()
    const baseUrl = server.resolvedUrls?.local?.[0] || `http://127.0.0.1:${server.httpServer.address().port}/`
    const pageUrl = query => `${baseUrl}@fs/${toFsUrlPath(harnessRoot)}/index.html?${new URLSearchParams(query)}`
    browser = await launchBrowser(chromium)
    const report = createReport(fixtures, browser)
    for (const item of createCapturePlan()) {
      await capture({browser, outDirPath: outDir, report, pageUrl, name: item.name, query: item.query, viewport: item.viewport, options: item.options})
    }
    report.summary = {
      screenshots: report.screenshots.length,
      errors: report.errors.length,
      effects: EFFECT_SCREENS.map(([name]) => name),
      presets: PRESETS,
      threeAuthor: report.screenshots.find(item => item.name === 'three-author')?.result?.layout ?? null
    }
    await fsp.writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify({...report.summary, out: reportFile}, null, 2))
    if (report.errors.length) process.exitCode = 1
  } finally {
    if (browser) await browser.close()
    if (server) await server.close()
    await fsp.rm(harnessRoot, {recursive: true, force: true})
  }
}

try {
  await main()
} catch (error) {
  console.error(error && error.stack ? error.stack : String(error))
  process.exitCode = 1
}

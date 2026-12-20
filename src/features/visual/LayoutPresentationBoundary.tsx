import {useId, useMemo, type ReactNode} from 'react'
import {parseLayoutPresentation, type LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'

// Only these host-authored parts are addressable. The plugin has no DOM access.
const parts = {
  'heading': '.visual-host-title',
  'heading.primary': '.visual-host-title strong',
  'heading.secondary': '.visual-host-title small',
  'control': '.visual-host-control.ui-btn',
  'control.pressed': 'button:active',
  'track': '.presentation-track',
  'track.art': '.presentation-track .presentation-cover',
  'track.meta': '.presentation-track > div:last-child',
  'track.field': '.presentation-track > div > *',
  'track.title': '.presentation-track strong',
  'queue': '.presentation-list',
  'queue.row': '.presentation-list .ui-btn',
  'queue.selected': '.presentation-list .ui-btn[aria-pressed=true]',
  'lyrics': '.lyrics-scroll',
  'lyrics.line': '.lyrics-scroll p',
  'lyrics.current': '.lyrics-scroll p.active',
  'lyrics.currentText': '.lyrics-scroll p.active .lyric-original',
  'lyrics.inactive': '.lyrics-scroll p:not(.active)',
  'lyrics.text': '.lyric-original',
  'lyrics.translation': '.lyric-secondary',
  'lyrics.body': '.lyric-line-body',
  'lyrics.following': '.lyrics-scroll[data-following] p',
  'lyrics.context': '.lyrics-scroll[data-following] p:not(.active):not(:focus-visible)',
  'decoration': '.lyric-stage-decoration',
  'paths': '.lyric-stage-paths',
  'shape': '.lyric-stage-path-line',
  'dial': '.visual-volume-control.visual-turntable',
  'dial.body': '.visual-volume-body',
  'dial.input': '.visual-volume-body .visual-volume-dial',
  'dial.heading': '.visual-volume-heading',
  'dial.center': '.visual-volume-dial-center',
  'dial.ring': '.visual-volume-dial-ring',
  'dial.rim': '.visual-turntable-rim',
  'transport': '.visual-host-transport',
  'playPause': '.visual-host-control[data-visual-control="playPause"]',
  'queue.icon': '[data-region="player.queue"] svg',
  'queue.label': '[data-region="player.queue"] button::after',
  'select': '.ui-btn.presentation-select',
  'status': '.presentation-title',
  'progress': '.visual-host-progress',
  'progress.track': '.visual-host-progress .chapter-seek',
  'progress.time': '.visual-host-progress small',
  'progress.duration': '.visual-host-progress small:last-child',
  'progress.input': ".visual-host-progress input[type='range']",
  'control.region': '[data-accept="control"]',
  'previous': '[data-visual-control="previous"]',
  'next': '[data-visual-control="next"]',
  'favorite': '[data-visual-control="favorite"]',
  'art': '.visual-cover-display-art',
  'node': '',
  'surface': '',
  'background': '::before'
}
export function presentationBackdrop(presentation?: LayoutPresentation) {
  if (!presentation) return undefined
  return parseLayoutPresentation(presentation).rules.find(rule => rule.part === 'surface' && !rule.node && !rule.minWidth && !rule.maxHeight)?.set.background
}

export function compilePartRules(presentation: LayoutPresentation, scope: string) {
  const {rules, navigation} = parseLayoutPresentation(presentation)
  const root = '[data-presentation="' + scope + '"]'
  return rules
    .map(({node, part, shape, set, minWidth, maxHeight}) => {
      if (part === 'surface' && !minWidth && !maxHeight) return set.color ? root + '{color:' + set.color + '}' : ''
      const base = root + (node ? ' [data-layout-id="' + node + '"]' : '')
      const target = base + (parts[part] && part !== 'background' ? ' ' : '') + parts[part] + (shape ? '[data-stage-path="' + shape + '"]' : '')
      const content = part === 'background' ? 'content:"";pointer-events:none;' : part === 'queue.label' && navigation?.label ? 'content:"' + navigation.label + '";' : ''
      const media = [minWidth && '(min-width:' + minWidth + 'px)', maxHeight && '(max-height:' + maxHeight + 'px)'].filter(Boolean).join(' and ')
      const body =
        target +
        '{' +
        content +
        Object.entries(set)
          .map(([k, v]) => k + ':' + v)
          .join(';') +
        '}'
      return media ? '@media ' + media + '{' + body + '}' : body
    })
    .join('\n')
}

export function LayoutPresentationBoundary({presentation, children}: {presentation?: LayoutPresentation; children: ReactNode}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const sheet = useMemo(() => presentation && compilePartRules(presentation, id), [presentation, id])
  if (!presentation) return children
  return (
    <div className="presentation-boundary" data-presentation={id}>
      {children}
      <style>{sheet}</style>
    </div>
  )
}

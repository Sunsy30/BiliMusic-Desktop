import {defineEffect} from '@bilimusic/plugin-sdk/visual'
import {convertCurve} from '@bilimusic/plugin-sdk/authoring'

const rise = convertCurve({type: 'cubic-bezier', x1: 0.22, y1: 1, x2: 0.36, y2: 1}, {property: 'translateY', from: 18, to: 0})
const fade = convertCurve('ease-out', {property: 'opacity', from: 0.35, to: 1})

export default defineEffect({
  schema: 1,
  match: {role: 'text.line', intent: 'progress'},
  driver: 'lyrics.line',
  capabilities: ['visual.keyframes', 'text.measure'],
  params: [{id: 'focus', type: 'number', default: 1.08, min: 0.8, max: 1.4, step: 0.01, unit: 'ratio', label: '聚焦缩放'}],
  tracks: [
    {target: 'text.line', property: 'opacity', keys: fade.track.keys, easing: fade.track.easing, mode: 'continuous'},
    {target: 'text.line', property: 'translateY', keys: rise.track.keys, easing: rise.track.easing, mode: 'continuous'},
    {target: 'text.word', property: 'scale', keys: [[0, 1], [0.6, 1.08], [1, 1.02]], easing: 'cubic-out'}
  ],
  fallback: 'host'
})

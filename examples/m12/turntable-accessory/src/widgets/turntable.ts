import {defineWidget} from '@bilimusic/plugin-sdk/visual'

export default defineWidget({
  schema: 1,
  surfaces: ['player', 'lyrics', 'compact-player'],
  regions: ['player.accessory', 'player.volume', 'compact.controls'],
  minSize: {width: 72, height: 72},
  idealSize: {width: 96, height: 96},
  focusable: true,
  accessibleName: '样例转盘',
  capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'],
  params: [
    {id: 'accent', type: 'color', default: '#4fa3a5', label: '主强调色'},
    {id: 'accent_alt', type: 'color', default: '#9ed8c9', label: '辅助强调色'},
    {id: 'face', type: 'color', default: '#123133', label: '盘面色'},
    {id: 'face_alt', type: 'color', default: '#1e4a4c', label: '盘面渐变色'},
    {id: 'rim', type: 'color', default: '#65b7b3', label: '外圈颜色'},
    {id: 'ink', type: 'color', default: '#eefaf6', label: '文字与刻度颜色'},
    {id: 'glow', type: 'number', min: 0, max: 1, step: 0.05, unit: 'ratio', default: 0.35, label: '光晕强度'},
    {id: 'face_alpha', type: 'number', min: 0, max: 1, step: 0.05, unit: 'ratio', default: 0.92, label: '盘面透明度'},
    {id: 'rim_width', type: 'number', min: 1, max: 16, step: 0.5, unit: 'px', default: 3, label: '外圈宽度'},
    {id: 'ticks', type: 'number', min: 0, max: 48, step: 1, unit: 'none', default: 32, label: '刻度数量'},
    {id: 'grooves', type: 'number', min: 0, max: 1, step: 0.05, unit: 'ratio', default: 0.25, label: '纹路密度'},
    {id: 'sparkle', type: 'number', min: 0, max: 48, step: 1, unit: 'none', default: 12, label: '星点数量'},
    {id: 'show_cover', type: 'boolean', default: true, label: '中心显示封面'},
    {id: 'caption', type: 'string', maxLength: 24, default: 'SAMPLE', label: '中心短句'},
    {id: 'blur', type: 'number', min: 0, max: 24, step: 1, unit: 'px', default: 6, label: '背景模糊'}
  ],
  root: {
    type: 'stack',
    align: 'center',
    justify: 'center',
    children: [{type: 'component', ref: 'host/controls/volume'}]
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
        {
          event: 'update',
          action: 'player.setVolume',
          mapping: {
            input: 'angle',
            inMin: -180,
            inMax: 180,
            outMin: 0,
            outMax: 1,
            clamp: true,
            step: 0.01
          }
        }
      ]
    },
    {
      id: 'volume-slider',
      kind: 'drag',
      axis: 'x',
      thresholdPx: 8,
      bindings: [
        {
          event: 'end',
          action: 'player.setVolume',
          mapping: {
            input: 'progress',
            inMin: 0,
            inMax: 1,
            outMin: 0,
            outMax: 1,
            clamp: true,
            step: 0.01
          }
        }
      ]
    }
  ]
})

import {definePreset} from '@bilimusic/plugin-sdk/visual'

export default definePreset({
  schema: 1,
  layout: 'example-author-b.turntable-accessory/layouts/player',
  bindings: {
    'player.accessory': 'example-author-b.turntable-accessory/widgets/turntable'
  },
  params: {
    accent: '#4fa3a5',
    caption: 'SAMPLE',
    ticks: 32
  },
  capabilities: ['visual.presets']
})

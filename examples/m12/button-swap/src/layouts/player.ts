import {defineLayout} from '@bilimusic/plugin-sdk/visual'

export default defineLayout({
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {
      op: 'replace',
      region: 'player.mode',
      node: {
        type: 'component',
        ref: 'host/controls/expand'
      }
    }
  ],
  capabilities: ['visual.layout']
})

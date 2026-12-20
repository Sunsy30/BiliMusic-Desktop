import {defineLayout} from '@bilimusic/plugin-sdk/visual'

export default defineLayout({
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {
      op: 'replace',
      region: 'player.accessory',
      node: {
        type: 'region',
        id: 'player.accessory',
        accept: 'widget',
        optional: true,
        children: [
          {
            type: 'component',
            ref: 'example-author-b.turntable-accessory/widgets/turntable'
          }
        ]
      }
    }
  ],
  capabilities: ['visual.layout']
})

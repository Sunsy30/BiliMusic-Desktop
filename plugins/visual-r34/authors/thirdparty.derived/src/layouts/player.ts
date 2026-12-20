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
        children: [{type: 'component', ref: 'studio.split/widgets/dial'}]
      }
    },
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  capabilities: ['visual.layout']
})

import {defineLayout} from '@bilimusic/plugin-sdk/visual'

export default defineLayout({
  schema: 1,
  surface: 'player',
  capabilities: ['visual.layout'],
  root: {
    type: 'column',
    id: 'sample.stage',
    gap: 'medium',
    padding: 'medium',
    children: [
      {
        type: 'row',
        id: 'sample.header',
        gap: 'small',
        align: 'center',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.title', accept: 'title', grow: 1},
          {type: 'region', id: 'player.favorite', accept: 'control'}
        ]
      },
      {
        type: 'column',
        id: 'sample.stage_body',
        gap: 'small',
        grow: 1,
        children: [
          {type: 'region', id: 'player.cover', accept: 'artwork', optional: true, height: 180},
          {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1, minHeight: 120}
        ]
      },
      {
        type: 'column',
        id: 'sample.controls',
        gap: 'small',
        children: [
          {type: 'region', id: 'player.progress', accept: 'progress'},
          {
            type: 'row',
            id: 'sample.transport_row',
            gap: 'small',
            align: 'center',
            justify: 'center',
            children: [
              {type: 'region', id: 'player.mode', accept: 'control', optional: true},
              {type: 'region', id: 'player.transport', accept: 'control'},
              {type: 'region', id: 'player.lyrics_toggle', accept: 'control', optional: true},
              {type: 'region', id: 'player.queue', accept: 'control'}
            ]
          },
          {
            type: 'region',
            id: 'player.volume',
            accept: 'control',
            grow: 1
          }
        ]
      }
    ]
  }
})

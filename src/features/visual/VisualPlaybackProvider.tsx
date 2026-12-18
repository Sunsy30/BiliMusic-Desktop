import type {ReactNode} from 'react'
import {VisualPlaybackContext, type VisualPlaybackController} from './visualPlayback'

export function VisualPlaybackProvider({playback, children}: Readonly<{playback: VisualPlaybackController; children: ReactNode}>) {
  return <VisualPlaybackContext.Provider value={playback}>{children}</VisualPlaybackContext.Provider>
}

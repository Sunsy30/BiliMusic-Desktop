import {createContext} from 'react'

// Local to a mounted lyrics page. Only the committed action updates playback.
export const SeekPreviewWriter = createContext<((ratio?: number) => void) | undefined>(undefined)

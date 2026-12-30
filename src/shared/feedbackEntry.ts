import {createContext, useContext} from 'react'

export type FeedbackEntry = {
  title?: string
  message?: string
  category?: 'bug' | 'suggestion' | 'copyright' | 'other'
  operation?: string
  view?: 'history'
}

export const FeedbackEntryContext = createContext<(entry?: FeedbackEntry) => void>(() => {})
export const useOpenFeedback = () => useContext(FeedbackEntryContext)

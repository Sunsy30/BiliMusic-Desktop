import {createContext, useContext} from 'react'
import type {SharedDialogRenderer} from './SharedDialog'

export const SharedDialogContext = createContext<SharedDialogRenderer | null>(null)

export function useSharedDialogRenderer() {
  return useContext(SharedDialogContext)
}

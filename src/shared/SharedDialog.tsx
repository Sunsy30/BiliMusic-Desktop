import type {ReactNode} from 'react'
import {CollectionDialog} from './CollectionDialog'
import {SharedDialogContext, useSharedDialogRenderer} from './sharedDialogContext'

export type SharedDialogScrollLayout = {readonly label: string; readonly footer: ReactNode; readonly footerClassName?: string}
export type SharedDialogPresentation = 'auto' | 'dialog' | 'sheet'
export type SharedDialogScroll = 'body' | 'panel'
export type SharedDialogInitialFocus = (panel: HTMLElement) => HTMLElement | null

export type SharedDialogProps = {
  readonly title: string
  readonly description?: string
  readonly onClose: () => void
  readonly children: ReactNode
  readonly className?: string
  readonly trusted?: boolean
  readonly mobileSheet?: boolean
  readonly presentation?: SharedDialogPresentation
  readonly stacked?: boolean
  readonly canClose?: () => boolean
  readonly scrollLayout?: SharedDialogScrollLayout
  readonly dismissible?: boolean
  readonly closeLocked?: boolean
  readonly scroll?: SharedDialogScroll
  readonly footer?: ReactNode
  readonly initialFocus?: SharedDialogInitialFocus
  readonly onRequestClose?: () => void
  /** Host-owned page exit; independent from the plugin dismiss event and dismissible. */
  readonly onExit?: () => void
  readonly exitLabel?: string
  readonly restoreFocus?: boolean | (() => boolean)
  readonly fallbackFocus?: () => HTMLElement | null
  readonly layerClassName?: string
  readonly raise?: boolean
}

export type SharedDialogRenderer = (props: SharedDialogProps) => ReactNode

export function SharedDialogProvider({renderer, children}: {readonly renderer: SharedDialogRenderer; readonly children: ReactNode}) {
  return <SharedDialogContext.Provider value={renderer}>{children}</SharedDialogContext.Provider>
}

export function SharedDialog(props: SharedDialogProps) {
  const renderer = useSharedDialogRenderer()
  return renderer ? <>{renderer(props)}</> : <CollectionDialog {...props} />
}

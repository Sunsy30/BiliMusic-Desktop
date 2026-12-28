import {Fragment, useCallback, useRef, useSyncExternalStore, type ReactNode} from 'react'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {type SharedDialogProps, type SharedDialogRenderer} from '../../shared/SharedDialog'
import {useSharedDialogRenderer} from '../../shared/sharedDialogContext'
import type {StandardPage} from './standardPages'
import css from './standard.module.css'

type DialogTree = StandardPage['runtime']['tree']

type StandardDialogProps = {
  readonly page: StandardPage
  readonly id: number
  readonly active: boolean
  readonly locked: boolean
  readonly renderNode: (id: number) => ReactNode
  readonly fallbackFocus: () => HTMLElement | null
  readonly restoreAllowed: {current: boolean}
  readonly onExit: () => void
}

function focusable(element: HTMLElement | null): element is HTMLElement {
  if (!element || !element.isConnected) return false
  if (element.hasAttribute('disabled') || (element as {disabled?: boolean}).disabled) return false
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') continue
    const style = window.getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

function FooterNodes({tree, id, renderNode}: {readonly tree: StandardPage['runtime']['tree']; readonly id: number; readonly renderNode: (id: number) => ReactNode}) {
  const row = useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  if (!row) return null
  return (
    <>
      {row.children.map(node => (
        <Fragment key={node}>{renderNode(node)}</Fragment>
      ))}
    </>
  )
}

function findAutofocus(tree: DialogTree, node: number, layer: HTMLElement): HTMLElement | null {
  const candidate = tree.model(node)
  if (candidate?.component === 'Input' && candidate.props.autofocus && !candidate.props.disabled) {
    const input = layer.querySelector<HTMLInputElement>(`input[data-focus="standard-${node}"]`)
    if (input && !input.disabled && focusable(input)) return input
  }
  const row = tree.row(node)
  if (!row) return null
  for (const child of row.children) {
    const found = findAutofocus(tree, child, layer)
    if (found) return found
  }
  return null
}

function firstFocusable(root: HTMLElement | null, selector: string): HTMLElement | null {
  if (!root) return null
  for (const control of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
    if (control.classList.contains('dialog-scroll-body')) continue
    if (focusable(control)) return control
  }
  return null
}

function resolveInitialFocus(layer: HTMLElement, tree: DialogTree, id: number): HTMLElement | null {
  const panel = layer.querySelector<HTMLElement>('[role="dialog"]') ?? layer
  const contentRoot = layer.querySelector<HTMLElement>('[data-standard-dialog-content]')
  const footerRoot = layer.querySelector<HTMLElement>('[data-standard-dialog-footer]')
  const autofocus = findAutofocus(tree, id, layer)
  if (autofocus) return autofocus
  for (const root of [contentRoot, footerRoot]) {
    if (!root) continue
    const marked = root.querySelector<HTMLElement>('[data-dialog-autofocus]')
    if (focusable(marked)) return marked
  }
  const interactive = 'button:not(:disabled),input:not(:disabled):not([type="hidden"]),textarea:not(:disabled),select:not(:disabled),a[href],[tabindex="0"],[contenteditable="true"]'
  for (const root of [contentRoot, footerRoot]) {
    const control = firstFocusable(root, interactive)
    if (control) return control
  }
  const close = layer.querySelector<HTMLElement>('[data-standard-dialog-close]')
  if (focusable(close)) return close
  if (!panel.hasAttribute('tabindex')) panel.tabIndex = -1
  return focusable(panel) ? panel : null
}

function RenderSharedDialog({renderer, dialogProps}: {readonly renderer: SharedDialogRenderer; readonly dialogProps: SharedDialogProps}) {
  return <>{renderer(dialogProps)}</>
}

export function StandardDialog({page, id, active, locked, renderNode, fallbackFocus, restoreAllowed, onExit}: StandardDialogProps) {
  const tree = page.runtime.tree
  const row = useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  const model = tree.model(id)
  const renderer = useSharedDialogRenderer()
  const pending = useRef(false)
  const dialog = model?.component === 'Dialog' ? model : undefined
  const dismissible = Boolean(row && dialog && dialog.props.dismissible !== false)
  const requestDismiss = useCallback(() => {
    if (locked || !dismissible || pending.current || !active || page.visible === false) return
    pending.current = true
    const release = () => {
      pending.current = false
    }
    const result = page.event(id, 'dismiss')
    void Promise.resolve(result).then(release, release)
  }, [active, dismissible, id, locked, page])
  const initialFocus = useCallback((layer: HTMLElement) => resolveInitialFocus(layer, tree, id), [id, tree])
  const restoreFocus = useCallback(() => Boolean(restoreAllowed.current && active && page.visible !== false), [active, page, restoreAllowed])
  if (!row || !dialog) return null
  const modelProps = dialog.props
  const footerId = row.children.find(child => tree.model(child)?.component === 'DialogFooter')
  const contentIds = row.children.filter(child => tree.model(child)?.component !== 'DialogFooter')
  const content = contentIds.map(node => <Fragment key={node}>{renderNode(node)}</Fragment>)
  const footer = footerId !== undefined ? <FooterNodes tree={tree} id={footerId} renderNode={renderNode} /> : undefined
  const dialogProps: SharedDialogProps = {
    title: modelProps.title,
    description: modelProps.description,
    onClose: requestDismiss,
    onRequestClose: requestDismiss,
    onExit,
    children: content,
    className: `standard-dialog ${css.dialogScope}`,
    presentation: modelProps.presentation ?? 'auto',
    dismissible,
    closeLocked: locked,
    scroll: modelProps.scroll ?? 'body',
    footer,
    initialFocus,
    restoreFocus,
    fallbackFocus,
    layerClassName: 'standard-dialog-layer',
    raise: false
  }
  if (renderer) return <RenderSharedDialog renderer={renderer} dialogProps={dialogProps} />
  return <CollectionDialog {...dialogProps} />
}

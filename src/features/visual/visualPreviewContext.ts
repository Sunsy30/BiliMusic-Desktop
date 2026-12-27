import type {LayoutPage} from '../../../packages/plugin-sdk/contract.mjs'
import {createContext, useContext, type HTMLAttributes} from 'react'

/** Editor preview context shared by the interactive and read-only layout
 * renderers. Production playback never provides it, so selection is a
 * preview-only concern and real layouts stay untouched. */
export type VisualPreviewContextValue = {
  readonly page?: LayoutPage
  readonly device?: string
  readonly surface?: string
  readonly target?: string
  readonly width?: number
  readonly height?: number
  readonly lyricScale?: number
  readonly selectedRegion?: string
  readonly onSelectRegion?: (id: string) => void
  readonly selectedButtonPosition?: string
  readonly onSelectButtonPosition?: (positionId: string) => void
  readonly buttonBindingEditing?: boolean
  readonly readOnly?: boolean
}

export const VisualPreviewContext = createContext<VisualPreviewContextValue | undefined>(undefined)

export function useVisualPreviewContext(): VisualPreviewContextValue | undefined {
  return useContext(VisualPreviewContext)
}

export type PreviewRegionSelectionProps = HTMLAttributes<HTMLDivElement> & {
  readonly 'data-preview-selectable'?: string
  readonly 'data-preview-selected'?: string
}

const EMPTY_PREVIEW_REGION_SELECTION: PreviewRegionSelectionProps = Object.freeze({})

const SELECTABLE_REGION_SELECTOR = '[data-preview-selectable]'
const INTERACTIVE_TARGET_SELECTOR = 'button, input, select, textarea, a[href], summary, label, [role="slider"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="textbox"], [contenteditable="true"]'

/** Shared editor-only selection affordances for interactive and read-only
 * layout regions. Production rendering passes no callback and gets no extra
 * attributes or handlers. */
export function previewRegionSelectionProps(id: string | undefined, selectedRegion: string | undefined, onSelectRegion: ((id: string) => void) | undefined, disabled = false): PreviewRegionSelectionProps {
  if (disabled || !id || !onSelectRegion) return EMPTY_PREVIEW_REGION_SELECTION
  const selected = selectedRegion === id
  const className = selected ? 'visual-layout-region-selectable visual-layout-region-selected' : 'visual-layout-region-selectable'
  return {
    className,
    'data-preview-selectable': 'true',
    ...(selected ? {'data-preview-selected': 'true'} : {}),
    role: 'button',
    'aria-label': `选择区域 ${id}`,
    'aria-pressed': selected,
    tabIndex: 0,
    onClick: event => {
      const target = event.target as Element | null
      if (!target || typeof target.closest !== 'function') return
      // A nested editable region owns its own clicks; the outer region must
      // not also select itself. Keep real controls inside a region interactive
      // (play, seek, volume, favorite, widgets) without stealing selection.
      if (target.closest(SELECTABLE_REGION_SELECTOR) !== event.currentTarget) return
      const interactive = target.closest(INTERACTIVE_TARGET_SELECTOR)
      if (interactive && interactive !== event.currentTarget && event.currentTarget.contains(interactive)) return
      onSelectRegion(id)
    },
    onKeyDown: event => {
      if (event.target !== event.currentTarget) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onSelectRegion(id)
    }
  }
}

import {useId, useMemo, type ReactNode} from 'react'
import {compilePartRules, type VisualStyleOverride} from './layoutPartRules'
import type {LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'

export function LayoutPresentationBoundary({presentation, styleOverrides, children}: Readonly<{presentation?: LayoutPresentation; styleOverrides?: readonly VisualStyleOverride[]; children: ReactNode}>) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const hasPresentation = Boolean(presentation)
  const hasOverrides = Boolean(styleOverrides && styleOverrides.length)
  const sheet = useMemo(() => (hasPresentation || hasOverrides ? compilePartRules(presentation, id, styleOverrides) : ''), [presentation, id, styleOverrides, hasPresentation, hasOverrides])
  if (!hasPresentation && !hasOverrides) return <>{children}</>
  return (
    <div id={'visual-layout-' + id} className="presentation-boundary" data-presentation={id}>
      {children}
      <style>{sheet}</style>
    </div>
  )
}

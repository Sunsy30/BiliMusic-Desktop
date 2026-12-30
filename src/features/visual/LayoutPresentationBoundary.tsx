import {useCallback, useContext, useId, useMemo, useRef, useState, type ReactNode} from 'react'
import {compilePartRules, type VisualStyleOverride} from './layoutPartRules'
import {PresentationBoundaryContext, useNestedPresentationIsolation, type PresentationBoundaryContextValue} from './presentationBoundaryContext'
import type {LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'

export function LayoutPresentationBoundary({presentation, styleOverrides, children}: Readonly<{presentation?: LayoutPresentation; styleOverrides?: readonly VisualStyleOverride[]; children: ReactNode}>) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const parent = useContext(PresentationBoundaryContext)
  const depth = parent ? parent.depth + 1 : 0
  const boundaryRef = useRef<HTMLDivElement>(null)
  const [nestedCount, setNestedCount] = useState(0)
  const registerNested = useCallback(() => {
    setNestedCount(count => count + 1)
    return () => setNestedCount(count => Math.max(0, count - 1))
  }, [])
  useNestedPresentationIsolation(boundaryRef)
  const ancestorScopes = useMemo(() => (parent ? [...parent.ancestorScopes, id] : [id]), [parent, id])
  const contextValue = useMemo<PresentationBoundaryContextValue>(() => ({depth, ancestorScopes, registerNested}), [depth, ancestorScopes, registerNested])
  const hasPresentation = Boolean(presentation)
  const hasOverrides = Boolean(styleOverrides && styleOverrides.length)
  const sheet = useMemo(() => (hasPresentation || hasOverrides ? compilePartRules(presentation, id, styleOverrides, {depth, isolateNested: nestedCount > 0}) : ''), [presentation, id, styleOverrides, hasPresentation, hasOverrides, depth, nestedCount])
  if (!hasPresentation && !hasOverrides) return <>{children}</>
  return (
    <PresentationBoundaryContext.Provider value={contextValue}>
      <div ref={boundaryRef} id={'visual-layout-' + id} className="presentation-boundary" data-presentation={id} data-visual-slot="presentation.boundary">
        {children}
        <style>{sheet}</style>
      </div>
    </PresentationBoundaryContext.Provider>
  )
}

import {useId, useMemo, type ReactNode} from 'react'
import {compilePartRules} from './layoutPartRules'
import type {LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'

export function LayoutPresentationBoundary({presentation, children}: Readonly<{presentation?: LayoutPresentation; children: ReactNode}>) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const sheet = useMemo(() => presentation && compilePartRules(presentation, id), [presentation, id])
  if (!presentation) return <>{children}</>
  return (
    <div className="presentation-boundary" data-presentation={id}>
      {children}
      <style>{sheet}</style>
    </div>
  )
}

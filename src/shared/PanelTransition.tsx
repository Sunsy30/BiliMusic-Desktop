import {useRef, useState, type ReactNode} from 'react'
import {usePanelPresence} from './usePanelPresence'
import {usePanelReveal} from './usePanelReveal'

// Only for transient host markup. Keep the outgoing content visually stable,
// but never keep a command, overlay listener or focus trap active for it.
export function PanelTransition({children}: Readonly<{children: ReactNode}>) {
  const open = Boolean(children)
  const present = usePanelPresence(open, 110)
  const layer = useRef<HTMLDivElement>(null)
  const [previous, setPrevious] = useState(children)
  if ((open || !present) && previous !== children) setPrevious(children)
  usePanelReveal(layer, open)
  return present ? (
    <div className="transition-slot" ref={layer} inert={!open} aria-hidden={!open || undefined}>
      {open ? children : previous}
    </div>
  ) : null
}

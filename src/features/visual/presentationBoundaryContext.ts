import {createContext, useContext, useLayoutEffect, type RefObject} from 'react'

export type PresentationBoundaryContextValue = {
  readonly depth: number
  readonly ancestorScopes: readonly string[]
  readonly registerNested: () => () => void
}

export const PresentationBoundaryContext = createContext<PresentationBoundaryContextValue | null>(null)

function markIsolatedSubtree(root: Element, scopes: readonly string[]) {
  const apply = (element: Element) => {
    const existing = element.getAttribute('data-presentation-isolated')
    const tokens = existing ? existing.split(/\s+/).filter(Boolean) : []
    let changed = false
    for (const scope of scopes) {
      if (!tokens.includes(scope)) {
        tokens.push(scope)
        changed = true
      }
    }
    if (changed) element.setAttribute('data-presentation-isolated', tokens.join(' '))
  }
  apply(root)
  for (const element of root.querySelectorAll('*')) apply(element)
}

export function useNestedPresentationIsolation(ref: RefObject<HTMLElement | null>) {
  const parent = useContext(PresentationBoundaryContext)
  useLayoutEffect(() => {
    if (!parent) return
    const unregister = parent.registerNested()
    const node = ref.current
    if (!node) return unregister
    markIsolatedSubtree(node, parent.ancestorScopes)
    if (typeof MutationObserver !== 'function') return unregister
    const observer = new MutationObserver(() => markIsolatedSubtree(node, parent.ancestorScopes))
    observer.observe(node, {childList: true, subtree: true})
    return () => {
      observer.disconnect()
      unregister()
    }
  }, [parent, ref])
}

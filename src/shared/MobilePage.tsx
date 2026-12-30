import {PageFrame} from './Frames'
import {trapTab, focusReturn} from './overlayFocus'
import {createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {createPortal, flushSync} from 'react-dom'
import {ChevronLeft} from './icons'

import {lockAppForPortal} from './overlayStack'
import {useOverlayDismiss} from './useOverlayDismiss'
import {animatePage, stopPageMotion} from './pageMotion'
import {slideNavigation, type SlideTiming} from './slideNavigation'
import {edgeBackTiming} from './gestureRelease'
import {ListActivity} from './useListMotion'
import {holdListUpdates} from './navigationListMotion'
import {activeNavigationGesture, beginNavigationGesture} from './navigationGestureHooks'
import type {VisualNavigationSession} from '../features/motion/navigationRuntime'

export const PageBackdrop = createContext<ReactNode>(null)
const pages: HTMLElement[] = []
function updatePageStack() {
  if (pages.length) document.documentElement.dataset.mobilePageOpen = 'true'
  else delete document.documentElement.dataset.mobilePageOpen
  for (const page of pages) page.inert = page !== pages.at(-1) || page.hasAttribute('data-page-closing')
}

// A navigation page, with its own scroll view and fixed layout.
// Keeping the previous page mounted preserves drafts and the search position.
export function MobilePage({title, onBack, actions, children, scrollContent = true, className = '', dismissible = true, closeLocked = false}: {title: string; onBack: () => void; actions?: ReactNode; children?: ReactNode; scrollContent?: boolean; className?: string; dismissible?: boolean; closeLocked?: boolean}) {
  const backdrop = useContext(PageBackdrop)
  const [closing, setClosing] = useState(false)
  const layer = useRef<HTMLElement>(null)
  const back = useRef(onBack)
  back.current = onBack
  const canDismiss = dismissible && !closeLocked
  const canDismissRef = useRef(canDismiss)
  canDismissRef.current = canDismiss
  const closeSession = useRef<VisualNavigationSession | undefined>(undefined)
  useLayoutEffect(
    () => () => {
      const session = closeSession.current
      closeSession.current = undefined
      if (session && !session.released) session.release({restoreFocus: false, restoreScroll: false})
    },
    []
  )
  const close = (timing?: SlideTiming) => {
    if (!canDismissRef.current) return
    const page = layer.current
    if (!page || page.hasAttribute('data-page-closing')) return
    if (document.activeElement instanceof HTMLElement && page.contains(document.activeElement)) document.activeElement.blur()
    // Keep the underlay mounted and slide this opaque page entirely out of view.
    const position = getComputedStyle(page).transform
    stopPageMotion(page)
    page.setAttribute('data-page-closing', '')
    updatePageStack()
    flushSync(() => setClosing(true))
    const releaseLists = holdListUpdates()
    const exitDistance = Math.max(page.clientWidth, window.innerWidth - page.getBoundingClientRect().left)
    const exitTiming = timing ?? edgeBackTiming(exitDistance, exitDistance)
    const doc = page.ownerDocument
    const root = doc.getElementById('root') ?? doc.body
    const scrim = Array.from(doc.querySelectorAll<HTMLElement>('.mobile-page-scrim')).find(element => element.nextElementSibling === page)
    const active = activeNavigationGesture()
    const reuse = active && !active.released && active.descriptor.kind === 'portal' && active.descriptor.intent === 'back' && active.descriptor.source === page
    const session = reuse
      ? active
      : beginNavigationGesture({
          kind: 'portal',
          intent: 'back',
          role: 'navigation.stack',
          interactive: false,
          shared: true,
          source: page,
          target: root,
          sourceRoot: page,
          targetRoot: root,
          ...(scrim ? {scrim} : {}),
          reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          durationMs: exitTiming.duration
        })
    if (session && !reuse) {
      closeSession.current = session
      session.settle(true, {durationMs: exitTiming.duration, easing: 'cubic-out', release: false})
    }
    const releaseSession = () => {
      if (!session) return
      if (closeSession.current === session) closeSession.current = undefined
      if (!session.released) session.release({restoreFocus: false, restoreScroll: false})
    }
    const animation = slideNavigation(page, position, exitDistance, exitTiming, () => {
      if (session && !session.released) {
        session.seek(1)
        session.markCommitted()
      }
      flushSync(() => back.current())
      releaseSession()
    })
    if (animation) {
      const release = () => {
        releaseSession()
        releaseLists()
      }
      void animation.finished.then(release, release)
    } else {
      releaseSession()
      releaseLists()
    }
  }
  useOverlayDismiss(layer, true, close, true)
  useLayoutEffect(() => {
    const restore = focusReturn(document.activeElement as HTMLElement | null)
    const page = layer.current!
    const unlock = lockAppForPortal()
    const onTab = (event: KeyboardEvent) => trapTab(event, page)
    document.addEventListener('keydown', onTab, true)
    pages.push(page)
    updatePageStack()
    animatePage(page, 'forward', true)
    const backButton = page.querySelector<HTMLElement>('header button')
    backButton?.focus({preventScroll: true})
    return () => {
      stopPageMotion(page)
      document.removeEventListener('keydown', onTab, true)
      unlock()
      const index = pages.indexOf(page)
      if (index >= 0) pages.splice(index, 1)
      updatePageStack()
      restore()
    }
  }, [])
  const header = (
    <header className="mobile-page-header">
      <button type="button" aria-label="返回" disabled={!canDismiss} onClick={() => close()}>
        <ChevronLeft size={24} />
      </button>
      <h2>{title}</h2>
      <div>{actions}</div>
    </header>
  )
  return createPortal(
    <>
      <div className="mobile-page-scrim" aria-hidden="true" onClick={() => close()} />
      <PageFrame ref={layer} className={`mobile-page ${className}`} data-mobile-page data-edge-back={canDismiss ? '' : undefined} role="dialog" aria-modal="true" aria-label={title}>
        {backdrop}
        {header}
        <div className={scrollContent ? 'mobile-page-content' : 'mobile-page-content mobile-page-content-expanded'}>
          <ListActivity.Provider value={!closing}>{children}</ListActivity.Provider>
        </div>
      </PageFrame>
    </>,
    document.body
  )
}

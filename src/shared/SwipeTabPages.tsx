import {useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode} from 'react'
import {flushSync} from 'react-dom'
import {isMobile} from '../services/platform'
import {ListSkeleton} from './ListSkeleton'
import {StageContent} from './StageContent'
import {ListActivity} from './useListMotion'
import {usePageMotion} from './pageMotion'
import {SegmentedTabs, type TabOption, type TabsVariant} from './SegmentedTabs'
import {beginNavigationGesture} from './navigationGestureHooks'

export function SwipeTabPages<T extends string>({
  tabs,
  value,
  onChange,
  idPrefix,
  panelId,
  label,
  className,
  variant,
  fill,
  tabActions,
  renderPanel
}: {
  readonly tabs: readonly TabOption<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly idPrefix: string
  readonly panelId: string
  readonly label: string
  readonly className: string
  readonly variant?: TabsVariant
  readonly fill?: boolean
  readonly tabActions?: ReactNode
  readonly renderPanel: (value: T, active: boolean) => ReactNode
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [peer, setPeer] = useState<T>()
  const tap = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pageActive = useContext(ListActivity)
  const activeIndex = tabs.findIndex(tab => tab.id === value)
  usePageMotion(panel, isMobile ? '' : value, isMobile ? 0 : activeIndex, false, undefined, pageActive)
  useLayoutEffect(() => {
    const node = viewport.current
    const select = (event: Event) => {
      const next = tabs[activeIndex + (event as CustomEvent<number>).detail]
      if (!next) return
      event.preventDefault()
      flushSync(() => onChange(next.id))
    }
    node?.addEventListener('bilimusic-tab-swipe', select)
    return () => node?.removeEventListener('bilimusic-tab-swipe', select)
  }, [activeIndex, tabs, onChange])

  // The gesture owner updates this attribute only at start, reversal and
  // settlement. Never schedule React updates on pointer movement.
  useLayoutEffect(() => {
    const node = viewport.current
    if (!node || !isMobile) return
    const update = () => {
      const dir = node.getAttribute('data-navigation-drag')
      clearTimeout(tap.current)
      const offset = dir === 'next' ? 1 : -1
      setPeer(dir ? tabs[activeIndex + offset]?.id : undefined)
    }
    const observer = new MutationObserver(update)
    observer.observe(node, {attributes: true, attributeFilter: ['data-navigation-drag']})
    return () => observer.disconnect()
  }, [activeIndex, tabs])
  useLayoutEffect(() => () => clearTimeout(tap.current), [])
  const choose = (next: T) => {
    const node = viewport.current
    node?.dispatchEvent(new Event('bilimusic-tab-swipe-interrupt'))
    node?.setAttribute('data-animate-tab-tap', '')
    if (node) {
      clearTimeout(tap.current)
      setPeer(value)
      tap.current = setTimeout(() => setPeer(undefined), 200)
    }
    const session = beginNavigationGesture({
      kind: 'tab',
      intent: 'tab',
      role: 'navigation.tabs',
      interactive: false,
      shared: false,
      source: panel.current,
      target: panel.current,
      sourceRoot: viewport.current,
      targetRoot: viewport.current,
      reducedMotion: typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      durationMs: 175
    })
    if (session) {
      try {
        flushSync(() => onChange(next))
      } catch (error) {
        session.cancel({durationMs: 0})
        throw error
      }
      session.refreshTargets({sourceRoot: viewport.current, targetRoot: viewport.current})
      session.markCommitted()
      session.settle(true, {durationMs: 175, easing: 'cubic-out', release: true, restoreFocus: false, restoreScroll: false})
      return
    }
    onChange(next)
  }
  const controls = <SegmentedTabs tabs={tabs} value={value} onChange={choose} idPrefix={idPrefix} panelId={panelId} label={label} className={className} variant={variant ?? (isMobile ? 'segmented' : 'line')} />

  if (!isMobile)
    return (
      <>
        {controls}
        <div id={panelId} ref={panel} role="tabpanel" aria-labelledby={`${idPrefix}-${value}`}>
          <div className="segmented-panel" key={value}>
            {renderPanel(value, pageActive)}
          </div>
        </div>
      </>
    )

  return (
    <div ref={viewport} className={fill ? 'swipe-pages swipe-pages-fill' : 'swipe-pages'} data-swipe-tabs style={{'--swipe-index': activeIndex} as CSSProperties} data-swipe-previous={activeIndex > 0 || undefined} data-swipe-next={activeIndex < tabs.length - 1 || undefined}>
      {controls}
      {tabActions}
      <div className="swipe-track" data-swipe-track>
        {tabs.map(({id, label}, index) => {
          const position = index - activeIndex
          const paneId = position ? `${panelId}-${id}` : panelId
          return (
            <section className="swipe-pane" key={id} data-swipe-position={position} inert={position !== 0} data-distant={Math.abs(position) > 1 || undefined} aria-hidden={position ? true : undefined} style={{'--pane-index': index} as CSSProperties}>
              <div className="segmented-panel swipe-pane-content" id={paneId} role="tabpanel" aria-labelledby={`${idPrefix}-${id}`}>
                <SwipePaneBody visible={pageActive && (position === 0 || id === peer)} active={pageActive && position === 0} label={label} render={() => renderPanel(id, pageActive && position === 0)} />
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}

function SwipePaneBody({active, visible, label, render}: {readonly visible: boolean; readonly active: boolean; readonly label: string; readonly render: () => ReactNode}) {
  const [visited, setVisited] = useState(active)
  useLayoutEffect(() => {
    if (active) setVisited(true)
  }, [active])

  return (
    <div className="swipe-pane-body">
      {visited || active ? (
        <StageContent active={active} visible={visible}>
          {render()}
        </StageContent>
      ) : (
        <div className="swipe-pane-placeholder" aria-hidden="true">
          <ListSkeleton label={`正在读取${label}`} immediate />
        </div>
      )}
    </div>
  )
}

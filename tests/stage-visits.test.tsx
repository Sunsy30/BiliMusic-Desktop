// @vitest-environment jsdom
import {act, cleanup, render} from '@testing-library/react'
import {useLayoutEffect} from 'react'
import {afterEach, expect, test} from 'vitest'
import {StageContent} from '../src/shared/StageContent'
import {stageVisit, useStageState, type StageRestore} from '../src/shared/stageRestore'
import {WindowedRows} from '../src/shared/WindowedRows'

afterEach(cleanup)
test('ten levels of visits restore selection while covered consumers and rows disconnect', () => {
  let listeners = 0
  const rows = Array.from({length: 10000}, (_, i) => String(i))
  function Visit({visit}: {readonly visit: StageRestore}) {
    const [ids, select] = useStageState(visit, 'ids', () => new Set())
    useLayoutEffect(() => {
      listeners++
      return () => {
        listeners--
      }
    }, [])
    return (
      <>
        <button onClick={() => select(new Set(['selected']))}>{ids.size}</button>
        <WindowedRows rows={rows} identity={id => id}>
          {(id, _i, measure) => <div {...measure}>{id}</div>}
        </WindowedRows>
      </>
    )
  }
  const {container, rerender, unmount} = render(<div />)
  for (let round = 0; round < 3; round++) {
    const visits = Array.from({length: 10}, () => stageVisit())
    const show = (index: number, visible = true) => (
      <div data-virtual-scroll="">
        <StageContent active={visible} key={index}>
          <Visit visit={visits[index]} />
        </StageContent>
      </div>
    )
    for (let i = 0; i < 10; i++) {
      rerender(show(i))
      expect(container.querySelector('button')?.textContent).toBe('0')
      act(() => container.querySelector('button')?.click())
      expect(listeners).toBe(1)
      expect(container.querySelectorAll('[data-index]').length).toBeLessThan(64)
    }
    for (let i = 9; i >= 0; i--) {
      rerender(show(i))
      expect(container.querySelector('button')?.textContent).toBe('1')
      rerender(show(i, false))
      expect(listeners).toBe(0)
      expect(container.querySelectorAll('[data-index]').length).toBe(0)
      rerender(show(i))
      expect(listeners).toBe(1)
    }
    rerender(<div />)
  }
  unmount()
  expect(listeners).toBe(0)
})

// @vitest-environment jsdom
import {useRef} from 'react'
import {cleanup, render} from '@testing-library/react'
import {afterEach, expect, test} from 'vitest'
import {useModalFocus} from '../src/shared/useModalFocus'

afterEach(cleanup)

function Dialog({fallback}: Readonly<{fallback: () => HTMLElement | null}>) {
  const layer = useRef<HTMLDivElement>(null)
  useModalFocus(layer, true, undefined, {fallback})
  return (
    <div ref={layer} role="dialog" aria-label="搭配编辑器">
      <button
        type="button"
        data-dialog-autofocus
        ref={node => {
          node?.focus()
        }}
      >
        关闭
      </button>
    </div>
  )
}

function Surface({open}: Readonly<{open: boolean}>) {
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={trigger} type="button">
        播放设置
      </button>
      {open && <Dialog fallback={() => trigger.current} />}
    </>
  )
}

test('an autofocus child inside the closing dialog cannot be its return target', () => {
  const view = render(<Surface open />)
  expect(document.activeElement === view.getByText('关闭')).toBe(true)
  view.rerender(<Surface open={false} />)
  expect(document.activeElement === view.getByText('播放设置')).toBe(true)
})

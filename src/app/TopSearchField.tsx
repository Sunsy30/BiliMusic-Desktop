import {useImperativeHandle, useRef, useState, type Ref, type RefObject} from 'react'
import {SearchField} from '../features/search/SearchField'
import {useAccountChangingReset} from '../runtime/appShellCore'

export type TopSearchHandle = {
  readonly getQuery: () => string
  readonly setQuery: (value: string, keepFocus?: boolean) => void
  readonly isFocused: () => boolean
  readonly blur: () => void
  readonly reset: () => void
}

type Props = {
  readonly handleRef: Ref<TopSearchHandle>
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly initialQuery?: string
  readonly history: string[]
  readonly hasSubmittedQuery: boolean
  readonly onActivateSearch: () => void
  readonly onClearSubmitted: () => void
  readonly onSubmitSearch: (value: string) => void
  readonly onClear: () => void
  readonly onClearHistory: () => Promise<void>
}

/**
 * Isolated top-bar search input boundary extracted from `App.tsx`.
 * Keystrokes and focus/blur transitions stay local to this component so typing
 * never re-renders the shell tree or retained stage views.
 */
export function TopSearchField({handleRef, inputRef, initialQuery = '', history, hasSubmittedQuery, onActivateSearch, onClearSubmitted, onSubmitSearch, onClear, onClearHistory}: Props) {
  const [query, setQueryState] = useState(initialQuery)
  const [focused, setFocusedState] = useState(false)
  const queryRef = useRef(initialQuery)
  const focusedRef = useRef(false)

  const updateQuery = (value: string) => {
    queryRef.current = value
    setQueryState(value)
  }

  const updateFocused = (next: boolean) => {
    focusedRef.current = next
    setFocusedState(next)
  }

  const reset = () => {
    inputRef.current?.blur()
    updateQuery('')
    updateFocused(false)
  }

  useAccountChangingReset(reset)

  useImperativeHandle(handleRef, () => ({
    getQuery: () => queryRef.current,
    setQuery: (value: string, keepFocus?: boolean) => {
      updateQuery(value)
      if (keepFocus !== undefined) updateFocused(keepFocus)
    },
    isFocused: () => focusedRef.current,
    blur: () => {
      inputRef.current?.blur()
      updateFocused(false)
    },
    reset
  }))

  return (
    <SearchField
      inputRef={inputRef}
      value={query}
      focused={focused}
      history={history}
      onFocus={() => {
        updateFocused(true)
        onActivateSearch()
      }}
      onBlur={() => updateFocused(false)}
      onChange={value => {
        updateQuery(value)
        if (!value.trim() && hasSubmittedQuery) onClearSubmitted()
      }}
      onSearch={onSubmitSearch}
      onClear={onClear}
      onClearHistory={onClearHistory}
    />
  )
}

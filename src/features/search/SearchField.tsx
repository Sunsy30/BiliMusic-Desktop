import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {useEffect, useRef, useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {Clock3, Search, X} from '../../shared/icons'
import {isVideoSearchInput} from '../../domain/bilibili'
import {getSearchSuggestions} from '../../services/desktopApi'
import {focusSearch} from '../../shared/focusSearch'
import {isImeComposing} from '../../shared/ime'

type Props = {
  readonly value: string
  readonly focused: boolean
  readonly history: string[]
  readonly onChange: (value: string) => void
  readonly onFocus: () => void
  readonly onBlur: () => void
  readonly onSearch: (value: string) => void
  readonly onClear: () => void
  readonly onClearHistory: () => Promise<void>
  readonly inputRef?: React.RefObject<HTMLInputElement | null>
}
export function SearchField(props: Props) {
  const [debounced, setDebounced] = useState('')
  const [composing, setComposing] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [active, setActive] = useState(-1)
  const [confirmClear, setConfirmClear] = useState(false)
  const ownInput = useRef<HTMLInputElement>(null)
  const input = props.inputRef ?? ownInput
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const keyword = props.value.trim()
  useEffect(() => {
    setActive(-1)
    const timer = window.setTimeout(() => setDebounced(keyword), 300)
    return () => window.clearTimeout(timer)
  }, [keyword])
  useEffect(() => () => clearTimeout(blurTimer.current), [])
  const suggestions = useQuery({
    queryKey: ['search-suggestions', debounced],
    queryFn: () => getSearchSuggestions(debounced),
    enabled: props.focused && !composing && !dismissed && !!debounced && debounced === keyword && !isVideoSearchInput(keyword),
    staleTime: 60_000,
    gcTime: 120_000,
    retry: false
  })
  const isHistory = !keyword
  const options = isHistory ? props.history : debounced === keyword ? suggestions.data || [] : []
  const visible = props.focused && !composing && !dismissed && options.length > 0
  useEffect(() => {
    if (visible && active >= 0) document.getElementById(`search-suggestion-${active}`)?.scrollIntoView({block: 'nearest'})
  }, [visible, active])
  const choose = (value: string) => {
    setDismissed(true)
    setActive(-1)
    props.onSearch(value)
    input.current?.blur()
  }
  const clear = () => {
    clearTimeout(blurTimer.current)
    focusSearch(() => {
      setDismissed(false)
      setActive(-1)
      props.onClear()
    }, input)
  }
  return (
    <div className="search-field">
      <Search size={17} />
      <input
        ref={input}
        value={props.value}
        role="combobox"
        aria-label="搜索歌曲、歌手、BV 号或链接"
        aria-autocomplete="list"
        aria-expanded={visible}
        aria-controls="search-suggestions"
        aria-activedescendant={visible && active >= 0 ? `search-suggestion-${active}` : undefined}
        autoComplete="off"
        onFocus={() => {
          clearTimeout(blurTimer.current)
          setDismissed(false)
          props.onFocus()
        }}
        onBlur={() => {
          blurTimer.current = setTimeout(props.onBlur, 120)
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onChange={event => {
          setDismissed(false)
          if (!props.focused) {
            props.onFocus()
          }
          props.onChange(event.target.value)
        }}
        onKeyDown={event => {
          if (composing || isImeComposing(event.nativeEvent)) return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            if (visible) {
              setDismissed(true)
              setActive(-1)
              return
            }
            setDismissed(true)
            setActive(-1)
            event.currentTarget.blur()
            return
          }
          if (!visible) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setActive(index => (event.key === 'ArrowDown' ? (index + 1) % options.length : (index <= 0 ? options.length : index) - 1))
          } else if (event.key === 'Enter' && active >= 0 && options[active]) {
            event.preventDefault()
            choose(options[active])
          }
        }}
        placeholder="搜索歌曲、歌手、BV 号或链接"
      />
      {props.value && (
        <button
          type="button"
          className="icon-action search-reset"
          aria-label="清空搜索"
          onMouseDown={event => {
            if (document.activeElement === input.current) event.preventDefault()
          }}
          onClick={clear}
        >
          <X size={16} />
        </button>
      )}
      {visible && (
        <div className="search-history-popover search-suggestions" id="search-suggestions" role="listbox" aria-label={isHistory ? '搜索历史' : 'B站搜索建议'}>
          <header>
            <span>{isHistory ? '最近搜索' : '搜索建议'}</span>
            {isHistory && (
              <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => setConfirmClear(true)}>
                清除
              </button>
            )}
          </header>
          {options.map((word, index) => (
            <button type="button" key={word} id={`search-suggestion-${index}`} role="option" aria-selected={index === active} onMouseDown={event => event.preventDefault()} onClick={() => choose(word)}>
              {isHistory ? <Clock3 size={14} /> : <Search size={14} />}
              <span>{word}</span>
            </button>
          ))}
        </div>
      )}
      {confirmClear && (
        <ConfirmRemovalDialog title="清空搜索记录" confirmLabel="清空记录" onClose={() => setConfirmClear(false)} onConfirm={props.onClearHistory}>
          清空最近搜索记录？
        </ConfirmRemovalDialog>
      )}
    </div>
  )
}

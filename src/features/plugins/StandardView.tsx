import {Activity, memo, useCallback, useSyncExternalStore, useRef, useLayoutEffect, useState, type ChangeEvent, type CompositionEvent, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode} from 'react'
import {ActionMenu} from '../../shared/ActionMenu'
import {ListBackToTop} from '../../shared/ListBackToTop'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {Artwork} from '../../shared/Artwork'
import {createPortal} from 'react-dom'
import {ResourceIcon} from '../../shared/icons'
import {useStickyState} from '../../shared/useStickyState'
import {isDetailHeader, useStandardPages, type StandardActionSnapshot, type StandardPage} from './standardPages'
import {ContentList} from './ContentList'
import {StandardDialog} from './StandardDialog'
import {dismissEmbeddedView, useEmbeddedExtensionView} from './embeddedView'
import {observePageContent, observePageInteractive, operationTimelineEnabled} from '../../services/operationTimeline'
import type {IconReference, StandardNode} from '../../../packages/plugin-sdk/sdk.mjs'
import css from './standard.module.css'

type PropsOf<C extends StandardNode['component']> = Extract<StandardNode, {component: C}>['props']

const noActionSubscribe = () => () => {}
const IDLE_ACTION_SNAPSHOT = {busy: false} as const
const idleActionSnapshot = () => IDLE_ACTION_SNAPSHOT
function useActionSnapshot(page: StandardPage): StandardActionSnapshot {
  const subscribe = typeof page.subscribeAction === 'function' ? page.subscribeAction : noActionSubscribe
  const snapshot = typeof page.getActionSnapshot === 'function' ? page.getActionSnapshot : idleActionSnapshot
  return useSyncExternalStore<StandardActionSnapshot>(subscribe, snapshot, snapshot)
}
function triggerAccessibleName(component: 'Button' | 'IconButton', props: PropsOf<'Button'> | PropsOf<'IconButton'>) {
  if (component === 'Button') {
    const model = props as PropsOf<'Button'>
    return model.accessibleLabel ?? model.label
  }
  return (props as PropsOf<'IconButton'>).label
}
function CancelButton({page, node, focus, token, label, triggerName, phase}: Readonly<{page: StandardPage; node: number; focus: string; token: string; label: string; triggerName: string; phase: 'active' | 'cancelling'}>) {
  return (
    <button
      type="button"
      className={`ui-btn ${css.button} ${css.cancelAction}`}
      data-focus={focus + '-cancel'}
      data-action-cancel={token}
      data-action-node={node}
      data-phase={phase}
      data-busy={phase === 'cancelling' || undefined}
      aria-label={`${label}：${triggerName}`}
      aria-busy={phase === 'cancelling' || undefined}
      aria-disabled={phase === 'cancelling' ? 'true' : undefined}
      onFocus={() => page.noteCancelFocus(token)}
      onBlur={() => page.clearCancelFocus(token)}
      onClick={event => {
        event.preventDefault()
        if (phase === 'cancelling') return
        page.cancelAction(token)
      }}
    >
      {phase === 'cancelling' && <span className={css.spinner} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  )
}

type TextModel = PropsOf<'Text'>
type TextViewAttributes = {
  className: string
  'data-tone'?: NonNullable<TextModel['tone']>
  'data-variant'?: NonNullable<TextModel['variant']>
  'data-weight'?: NonNullable<TextModel['weight']>
  'data-align'?: NonNullable<TextModel['align']>
  'data-nowrap'?: boolean
  'data-heading-level'?: number
  'data-semantic'?: NonNullable<TextModel['semantic']>
  'aria-label'?: string
  'data-expanded'?: boolean
}
type TextTag = 'time' | 'h2' | 'h3' | 'h4' | 'span'
function textTag(model: Pick<TextModel, 'semantic' | 'headingLevel'>): TextTag {
  if (model.semantic === 'time') return 'time'
  switch (model.headingLevel) {
    case 2:
      return 'h2'
    case 3:
      return 'h3'
    case 4:
      return 'h4'
    default:
      return 'span'
  }
}
function textAttributes(model: Omit<TextModel, 'value' | 'lines'>, expanded?: boolean): TextViewAttributes {
  return {
    className: css.text,
    'data-tone': model.tone,
    'data-variant': model.variant,
    'data-weight': model.weight,
    'data-align': model.align,
    'data-nowrap': model.nowrap || undefined,
    'data-heading-level': model.headingLevel,
    'data-semantic': model.semantic,
    'aria-label': model.accessibleLabel,
    'data-expanded': expanded || undefined
  }
}
function useTextOverflow(ref: {current: HTMLElement | null}, collapsible: boolean, expanded: boolean, value: string, lines: number | undefined) {
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!collapsible || !node) {
      setOverflow(false)
      return
    }
    const measure = () => {
      if (expanded) return
      setOverflow(node.scrollHeight > node.clientHeight + 2)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [collapsible, expanded, lines, ref, value])
  return overflow
}
function TextView({tag, attributes, style, value, textRef}: Readonly<{tag: TextTag; attributes: TextViewAttributes; style: CSSProperties; value: string; textRef?: (node: HTMLElement | null) => void}>) {
  switch (tag) {
    case 'h2':
      return (
        <h2 ref={textRef} {...attributes} style={style}>
          {value}
        </h2>
      )
    case 'h3':
      return (
        <h3 ref={textRef} {...attributes} style={style}>
          {value}
        </h3>
      )
    case 'h4':
      return (
        <h4 ref={textRef} {...attributes} style={style}>
          {value}
        </h4>
      )
    case 'time':
      return (
        <time ref={textRef} {...attributes} style={style}>
          {value}
        </time>
      )
    default:
      return (
        <span ref={textRef} {...attributes} style={style}>
          {value}
        </span>
      )
  }
}
function ExpandableText({value, tone, lines, variant, weight, align, nowrap, headingLevel, semantic, accessibleLabel, focus}: Readonly<TextModel & {focus?: string}>) {
  const textRef = useRef<HTMLElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setExpanded(false)
  }
  const collapsible = !nowrap && typeof lines === 'number' && lines >= 2
  const overflow = useTextOverflow(textRef, collapsible, expanded, value, lines)
  const attributes = textAttributes({tone, variant, weight, align, nowrap, headingLevel, semantic, accessibleLabel})
  const style = {'--standard-lines': collapsible && expanded ? 'unset' : lines} as CSSProperties
  const tag = textTag({semantic, headingLevel})
  if (!collapsible) return <TextView tag={tag} attributes={attributes} style={style} value={value} />
  const ref = (node: HTMLElement | null) => {
    textRef.current = node
  }
  const body = (
    <>
      <TextView tag={tag} attributes={{...attributes, 'data-expanded': expanded || undefined}} style={style} value={value} textRef={ref} />
      {(overflow || expanded) && (
        <button type="button" className={css.expandToggle} data-focus={focus ? focus + '-expand' : undefined} aria-expanded={expanded} onMouseDown={event => event.preventDefault()} onClick={() => setExpanded(current => !current)}>
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </>
  )
  return headingLevel ? <div className={css.expandable}>{body}</div> : <span className={css.expandable}>{body}</span>
}

type InputModel = PropsOf<'Input'>
const clearIcon: IconReference = {kind: 'host', id: 'x'}
function inputLengthLimit(props: InputModel) {
  return props.maxLength && props.maxLength > 0 ? props.maxLength : 4096
}
function inputValueAllowed(value: string, props: InputModel) {
  return value.length <= inputLengthLimit(props)
}
function writeInputValue(input: HTMLInputElement, value: string) {
  if (input.value === value) return
  const start = typeof input.selectionStart === 'number' ? input.selectionStart : null
  const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : null
  input.value = value
  if (start !== null && end !== null) {
    const length = value.length
    input.setSelectionRange(Math.min(start, length), Math.min(end, length))
  }
}
function focusableInput(input: HTMLInputElement) {
  if (input.disabled || input.hidden) return false
  for (let node: HTMLElement | null = input; node; node = node.parentElement) {
    if (node.hidden || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') continue
    const style = window.getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}
function focusPageAutofocus(host: HTMLElement, tree: StandardPage['runtime']['tree']) {
  const candidates: number[] = []
  let blocked = false
  const visit = (id: number) => {
    if (blocked) return
    const model = tree.model(id)
    if (!model) return
    if ((model.component as string) === 'Dialog') {
      blocked = true
      return
    }
    const row = tree.row(id)
    if (model.component === 'Input' && model.props.autofocus && !model.props.disabled) candidates.push(id)
    if (!row) return
    for (const child of row.children) visit(child)
  }
  for (const id of tree.roots) visit(id)
  if (blocked) return false
  for (const id of candidates) {
    const input = host.querySelector<HTMLInputElement>(`input[data-focus="standard-${id}"]`)
    if (!input || !focusableInput(input)) continue
    input.focus({preventScroll: true})
    if (document.activeElement === input) return true
  }
  return false
}

function StandardInput({page, id, focus, props, actionBusy}: Readonly<{page: StandardPage; id: number; focus: string; props: InputModel; actionBusy: boolean}>) {
  const above = props.labelPosition === 'above'
  // Legacy submit-only plugins rely on the host restoring their draft across
  // page navigation. Plugins that explicitly own input state opt out.
  const draftKey = props.draftOwner === 'plugin' ? undefined : page.inputKey(id, props.label)
  const draftMap = draftKey === undefined ? undefined : page.memory.input
  const remembered = draftKey === undefined ? undefined : draftMap?.get(draftKey)
  const inputRef = useRef<HTMLInputElement>(null)
  const [initialValue] = useState(() => remembered ?? props.value)
  const draftRef = useRef(initialValue)
  const [hasContent, setHasContent] = useState(initialValue.length > 0)
  const rememberDraft = (value: string) => {
    if (draftKey !== undefined) draftMap?.set(draftKey, value)
  }
  const composingRef = useRef(false)
  const pendingSyncRef = useRef(false)
  const pendingValueRef = useRef(props.value)
  const pendingResetRef = useRef(false)
  const lastValueRef = useRef(props.value)
  const hasResetKeyRef = useRef(props.resetKey !== undefined)
  const lastResetKeyRef = useRef(props.resetKey)
  const compositionStartRef = useRef(props.value)
  const skipNextInputRef = useRef<string | null>(null)
  const clearingRef = useRef(false)

  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    const valueChanged = lastValueRef.current !== props.value
    let reset = false
    if (props.resetKey !== undefined) {
      if (!hasResetKeyRef.current) {
        hasResetKeyRef.current = true
        lastResetKeyRef.current = props.resetKey
      } else if (lastResetKeyRef.current !== props.resetKey) {
        lastResetKeyRef.current = props.resetKey
        reset = true
      }
    }
    lastValueRef.current = props.value
    if (!valueChanged && !reset) return
    if (composingRef.current) {
      pendingSyncRef.current = true
      pendingValueRef.current = props.value
      if (reset) pendingResetRef.current = true
      return
    }
    draftRef.current = props.value
    setHasContent(props.value.length > 0)
    writeInputValue(input, props.value)
    if (draftKey !== undefined) draftMap?.set(draftKey, props.value)
  }, [draftKey, draftMap, props.value, props.resetKey])

  const emit = (event: string, data?: unknown) => void page.event(id, event, data)
  const emitInput = (value: string) => void emitPageInput(page, id, value)
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value
    if (composingRef.current) {
      draftRef.current = next
      setHasContent(next.length > 0)
      rememberDraft(next)
      return
    }
    const skip = skipNextInputRef.current
    if (skip !== null) {
      skipNextInputRef.current = null
      if (next === skip) {
        draftRef.current = next
        setHasContent(next.length > 0)
        rememberDraft(next)
        return
      }
    }
    if (!inputValueAllowed(next, props)) {
      if (inputRef.current) writeInputValue(inputRef.current, draftRef.current)
      return
    }
    draftRef.current = next
    setHasContent(next.length > 0)
    rememberDraft(next)
    emitInput(next)
  }
  const startComposition = () => {
    composingRef.current = true
    compositionStartRef.current = inputRef.current?.value ?? draftRef.current
    pendingSyncRef.current = false
    pendingResetRef.current = false
    skipNextInputRef.current = null
  }
  const endComposition = (event: CompositionEvent<HTMLInputElement>) => {
    if (!composingRef.current) return
    composingRef.current = false
    const input = inputRef.current
    const finalValue = input?.value ?? event.currentTarget.value
    const startValue = compositionStartRef.current
    if (pendingSyncRef.current) {
      pendingSyncRef.current = false
      pendingResetRef.current = false
      const targetValue = pendingValueRef.current
      draftRef.current = targetValue
      setHasContent(targetValue.length > 0)
      rememberDraft(targetValue)
      if (input) writeInputValue(input, targetValue)
      skipNextInputRef.current = targetValue
      if (targetValue !== startValue) emitInput(targetValue)
      return
    }
    if (!inputValueAllowed(finalValue, props)) {
      draftRef.current = startValue
      setHasContent(startValue.length > 0)
      rememberDraft(startValue)
      if (input) writeInputValue(input, startValue)
      skipNextInputRef.current = startValue
      return
    }
    draftRef.current = finalValue
    setHasContent(finalValue.length > 0)
    rememberDraft(finalValue)
    skipNextInputRef.current = finalValue
    if (finalValue !== startValue) emitInput(finalValue)
  }
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return
    const native = event.nativeEvent as unknown as {isComposing?: boolean; keyCode?: number}
    if (native.isComposing || native.keyCode === 229 || composingRef.current) return
    if (props.disabled || actionBusy) return
    const value = inputRef.current?.value ?? draftRef.current
    if (!inputValueAllowed(value, props)) return
    emit('submit', value)
  }
  const clearInput = () => {
    const input = inputRef.current
    if (!input || props.disabled || actionBusy || clearingRef.current) return
    clearingRef.current = true
    composingRef.current = false
    pendingSyncRef.current = false
    pendingResetRef.current = false
    skipNextInputRef.current = ''
    draftRef.current = ''
    setHasContent(false)
    rememberDraft('')
    writeInputValue(input, '')
    input.focus({preventScroll: true})
    void (async () => {
      try {
        await emitPageInput(page, id, '')
        await page.event(id, 'clear')
      } finally {
        clearingRef.current = false
      }
    })()
  }

  const inputId = `${page.id}-input-${id}`
  const descriptionId = props.description ? `${inputId}-desc` : undefined
  const showClear = Boolean(props.clearable && !props.disabled && hasContent)
  return (
    <div className={css.field} data-label-position={props.labelPosition ?? 'hidden'} data-invalid={props.invalid || undefined}>
      {above && (
        <label className={css.fieldLabel} htmlFor={inputId}>
          {props.label}
        </label>
      )}
      <div className={css.inputRow}>
        {props.leadingIcon && (
          <span className={css.inputLeading} aria-hidden="true">
            <ResourceIcon owner={page.owner} icon={props.leadingIcon} size={18} />
          </span>
        )}
        <input
          ref={inputRef}
          id={inputId}
          className={css.input}
          data-material-role="control"
          data-focus={focus}
          data-dialog-autofocus={props.autofocus && !props.disabled ? '' : undefined}
          data-action-locked={actionBusy || undefined}
          aria-label={above ? undefined : props.label}
          aria-invalid={props.invalid ? 'true' : undefined}
          aria-disabled={actionBusy ? 'true' : undefined}
          aria-describedby={descriptionId}
          disabled={props.disabled}
          placeholder={props.placeholder}
          inputMode={props.inputMode}
          enterKeyHint={props.enterKeyHint}
          autoComplete={props.autoComplete}
          maxLength={props.maxLength && props.maxLength > 0 ? props.maxLength : undefined}
          defaultValue={initialValue}
          onChange={handleChange}
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onKeyDown={handleKeyDown}
        />
        {showClear && (
          <button type="button" className={css.inputClear} data-focus={focus + '-clear'} aria-label={'清空' + props.label} aria-disabled={actionBusy ? 'true' : undefined} data-action-locked={actionBusy || undefined} onClick={clearInput}>
            <ResourceIcon owner={page.owner} icon={clearIcon} size={16} />
          </button>
        )}
      </div>
      {props.description && (
        <span id={descriptionId} className={css.fieldDescription}>
          {props.description}
        </span>
      )}
    </div>
  )
}

const noticeIcons: Readonly<Record<'info' | 'success' | 'warning' | 'error', IconReference>> = {
  info: {kind: 'host', id: 'info'},
  success: {kind: 'host', id: 'circle-check'},
  warning: {kind: 'host', id: 'triangle-alert'},
  error: {kind: 'host', id: 'circle-alert'}
}
type Target = {page: StandardPage; id: number}
type ButtonVariant = NonNullable<PropsOf<'Button'>['variant']>
function buttonVariant(props: PropsOf<'Button'>): ButtonVariant {
  if (props.variant) return props.variant
  if (props.tone === 'secondary') return 'ghost'
  if (props.tone === 'primary') return 'primary'
  if (props.tone === 'danger') return 'danger'
  return 'default'
}
function buttonVariantClass(variant: ButtonVariant) {
  if (variant === 'primary') return 'ui-btn ui-btn-primary'
  if (variant === 'secondary') return 'ui-btn ui-btn-secondary'
  if (variant === 'ghost') return 'ui-btn ui-btn-ghost'
  if (variant === 'danger') return 'ui-btn ui-btn-danger'
  return 'ui-btn'
}
function desktopDoublePress(event: {nativeEvent: MouseEvent}) {
  const pointerType = (event.nativeEvent as MouseEvent & {pointerType?: string}).pointerType
  if (pointerType === 'touch') return false
  try {
    return !(typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  } catch {
    return true
  }
}
function StandardMenu({page, id, focus, props, locked, busy}: Readonly<{page: StandardPage; id: number; focus: string; props: PropsOf<'Menu'>; locked: boolean; busy: boolean}>) {
  const trigger = props.trigger
  const hasTriggerLabel = Boolean(trigger?.label) && !trigger?.iconOnly
  const triggerText = hasTriggerLabel ? trigger?.label : undefined
  const triggerIcon = trigger?.icon ? <ResourceIcon owner={page.owner} icon={trigger.icon} size={18} /> : undefined
  return (
    <ActionMenu
      label={props.label}
      sheet
      heading={props.title}
      description={props.description}
      triggerText={triggerText}
      triggerFocus={focus}
      triggerClassName={`standard-menu-trigger ${css.menuTrigger}`}
      icon={triggerIcon}
      disabled={locked}
      triggerAttributes={{'aria-disabled': locked ? 'true' : undefined, 'aria-busy': busy ? 'true' : undefined, 'data-busy': busy ? 'true' : undefined, 'data-action-locked': locked ? 'true' : undefined}}
    >
      {close =>
        props.items.map((item, index) => {
          const descriptionId = item.description ? `${page.id}-menu-${id}-item-${index}-desc` : undefined
          const labelId = item.description ? `${page.id}-menu-${id}-item-${index}-label` : undefined
          return (
            <button
              type="button"
              key={item.id}
              role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
              aria-checked={item.checked === undefined ? undefined : item.checked}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              className={`action-menu-item ${css.menuItem}` + (item.tone === 'danger' ? ' action-menu-item-danger' : '')}
              data-tone={item.tone}
              data-focus={focus + '-' + item.id}
              disabled={item.disabled}
              aria-disabled={locked ? 'true' : undefined}
              data-action-locked={locked || undefined}
              onClick={() => {
                if (locked) return
                close()
                void page.event(id, 'select', item.id)
              }}
            >
              {item.icon && (
                <span className="action-menu-item-icon" aria-hidden="true">
                  <ResourceIcon owner={page.owner} icon={item.icon} size={18} />
                </span>
              )}
              <span className="action-menu-item-body">
                <span id={labelId} className="action-menu-item-label">
                  {item.label}
                </span>
                {item.description && (
                  <span id={descriptionId} className="action-menu-item-description">
                    {item.description}
                  </span>
                )}
              </span>
              {item.checked && (
                <span className="action-menu-item-check" aria-hidden="true">
                  <ResourceIcon owner={page.owner} icon={{kind: 'host', id: 'check'}} size={16} />
                </span>
              )}
            </button>
          )
        })
      }
    </ActionMenu>
  )
}
function wrapMode(wrap: boolean | undefined) {
  if (wrap === undefined) return undefined
  return wrap ? 'wrap' : 'nowrap'
}
function StackView({props, children, className}: Readonly<{props: PropsOf<'Stack'>; children: ReactNode; className?: string}>) {
  return (
    <div className={className ? css.stack + ' ' + className : css.stack} data-direction={props.direction} data-gap={props.gap} data-padding={props.padding} data-align={props.align} data-justify={props.justify} data-wrap={wrapMode(props.wrap)} data-grow={props.grow || undefined}>
      {children}
    </div>
  )
}
function DividerView({orientation}: Readonly<{orientation: PropsOf<'Divider'>['orientation']}>) {
  const resolved = orientation ?? 'horizontal'
  return <div role="separator" aria-orientation={resolved} className={css.divider} data-orientation={resolved} />
}
function surfaceMaterial(variant: string) {
  return variant === 'card' || variant === 'group' || variant === 'featured'
}
function surfacePadding(padding: PropsOf<'Surface'>['padding'], variant: string) {
  if (padding !== undefined) return padding
  if (variant === 'plain') return undefined
  return 'medium'
}
function SurfaceView({props, children}: Readonly<{props: PropsOf<'Surface'>; children: ReactNode}>) {
  const variant = props.variant ?? 'plain'
  const material = surfaceMaterial(variant)
  return (
    <div className={css.surface} data-variant={variant} data-padding={surfacePadding(props.padding, variant)} data-material-role={material ? 'surface' : undefined} data-surface={material ? variant : undefined}>
      {children}
    </div>
  )
}
function NoticeView({page, props, nodes}: Readonly<{page: StandardPage; props: PropsOf<'Notice'>; nodes: readonly number[]}>) {
  const icon = props.icon ?? noticeIcons[props.tone]
  return (
    <div className={css.notice} data-tone={props.tone}>
      <div className={css.noticeStatus} role="status">
        <span className={css.noticeIcon} aria-hidden="true">
          <ResourceIcon owner={page.owner} icon={icon} size={18} />
        </span>
        <div className={css.noticeBody}>
          {props.title && <strong className={css.noticeTitle}>{props.title}</strong>}
          {props.message && <p className={css.noticeMessage}>{props.message}</p>}
        </div>
      </div>
      {nodes.length > 0 && (
        <div className={css.noticeContent}>
          {nodes.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )}
    </div>
  )
}
function BadgeView({page, props}: Readonly<{page: StandardPage; props: PropsOf<'Badge'>}>) {
  return (
    <span className={css.badge} data-tone={props.tone ?? 'neutral'} data-variant={props.variant ?? 'soft'}>
      {props.icon && (
        <span className={css.badgeIcon} aria-hidden="true">
          <ResourceIcon owner={page.owner} icon={props.icon} size={14} />
        </span>
      )}
      <span className={css.badgeLabel}>{props.label}</span>
    </span>
  )
}
function iconPixelSize(size: PropsOf<'Icon'>['size']) {
  if (size === 'small') return 16
  if (size === 'large') return 24
  return 20
}
function IconView({page, props}: Readonly<{page: StandardPage; props: PropsOf<'Icon'>}>) {
  const labeled = Boolean(props.label)
  return (
    <span className={css.icon} data-tone={props.tone} data-size={props.size ?? 'medium'} role={labeled ? 'img' : undefined} aria-label={props.label} aria-hidden={labeled ? undefined : true}>
      <ResourceIcon owner={page.owner} icon={props.icon} size={iconPixelSize(props.size)} />
    </span>
  )
}
function emitPageEvent(page: StandardPage, id: number, event: string, data?: unknown) {
  void page.event(id, event, data)
}
function emitPageInput(page: StandardPage, id: number, value: string) {
  return typeof page.input === 'function' ? page.input(id, value) : page.event(id, 'input', value)
}
const iconButtonToneClasses = {default: 'ui-btn', ghost: 'ui-btn ui-btn-ghost', danger: 'ui-btn ui-btn-danger'} as const
function ButtonView({page, id, focus, props, action}: Readonly<{page: StandardPage; id: number; focus: string; props: PropsOf<'Button'>; action: StandardActionSnapshot}>) {
  const variant = buttonVariant(props)
  const triggerBusy = action.busy && action.triggerNode === id
  const locked = action.busy && !triggerBusy
  const busy = Boolean(props.busy) || triggerBusy
  const cancel = action.cancel?.node === id && (props as {cancellable?: boolean}).cancellable === true ? action.cancel : undefined
  return (
    <>
      <button
        type="button"
        data-material-role={props.variant !== undefined || variant === 'ghost' ? 'control' : undefined}
        className={`${css.button} ${buttonVariantClass(variant)}`}
        data-variant={variant}
        data-size={props.size ?? 'default'}
        data-full={props.full || undefined}
        data-busy={busy || undefined}
        data-focus={focus}
        data-tone={props.variant === undefined ? props.tone : undefined}
        data-action-locked={locked || undefined}
        aria-label={props.accessibleLabel}
        aria-busy={busy || undefined}
        aria-disabled={busy || locked ? 'true' : undefined}
        disabled={props.disabled}
        onClick={() => {
          if (props.disabled || busy || locked) return
          emitPageEvent(page, id, 'press')
        }}
      >
        {busy ? (
          <span className={css.spinner} aria-hidden="true" />
        ) : (
          props.icon && (
            <span className={css.buttonIcon} aria-hidden="true">
              <ResourceIcon owner={page.owner} icon={props.icon} />
            </span>
          )
        )}
        <span className={css.buttonLabel}>{props.label}</span>
      </button>
      {cancel && <CancelButton page={page} node={id} focus={focus} token={cancel.token} label={cancel.label} triggerName={triggerAccessibleName('Button', props)} phase={cancel.phase} />}
    </>
  )
}
function IconButtonView({page, id, focus, props, action}: Readonly<{page: StandardPage; id: number; focus: string; props: PropsOf<'IconButton'>; action: StandardActionSnapshot}>) {
  const tone = props.tone ?? 'default'
  const triggerBusy = action.busy && action.triggerNode === id
  const locked = action.busy && !triggerBusy
  const busy = Boolean(props.busy) || triggerBusy
  const cancel = action.cancel?.node === id && (props as {cancellable?: boolean}).cancellable === true ? action.cancel : undefined
  return (
    <>
      <button
        type="button"
        data-material-role="control"
        className={`${css.button} ${css.iconButton} ${iconButtonToneClasses[tone]}`}
        data-variant={tone}
        data-size={props.size ?? 'default'}
        data-busy={busy || undefined}
        data-focus={focus}
        data-tone={tone === 'default' ? undefined : tone}
        data-action-locked={locked || undefined}
        aria-label={props.label}
        title={props.label}
        aria-busy={busy || undefined}
        aria-disabled={busy || locked ? 'true' : undefined}
        disabled={props.disabled}
        onClick={() => {
          if (props.disabled || busy || locked) return
          emitPageEvent(page, id, 'press')
        }}
      >
        {busy ? (
          <span className={css.spinner} aria-hidden="true" />
        ) : (
          <span className={css.buttonIcon} aria-hidden="true">
            <ResourceIcon owner={page.owner} icon={props.icon} size={props.size === 'compact' ? 16 : 18} />
          </span>
        )}
      </button>
      {cancel && <CancelButton page={page} node={id} focus={focus} token={cancel.token} label={cancel.label} triggerName={triggerAccessibleName('IconButton', props)} phase={cancel.phase} />}
    </>
  )
}
function PressableView({page, id, focus, props, nodes, action}: Readonly<{page: StandardPage; id: number; focus: string; props: PropsOf<'Pressable'>; nodes: readonly number[]; action: StandardActionSnapshot}>) {
  const locked = action.busy
  const triggerBusy = action.busy && action.triggerNode === id
  return (
    <div
      className={css.pressable}
      role="button"
      tabIndex={props.disabled ? -1 : 0}
      aria-label={props.label}
      aria-disabled={props.disabled || locked ? 'true' : undefined}
      aria-busy={triggerBusy || undefined}
      aria-current={props.current ? 'true' : undefined}
      data-disabled={props.disabled || undefined}
      data-busy={triggerBusy || undefined}
      data-action-locked={locked || undefined}
      data-current={props.current || undefined}
      data-focus={focus}
      data-material-role="row"
      onClick={() => {
        if (!props.disabled && !locked) emitPageEvent(page, id, 'press')
      }}
      onKeyDown={event => {
        if (props.disabled || locked || event.repeat || event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        emitPageEvent(page, id, 'press')
      }}
      onDoubleClick={event => {
        if (props.disabled || locked || !desktopDoublePress(event)) return
        emitPageEvent(page, id, 'doublePress')
      }}
    >
      {nodes.map(node => (
        <NodeView key={node} page={page} id={node} />
      ))}
    </div>
  )
}
function StatusView({page, id, focus, props, retry, refresh, action}: Readonly<{page: StandardPage; id: number; focus: string; props: PropsOf<'Status'>; retry: boolean; refresh: boolean; action: StandardActionSnapshot}>) {
  const loading = props.state === 'loading'
  const ownBusy = Boolean(props.busy || loading)
  const triggerBusy = action.busy && action.triggerNode === id
  const locked = action.busy
  const busy = ownBusy || triggerBusy
  if (loading && props.message === undefined && !props.busy && props.role === undefined) return <Skeleton variant={page.declaration.skeleton} />
  const role = props.role ?? (props.state === 'error' ? 'alert' : 'status')
  const message = props.message ?? ''
  const fallbackLabel = loading && !message ? '加载中' : undefined
  const controlDisabled = ownBusy || locked
  // Keep one persistent live region per Status node. Keyed children and stable
  // wrappers prevent re-renders and busy toggles with unchanged message/role
  // from clearing or recreating the text node, so identical announcements are
  // not emitted twice. Only committed role/message changes reach the region.
  return (
    <div className={css.status} data-state={props.state} data-busy={busy || undefined}>
      <div role={role} className={css.statusMessage} aria-live={role === 'alert' ? 'assertive' : 'polite'} aria-atomic="true" aria-busy={busy || undefined} aria-label={fallbackLabel}>
        {busy ? <span key="spinner" className={css.spinner} aria-hidden="true" /> : null}
        {message ? (
          <span key="message" className={css.statusText}>
            {message}
          </span>
        ) : null}
      </div>
      {retry && (
        <button type="button" data-focus={focus} className="ui-btn" disabled={ownBusy || undefined} aria-disabled={controlDisabled ? 'true' : undefined} aria-busy={triggerBusy || undefined} data-action-locked={locked && !ownBusy ? true : undefined} onClick={() => !controlDisabled && emitPageEvent(page, id, 'retry')}>
          重试
        </button>
      )}
      {refresh && (
        <button
          type="button"
          data-focus={focus + '-refresh'}
          className="ui-btn"
          disabled={ownBusy || undefined}
          aria-disabled={controlDisabled ? 'true' : undefined}
          aria-busy={triggerBusy || undefined}
          data-action-locked={locked && !ownBusy ? true : undefined}
          onClick={() => !controlDisabled && emitPageEvent(page, id, 'refresh')}
        >
          刷新
        </button>
      )}
    </div>
  )
}
function ProgressView({page, id, props}: Readonly<{page: StandardPage; id: number; props: PropsOf<'Progress'>}>) {
  const state = props.state ?? (props.completed !== undefined ? 'determinate' : 'indeterminate')
  const counted = props.completed !== undefined && props.total !== undefined
  const total = counted ? props.total : undefined
  const completed = counted ? Math.min(Math.max(props.completed as number, 0), total as number) : undefined
  const ratio = counted && (total as number) > 0 ? (completed as number) / (total as number) : undefined
  const determinate = state === 'determinate' || (state === 'idle' && counted)
  const labelId = props.label ? `${page.id}-progress-${id}-label` : undefined
  const messageId = props.message ? `${page.id}-progress-${id}-message` : undefined
  return (
    <div className={css.progress} data-state={state}>
      {props.label && (
        <span id={labelId} className={css.progressLabel}>
          {props.label}
        </span>
      )}
      <div
        role="progressbar"
        className={css.progressTrack}
        aria-labelledby={labelId}
        aria-label={labelId ? undefined : '进度'}
        aria-describedby={messageId}
        aria-valuemin={determinate ? 0 : undefined}
        aria-valuemax={determinate ? total : undefined}
        aria-valuenow={determinate ? completed : undefined}
        aria-valuetext={determinate ? `${completed} / ${total}` : undefined}
        aria-busy={state === 'indeterminate' || undefined}
      >
        <span className={css.progressFill} style={ratio === undefined ? undefined : ({'--standard-progress': String(ratio)} as CSSProperties)} />
      </div>
      {props.message && (
        <span id={messageId} className={css.progressMessage}>
          {props.message}
        </span>
      )}
    </div>
  )
}
function Frame({page, id, persistent = false}: Readonly<Target & {persistent?: boolean}>) {
  const tree = page.runtime.tree
  const action = useActionSnapshot(page)
  const row = useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  const value = tree.model(id)
  if (!row || !value) return null
  const emit = (event: string, data?: unknown) => void page.event(id, event, data)
  const focus = 'standard-' + id
  switch (value.component) {
    case 'Dialog':
    case 'DialogFooter':
      return null
    case 'Stack':
      return (
        <StackView props={value.props}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </StackView>
      )
    case 'Grid': {
      const min = 'minColumnWidth' in value.props ? value.props.minColumnWidth : undefined
      const columns = 'columns' in value.props ? value.props.columns : undefined
      return (
        <div className={css.grid} data-gap={value.props.gap} data-align={value.props.align} data-min-column={min} style={(min ? {'--min-column': `${min}px`} : {'--columns': columns}) as unknown as CSSProperties}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </div>
      )
    }
    case 'Text':
      return <ExpandableText {...value.props} focus={focus} />
    case 'Divider':
      return <DividerView orientation={value.props.orientation} />
    case 'Surface':
      return (
        <SurfaceView props={value.props}>
          {row.children.map(node => (
            <NodeView key={node} page={page} id={node} />
          ))}
        </SurfaceView>
      )
    case 'Notice':
      return <NoticeView page={page} props={value.props} nodes={row.children} />
    case 'Badge':
      return <BadgeView page={page} props={value.props} />
    case 'Icon':
      return <IconView page={page} props={value.props} />
    case 'Button':
      return <ButtonView page={page} id={id} focus={focus} props={value.props} action={action} />
    case 'IconButton':
      return <IconButtonView page={page} id={id} focus={focus} props={value.props} action={action} />
    case 'Pressable':
      return <PressableView page={page} id={id} focus={focus} props={value.props} nodes={row.children} action={action} />
    case 'Input':
      return <StandardInput page={page} id={id} focus={focus} props={value.props} actionBusy={action.busy} />
    case 'Tabs': {
      const locked = action.busy
      const triggerBusy = action.busy && action.triggerNode === id
      return (
        <div
          role="group"
          className={css.tabs}
          data-material-role={persistent ? undefined : 'surface'}
          data-surface={persistent ? undefined : 'group'}
          data-compact={value.props.items.every(item => Array.from(item.label).length <= 2) || undefined}
          data-busy={triggerBusy || undefined}
          aria-busy={triggerBusy || undefined}
        >
          {value.props.items.map(item => (
            <button
              type="button"
              data-material-role={persistent ? undefined : 'control'}
              key={item.id}
              data-focus={focus + '-' + item.id}
              className="ui-btn ui-btn-ghost"
              aria-pressed={value.props.selected === item.id}
              aria-disabled={locked ? 'true' : undefined}
              data-action-locked={locked || undefined}
              onClick={() => !locked && emit('change', item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )
    }
    case 'Artwork':
      return (
        <span className={css.media} data-shape={value.props.shape} role="img" aria-label={value.props.label}>
          <Artwork className={css.cover} resource={page.session.artworkRequest(value.props.artwork, {kind: 'page', id: page.id})} />
        </span>
      )
    case 'TrackList':
    case 'TrackRow':
    case 'VideoPicker':
      return <ContentList key={value.props.snapshot} page={page} id={id} model={value} />
    case 'Menu':
      return <StandardMenu page={page} id={id} focus={focus} props={value.props} locked={action.busy} busy={action.busy && action.triggerNode === id} />
    case 'Skeleton':
      return <Skeleton variant={value.props.variant} rows={value.props.rows} />
    case 'Status':
      return <StatusView page={page} id={id} focus={focus} props={value.props} retry={Boolean(row.actions.retry)} refresh={Boolean(row.actions.refresh)} action={action} />
    case 'Progress':
      return <ProgressView page={page} id={id} props={value.props} />
  }
}
const NodeView = memo(Frame)
function Skeleton({variant, rows}: Readonly<{variant?: string; rows?: number}>) {
  if (!rows && variant !== 'grid') return <ListSkeleton label="加载中" immediate wide={variant === 'detail'} />
  return (
    <div className={css.skeleton} data-variant={variant} role="status" aria-label="加载中">
      {Array.from({length: rows ?? 6}, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}

type StackProps = PropsOf<'Stack'>
type StandardShell =
  | {mode: 'plain'}
  | {mode: 'persistent'; lead: number[]; body: number[]}
  | {mode: 'sticky'; before: number[]; lead: number[]; body: number[]}
  | {mode: 'stack-persistent'; props: StackProps; lead: number[]; body: number[]}
  | {mode: 'stack-sticky'; props: StackProps; before: number[]; lead: number[]; body: number[]}

// Toolbar rows contain only interactive chrome or decorative controls. Content
// rows (artwork, copy, badges, text actions) stay in the scrolling body.
function isChromeControl(tree: StandardPage['runtime']['tree'], id: number, depth = 0): boolean {
  if (depth > 4) return false
  const model = tree.model(id)
  if (!model) return false
  if (model.component === 'Tabs' || model.component === 'Input' || model.component === 'Button' || model.component === 'IconButton' || model.component === 'Menu' || model.component === 'Icon' || model.component === 'Divider') return true
  if (model.component !== 'Stack') return false
  const row = tree.row(id)
  if (!row || !row.children.length) return false
  return row.children.every(child => isChromeControl(tree, child, depth + 1))
}

function isChromeNode(tree: StandardPage['runtime']['tree'], id: number) {
  const model = tree.model(id)
  if (!model) return false
  if (model.component === 'Tabs' || model.component === 'Input') return true
  if (model.component !== 'Stack' || model.props.direction !== 'row') return false
  const row = tree.row(id)
  if (!row || !row.children.length) return false
  return row.children.every(child => isChromeControl(tree, child, 1))
}

function containsChromeControl(tree: StandardPage['runtime']['tree'], id: number, depth = 0): boolean {
  if (depth > 4) return false
  const model = tree.model(id)
  if (!model) return false
  if (model.component === 'Tabs' || model.component === 'Input') return true
  if (model.component !== 'Stack') return false
  return Boolean(tree.row(id)?.children.some(child => containsChromeControl(tree, child, depth + 1)))
}

function chromeSequence(tree: StandardPage['runtime']['tree'], nodes: readonly number[]) {
  let start = 0
  while (start < nodes.length && !isChromeNode(tree, nodes[start])) start++
  if (start >= nodes.length) return undefined
  let count = 0
  while (start + count < nodes.length && isChromeNode(tree, nodes[start + count])) count++
  if (!count || start + count >= nodes.length) return undefined
  if (!nodes.slice(start, start + count).some(id => containsChromeControl(tree, id))) return undefined
  return {start, count}
}

function standardShell(tree: StandardPage['runtime']['tree'], roots: readonly number[], detail: boolean): StandardShell {
  if (detail) return {mode: 'plain'}
  if (roots.length === 1) {
    const model = tree.model(roots[0])
    const row = tree.row(roots[0])
    if (model?.component === 'Stack' && model.props.direction !== 'row' && row && row.children.length > 1) {
      const sequence = chromeSequence(tree, row.children)
      if (sequence) {
        const lead = row.children.slice(sequence.start, sequence.start + sequence.count)
        if (sequence.start === 0) return {mode: 'stack-persistent', props: model.props, lead, body: row.children.slice(sequence.count)}
        return {mode: 'stack-sticky', props: model.props, lead, before: row.children.slice(0, sequence.start), body: row.children.slice(sequence.start + sequence.count)}
      }
    }
  }
  const sequence = chromeSequence(tree, roots)
  if (!sequence) return {mode: 'plain'}
  const lead = roots.slice(sequence.start, sequence.start + sequence.count)
  if (sequence.start === 0) return {mode: 'persistent', lead, body: roots.slice(sequence.count)}
  return {mode: 'sticky', before: roots.slice(0, sequence.start), lead, body: roots.slice(sequence.start + sequence.count)}
}
function shellSignature(shell: StandardShell) {
  switch (shell.mode) {
    case 'plain':
      return 'plain'
    case 'persistent':
      return 'persistent:' + shell.lead.join(',') + ':' + shell.body.join(',')
    case 'sticky':
      return 'sticky:' + shell.before.join(',') + ':' + shell.lead.join(',') + ':' + shell.body.join(',')
    case 'stack-persistent':
      return 'stack-persistent:' + JSON.stringify(shell.props) + ':' + shell.lead.join(',') + ':' + shell.body.join(',')
    case 'stack-sticky':
      return 'stack-sticky:' + JSON.stringify(shell.props) + ':' + shell.before.join(',') + ':' + shell.lead.join(',') + ':' + shell.body.join(',')
  }
}

function StandardBody({
  page,
  shell,
  roots,
  route,
  loading,
  error,
  active,
  directory,
  nodes,
  stickyHeader,
  stackBodyProps
}: {
  readonly page: StandardPage
  readonly shell: StandardShell
  readonly roots: readonly number[]
  readonly route: number
  readonly loading: boolean
  readonly error: boolean
  readonly active: boolean
  readonly directory: ReactNode
  readonly nodes: (ids: readonly number[]) => ReactNode
  readonly stickyHeader: (afterHeader: boolean, nested?: boolean) => ReactNode
  readonly stackBodyProps: (props: StackProps) => StackProps
}) {
  let chrome: ReactNode
  switch (shell.mode) {
    case 'sticky':
      chrome = (
        <>
          {nodes(shell.before)}
          {stickyHeader(true)}
          {nodes(shell.body)}
        </>
      )
      break
    case 'stack-sticky':
      chrome = (
        <StackView key={route + '-stack'} props={shell.props}>
          {nodes(shell.before)}
          {stickyHeader(true, true)}
          {nodes(shell.body)}
        </StackView>
      )
      break
    case 'persistent':
      chrome = <>{nodes(shell.body)}</>
      break
    case 'stack-persistent':
      chrome = (
        <StackView key={route + '-stack-body'} props={stackBodyProps(shell.props)}>
          {nodes(shell.body)}
        </StackView>
      )
      break
    default:
      chrome = <>{nodes(roots)}</>
  }
  return (
    <>
      {loading && <Skeleton variant={page.declaration.skeleton} />}
      {error && (
        <div className={css.status} role="alert">
          页面更新失败
          <button type="button" className="ui-btn" data-focus="standard-retry" onClick={() => void page.retry()}>
            重试
          </button>
        </div>
      )}
      {directory}
      {chrome}
      {active && !loading && (roots.length > 0 || 'directory' in page.declaration) && <ListBackToTop />}
    </>
  )
}

function PageSearch({page, id, slot}: Readonly<{page: StandardPage; id: number; slot?: HTMLElement | null}>) {
  const tree = page.runtime.tree
  useSyncExternalStore(
    useCallback(fn => tree.subscribe(id, fn), [tree, id]),
    () => tree.row(id)
  )
  const model = tree.model(id)
  const props = model?.component === 'Input' ? model.props : undefined
  const action = useActionSnapshot(page)
  const locked = action.busy
  const [open, setOpen] = useState(Boolean(props?.value))
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const restore = useRef(false)
  const submitted = useRef(false)
  const isOpen = open && Boolean(props)
  useLayoutEffect(() => {
    if (!slot) return
    if (isOpen) slot.setAttribute('data-search-open', '')
    else slot.removeAttribute('data-search-open')
    return () => slot.removeAttribute('data-search-open')
  }, [slot, isOpen])
  useLayoutEffect(() => {
    if (open && restore.current) input.current?.focus()
    if (!open && restore.current) trigger.current?.focus()
    restore.current = false
  }, [open])
  if (!props) return null
  const cancel = () => {
    if (locked) return
    restore.current = true
    setOpen(false)
    if (submitted.current || props.value) void page.event(id, 'submit', '')
    submitted.current = false
  }
  const content = (
    <div className={css.pageSearch} data-open={open}>
      <button
        type="button"
        hidden={open}
        className="ui-btn ui-btn-ghost"
        aria-label={props.label}
        aria-expanded={open}
        data-focus="page-search-open"
        onClick={() => {
          restore.current = true
          setOpen(true)
        }}
        ref={trigger}
      >
        <ResourceIcon owner={page.owner} icon={{kind: 'host', id: 'search'}} size={19} />
      </button>
      {open && (
        <form
          role="search"
          onSubmit={event => {
            event.preventDefault()
            if (locked) return
            submitted.current = true
            void page.event(id, 'submit', input.current?.value ?? '')
          }}
        >
          <input
            onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                cancel()
              }
            }}
            className={css.input}
            type="search"
            data-focus="page-search-input"
            ref={input}
            aria-label={props.label}
            placeholder={props.placeholder}
            defaultValue={props.value}
            maxLength={props.maxLength ?? 4096}
            enterKeyHint="search"
          />
          <button type="submit" className="ui-btn ui-btn-ghost" data-focus="page-search-submit" aria-label="搜索" aria-disabled={locked ? 'true' : undefined} data-action-locked={locked || undefined}>
            <ResourceIcon owner={page.owner} icon={{kind: 'host', id: 'search'}} size={19} />
          </button>
          <button type="button" className="ui-btn ui-btn-ghost" data-focus="page-search-close" aria-label="取消搜索" aria-disabled={locked ? 'true' : undefined} data-action-locked={locked || undefined} onClick={cancel}>
            取消
          </button>
        </form>
      )}
    </div>
  )
  return slot ? createPortal(content, slot) : content
}

function leadingSearch(tree: StandardPage['runtime']['tree'], id: number) {
  const node = tree.model(id)
  const actions = tree.row(id)?.actions
  return node?.component === 'Input' &&
    node.props.enterKeyHint === 'search' &&
    !node.props.disabled &&
    !node.props.description &&
    !node.props.labelPosition &&
    !node.props.invalid &&
    !node.props.autofocus &&
    !node.props.leadingIcon &&
    !node.props.clearable &&
    node.props.resetKey === undefined &&
    !node.props.draftOwner &&
    !node.props.inputMode &&
    !node.props.autoComplete &&
    actions?.submit &&
    !actions.input
    ? id
    : undefined
}

export function StandardView({page, active = true, searchSlot}: Readonly<{page: StandardPage; active?: boolean; searchSlot?: HTMLElement | null}>) {
  const tree = page.runtime.tree
  const {loading, error, route, exited} = page.status()
  const action = useActionSnapshot(page)
  const pageHost = useRef<HTMLDivElement>(null)
  const lastCancel = useRef<{token: string; node: number} | undefined>(undefined)
  const scrollHost = useRef<HTMLDivElement | null>(null)
  const [, setExitRevision] = useState(0)
  const stickyRef = useRef<HTMLDivElement>(null)
  const roots = useSyncExternalStore(
    useCallback(fn => tree.subscribe(0, fn), [tree]),
    () => tree.roots
  )
  const nested = page.hasParent
  // The header can change via a descendant patch with an unchanged root list.
  const detail = useSyncExternalStore(
    useCallback(fn => (nested ? tree.subscribe('commit', fn) : () => {}), [tree, nested]),
    () => isDetailHeader(tree, nested)
  )
  // A page-level overlay must not change the scroll shell or remount its list.
  const searchId = useSyncExternalStore(
    useCallback(fn => tree.subscribe('commit', fn), [tree]),
    () => (roots.length > 1 ? leadingSearch(tree, roots[0]) : undefined)
  )
  const bodyRoots = roots.filter(id => id !== searchId && tree.model(id)?.component !== 'Dialog')
  const subscribeStructure = useCallback((fn: () => void) => tree.subscribe('commit', fn), [tree])
  // Descendant patches can change a wrapper Stack's children without changing
  // the root list. Track only a compact structural signature.
  useSyncExternalStore(subscribeStructure, () => shellSignature(standardShell(tree, bodyRoots, detail)) + '\0' + page.declaration.title)
  const shell = standardShell(tree, bodyRoots, detail)
  const stickyMode = shell.mode === 'sticky' || shell.mode === 'stack-sticky'
  useStickyState(stickyRef, active && stickyMode, route + ':' + shell.mode)
  const autofocusApplied = useRef(false)
  const hidden = page.visible === false
  const dialogId = roots.find(id => tree.model(id)?.component === 'Dialog')
  const restoreAllowed = useRef(false)
  useLayoutEffect(() => {
    restoreAllowed.current = active && !hidden
    return () => {
      restoreAllowed.current = false
    }
  }, [active, hidden])
  const renderNode = useCallback((id: number) => <NodeView page={page} id={id} />, [page])
  const exitPage = useCallback(() => {
    page.exit()
    setExitRevision(value => value + 1)
    if (useEmbeddedExtensionView.getState().current?.view === page.id) dismissEmbeddedView()
  }, [page])
  const fallbackFocus = useCallback(() => {
    if (page.visible === false) return null
    if (pageHost.current?.isConnected) return pageHost.current
    if (typeof document === 'undefined') return null
    return Array.from(document.querySelectorAll<HTMLElement>('[data-standard-page]')).find(element => element.dataset.standardPage === page.id) ?? null
  }, [page])
  const dialogOpen = active && !hidden && !exited && dialogId !== undefined
  const dialogWasOpen = useRef(false)
  useLayoutEffect(() => {
    const wasOpen = dialogWasOpen.current
    dialogWasOpen.current = dialogOpen
    if (!wasOpen || dialogOpen || !active || hidden) return
    const activeElement = document.activeElement as HTMLElement | null
    if (activeElement && activeElement !== document.body && activeElement !== document.documentElement && activeElement.isConnected) return
    const target = fallbackFocus()
    if (!target?.isConnected || target.closest('[inert]')) return
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
    target.focus({preventScroll: true})
  }, [active, dialogOpen, fallbackFocus, hidden])
  useLayoutEffect(() => {
    const previous = lastCancel.current
    const cancel = action.cancel
    if (cancel) {
      lastCancel.current = {token: cancel.token, node: cancel.node}
      return
    }
    if (!previous) return
    lastCancel.current = undefined
    const restoreFocus = page.consumeCancelFocus(previous.token)
    if (!restoreFocus || !active || hidden || typeof document === 'undefined') return
    const focusable = (element: HTMLElement | null | undefined): element is HTMLElement => {
      if (!element || !element.isConnected) return false
      if (element.hasAttribute('disabled') || (element as HTMLButtonElement).disabled) return false
      for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        if (node.hidden || node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false
        const owner = node.getAttribute('data-standard-page')
        if (owner !== null && owner !== page.id) return false
        if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') continue
        const style = window.getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') return false
      }
      return true
    }
    const selector = `[data-focus="standard-${previous.node}"]`
    const host = pageHost.current?.isConnected ? pageHost.current : Array.from(document.querySelectorAll<HTMLElement>('[data-standard-page]')).find(element => element.dataset.standardPage === page.id)
    const direct = host?.querySelector<HTMLElement>(selector)
    if (focusable(direct)) {
      direct.focus({preventScroll: true})
      return
    }
    const matches = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(focusable)
    if (matches.length) {
      matches[0].focus({preventScroll: true})
      return
    }
    const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"].standard-dialog')).find(focusable)
    if (!dialog) return
    const control = dialog.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex="0"]')
    if (focusable(control)) control.focus({preventScroll: true})
    else {
      if (!dialog.hasAttribute('tabindex')) dialog.tabIndex = -1
      dialog.focus({preventScroll: true})
    }
  }, [action.cancel, active, hidden, page])
  useLayoutEffect(() => {
    autofocusApplied.current = false
  }, [active, route])
  useLayoutEffect(() => {
    if (!active || loading || hidden) return
    const target = pageHost.current
    if (!target) return
    const attempt = () => {
      if (autofocusApplied.current || page.visible === false) return
      if (tree.roots.some(id => tree.model(id)?.component === 'Dialog')) {
        autofocusApplied.current = true
        return
      }
      if (focusPageAutofocus(target, tree)) autofocusApplied.current = true
    }
    attempt()
    return tree.subscribe('commit', attempt)
  }, [active, hidden, loading, page, roots, route, tree])
  const reportContent = useCallback(() => {
    if (!operationTimelineEnabled()) return
    const pluginId = page.owner?.manifest?.id
    observePageContent(page.id, pluginId)
    const target = pageHost.current
    const control = target?.querySelector('button:not([disabled]), input:not([disabled]), [role="button"]:not([aria-disabled="true"]), [data-material-role="control"]:not([aria-disabled="true"])')
    if (control && !control.closest('[aria-label="加载中"], [role="status"]')) observePageInteractive(page.id, pluginId)
  }, [page])
  useLayoutEffect(() => {
    if (loading || error) return
    if (!('directory' in page.declaration) && roots.length > 0) reportContent()
  }, [error, loading, page, reportContent, roots])
  useLayoutEffect(() => {
    const target = scrollHost.current
    if (!target || !active) return
    const memory = page.memory
    const anchor = memory.anchor ?? 0
    // Virtual rows mount a short measuring window first. Its initial height
    // can clamp a deep anchor, and its first scroll event must not erase it.
    target.scrollTop = anchor
    const remember = () => {
      memory.anchor = target.scrollTop
    }
    const attach = () => {
      target.scrollTop = anchor
      target.addEventListener('scroll', remember, {passive: true})
    }
    let cancelled = false
    if (anchor) void Promise.resolve().then(() => !cancelled && attach())
    else attach()
    return () => {
      cancelled = true
      target.removeEventListener('scroll', remember)
    }
  }, [active, page, loading, route, shell.mode])
  const nodes = (ids: readonly number[], persistent = false) => ids.map(id => <NodeView persistent={persistent} key={route + '-' + id} page={page} id={id} />)
  const stackBodyProps = (props: StackProps): StackProps => ({...props, padding: undefined})
  const stickyHeader = (afterHeader: boolean, nested = false) => (
    <div ref={stickyRef} className={'standard-sticky-header ' + css.stickyHeader} data-sticky-mode="sticky" data-after-header={afterHeader || undefined} data-nested={nested || undefined}>
      {shell.mode === 'sticky' || shell.mode === 'stack-sticky' ? nodes(shell.lead) : null}
    </div>
  )
  const directory = 'directory' in page.declaration && <ContentList page={page} id={0} model={{component: 'TrackList', props: {snapshot: page.declaration.directory, ranked: page.declaration.ranked}}} onContent={reportContent} />
  const content = <StandardBody page={page} shell={shell} roots={bodyRoots} route={route} loading={loading} error={error} active={active} directory={directory} nodes={nodes} stickyHeader={stickyHeader} stackBodyProps={stackBodyProps} />
  const persistentHeader = shell.mode === 'persistent' || shell.mode === 'stack-persistent'
  return (
    <div className={'stage-scroll ' + css.page} ref={pageHost} data-standard-page={page.id} data-material-role="canvas" data-detail-header={detail || undefined} data-chrome-mode={persistentHeader ? 'persistent' : undefined} data-busy={action.busy || undefined} aria-busy={loading || action.busy}>
      {active && !hidden && !exited && searchId !== undefined && <PageSearch page={page} id={searchId} slot={searchSlot} />}
      {shell.mode === 'persistent' && (
        <div className={'standard-sticky-header ' + css.persistentHeader} data-sticky-mode="persistent">
          {nodes(shell.lead, true)}
        </div>
      )}
      {shell.mode === 'stack-persistent' ? (
        <StackView props={shell.props} className={css.splitStack}>
          <div className={'standard-sticky-header ' + css.persistentHeader} data-sticky-mode="persistent">
            <StackView props={stackBodyProps(shell.props)}>{nodes(shell.lead, true)}</StackView>
          </div>
          <div className={'stage-scroll ' + css.standardScroll} ref={scrollHost} data-virtual-scroll="" aria-label={page.declaration.title}>
            {content}
          </div>
        </StackView>
      ) : (
        <div className={'stage-scroll ' + css.standardScroll} ref={scrollHost} data-virtual-scroll="" aria-label={page.declaration.title}>
          {content}
        </div>
      )}
      {active && !hidden && !exited && dialogId !== undefined && <StandardDialog key={dialogId} page={page} id={dialogId} active={active} locked={action.busy} renderNode={renderNode} fallbackFocus={fallbackFocus} restoreAllowed={restoreAllowed} onExit={exitPage} />}
    </div>
  )
}
export function StandardOutlet({current, searchSlot}: Readonly<{current?: string; searchSlot?: HTMLElement | null}>) {
  const pages = useStandardPages(state => state.pages)
  return pages.map(page => (
    <Activity key={page.id} mode={page.id === current ? 'visible' : 'hidden'}>
      <StandardView page={page} searchSlot={searchSlot} active={page.id === current} />
    </Activity>
  ))
}

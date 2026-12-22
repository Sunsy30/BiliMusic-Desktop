import {useEffect, useRef, useState} from 'react'
import {Download, MoreHorizontal, Plus, RotateCcw, X} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {SharedDialog} from '../../shared/SharedDialog'
import {CompositionDiffPanel, CompositionParamsPanel} from './CompositionPanels'
import type {Scope} from './compositionEditorData'
import type {CompositionDiffItem, DeclaredParam} from './compositionEditorData'
import type {VisualLayoutValue} from '../visual/index'

export type CompositionOption = {readonly value: string; readonly label: string}

const PRESET_FOCUS_INSET = 6

function revealPresetFocus(button: HTMLButtonElement) {
  button.scrollIntoView?.({block: 'nearest', inline: 'nearest'})
  const track = button.closest<HTMLElement>('.composition-preset-track')
  if (!track) return
  const trackRect = track.getBoundingClientRect()
  const buttonRect = button.getBoundingClientRect()
  if (trackRect.width <= 0 || buttonRect.width <= 0) return
  // Leave room inside the scrollport for the 2px focus outline and its 2px offset.
  const inset = Math.min(PRESET_FOCUS_INSET, trackRect.width / 4)
  const left = trackRect.left + inset
  const right = trackRect.right - inset
  if (buttonRect.left < left) track.scrollLeft -= left - buttonRect.left
  else if (buttonRect.right > right) track.scrollLeft += buttonRect.right - right
}

export function CompositionPresetBar({
  value,
  installed,
  disabled,
  onDefault,
  onMine,
  onSelect
}: Readonly<{
  value: string
  installed: readonly CompositionOption[]
  disabled: boolean
  onDefault: () => void
  onMine: () => void
  onSelect: (value: string) => void
}>) {
  const defaultActive = value === '__builtin'
  const mineActive = value === '__inherit'
  return (
    <section className="composition-presets" aria-label="搭配预设">
      <div className="composition-preset-track">
        <button type="button" className={`ui-btn ui-btn-ghost composition-preset${defaultActive ? ' selected' : ''}`} aria-pressed={defaultActive} disabled={disabled} data-focus="composition-preset-default" onFocus={event => revealPresetFocus(event.currentTarget)} onClick={onDefault}>
          <span>默认</span>
        </button>
        <button type="button" className={`ui-btn ui-btn-ghost composition-preset${mineActive ? ' selected' : ''}`} aria-pressed={mineActive} disabled={disabled} data-focus="composition-preset-mine" onFocus={event => revealPresetFocus(event.currentTarget)} onClick={onMine}>
          <span>我的搭配</span>
        </button>
        {installed.map((option, index) => {
          const active = value === option.value && !defaultActive && !mineActive
          return (
            <button
              key={option.value}
              type="button"
              className={`ui-btn ui-btn-ghost composition-preset${active ? ' selected' : ''}`}
              aria-pressed={active}
              disabled={disabled}
              title={option.label}
              data-focus={`composition-preset-${index}`}
              onFocus={event => revealPresetFocus(event.currentTarget)}
              onClick={() => onSelect(option.value)}
            >
              <span>{option.label}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function CompositionLyricsPanel({
  scalePercent,
  disabled,
  resetAvailable,
  onChange,
  onReset
}: Readonly<{
  scalePercent: number
  disabled: boolean
  resetAvailable: boolean
  onChange: (percent: number) => void
  onReset: () => void
}>) {
  const value = Math.max(100, Math.min(130, Math.round(scalePercent)))
  return (
    <div className="composition-lyrics">
      <div className="composition-field composition-lyric-scale">
        <div className="composition-field-head">
          <label htmlFor="composition-lyric-scale">歌词字号</label>
          <output htmlFor="composition-lyric-scale">{value}%</output>
        </div>
        <input id="composition-lyric-scale" type="range" min={100} max={130} step={5} value={value} disabled={disabled} aria-label="歌词字号" data-focus="composition-lyric-scale" onChange={event => onChange(Number(event.target.value))} />
      </div>
      <div className="composition-lyric-actions">
        <span>100%–130%</span>
        {(value !== 100 || resetAvailable) && (
          <button type="button" className="ui-btn ui-btn-ghost" disabled={disabled} aria-label="重置歌词字号" data-focus="composition-lyric-reset" onClick={onReset}>
            <RotateCcw size={14} aria-hidden="true" />
            重置
          </button>
        )}
      </div>
    </div>
  )
}

export function CompositionAdvancedPanel({
  previewDevice,
  onPreviewDeviceChange,
  deviceOptions,
  readOnlyPreview,
  scope,
  onScopeChange,
  scopeOptions,
  contextKey = '',
  params,
  paramsTitle,
  values,
  overridden,
  onChangeParam,
  onRestoreComposition,
  diffs,
  locked,
  onResetDefaults,
  onInheritDevice
}: Readonly<{
  previewDevice: string
  onPreviewDeviceChange: (value: string) => void
  deviceOptions: readonly CompositionOption[]
  readOnlyPreview: boolean
  scope: Scope
  onScopeChange: (value: Scope) => void
  scopeOptions: readonly CompositionOption[]
  contextKey?: string
  params: readonly DeclaredParam[]
  paramsTitle?: string
  values: Readonly<Record<string, VisualLayoutValue | undefined>>
  overridden: Readonly<Record<string, boolean>>
  onChangeParam: (param: DeclaredParam, value: VisualLayoutValue | null) => void
  onRestoreComposition?: () => void
  diffs: readonly CompositionDiffItem[]
  locked: boolean
  onResetDefaults: () => void
  onInheritDevice: () => void
}>) {
  return (
    <div className="composition-advanced">
      <div className="composition-advanced-grid">
        <div className="composition-field">
          <span>跨端只读预览</span>
          <Select label="选择预览设备" value={previewDevice} options={deviceOptions} onChange={onPreviewDeviceChange} data-focus="composition-preview-device" />
        </div>
        <div className="composition-field">
          <span>保存范围</span>
          <Select label="选择保存范围" value={scope} options={scopeOptions} disabled={locked} onChange={value => onScopeChange(value as Scope)} data-focus="composition-scope" />
        </div>
      </div>
      {readOnlyPreview && (
        <p className="composition-note" role="status">
          当前为只读预览，修改不会写入该设备。
        </p>
      )}
      {params.length > 0 && <CompositionParamsPanel params={params} title={paramsTitle} values={values} overridden={overridden} resetKey={`${contextKey}|${previewDevice}|${scope}|${readOnlyPreview ? '1' : '0'}`} onChange={onChangeParam} disabled={locked} onRestoreComposition={onRestoreComposition} />}
      <div className="composition-advanced-actions">
        <button type="button" className="ui-btn ui-btn-secondary" disabled={locked} aria-label="恢复默认内置搭配" data-focus="composition-reset-default" onClick={onResetDefaults}>
          <RotateCcw size={15} aria-hidden="true" />
          恢复默认
        </button>
        <button type="button" className="ui-btn ui-btn-ghost" disabled={locked} aria-label="清除本机覆盖并重新继承" data-focus="composition-inherit" onClick={onInheritDevice}>
          <RotateCcw size={15} aria-hidden="true" />
          重新继承
        </button>
      </div>
      <CompositionDiffPanel diffs={diffs} />
    </div>
  )
}

export function CompositionMoreMenu({
  disabled,
  canRedo,
  onRedo,
  onImport,
  onExport,
  onResetDefaults,
  onInheritDevice
}: Readonly<{
  disabled: boolean
  canRedo: boolean
  onRedo: () => void
  onImport: () => void
  onExport: () => void
  onResetDefaults: () => void
  onInheritDevice: () => void
}>) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = (restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus({preventScroll: true})
  }
  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      close(true)
    }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('keydown', keydown)
    }
  }, [open])
  const run = (action: () => void) => {
    close()
    trigger.current?.focus({preventScroll: true})
    action()
  }
  return (
    <div ref={root} className="composition-more">
      <button ref={trigger} type="button" className="ui-btn ui-btn-ghost composition-action composition-more-trigger" aria-label="更多搭配操作" aria-haspopup="menu" aria-expanded={open} data-focus="composition-more" onClick={() => setOpen(value => !value)}>
        <MoreHorizontal size={17} aria-hidden="true" />
        <span>更多</span>
      </button>
      {open && (
        <div className="composition-more-menu" role="menu" aria-label="更多搭配操作">
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled || !canRedo} aria-label="重做下一步搭配修改" data-focus="composition-more-redo" onClick={() => run(onRedo)}>
            <RotateCcw size={15} aria-hidden="true" />
            重做
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="导入搭配 JSON" data-focus="composition-more-import" onClick={() => run(onImport)}>
            <Plus size={15} aria-hidden="true" />
            导入搭配
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" aria-label="导出当前搭配 JSON" data-focus="composition-more-export" onClick={() => run(onExport)}>
            <Download size={15} aria-hidden="true" />
            导出搭配
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="恢复默认内置搭配" data-focus="composition-more-reset" onClick={() => run(onResetDefaults)}>
            <RotateCcw size={15} aria-hidden="true" />
            恢复默认
          </button>
          <button type="button" className="ui-btn ui-btn-ghost composition-more-item" role="menuitem" disabled={disabled} aria-label="清除本机覆盖并重新继承" data-focus="composition-more-inherit" onClick={() => run(onInheritDevice)}>
            <RotateCcw size={15} aria-hidden="true" />
            重新继承
          </button>
        </div>
      )}
    </div>
  )
}

export function CompositionExitConfirm({count, onStay, onDiscard}: Readonly<{count: number; onStay: () => void; onDiscard: () => void}>) {
  return (
    <SharedDialog trusted title="放弃未保存的修改？" className="composition-confirm-dialog" mobileSheet onClose={onStay}>
      <div className="composition-confirm">
        <p>当前有 {count} 项搭配修改还没有应用，退出后会丢失。</p>
        <div className="composition-confirm-actions">
          <button type="button" className="ui-btn ui-btn-secondary" data-focus="composition-exit-stay" onClick={onStay}>
            继续编辑
          </button>
          <button type="button" className="ui-btn ui-btn-danger" data-focus="composition-exit-discard" onClick={onDiscard}>
            放弃修改
          </button>
        </div>
      </div>
    </SharedDialog>
  )
}

export function CompositionCloseButton({onClick}: Readonly<{onClick: () => void}>) {
  return (
    <button type="button" className="ui-btn ui-btn-ghost composition-action composition-close" aria-label="关闭搭配编辑器" data-focus="composition-close" onClick={onClick}>
      <X size={16} aria-hidden="true" />
      <span>关闭</span>
    </button>
  )
}

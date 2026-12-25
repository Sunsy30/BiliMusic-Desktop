import {useCallback, useEffect, useId, useRef, useState} from 'react'
import {Link2, RefreshCw} from '../../shared/icons'
import {accountEpoch} from '../../services/accountScope'
import {syncFeedbackDevices} from '../../services/feedback'
import {commandErrorMessage} from '../../services/userErrors'

type Action = Parameters<typeof syncFeedbackDevices>[1]
type Props = {accountSession: string; busy: boolean; refresh: () => void; reloadHistory: () => void; revision: number}

export function FeedbackDevices({accountSession, busy, refresh, reloadHistory, revision}: Readonly<Props>) {
  const panel = useId()
  const [open, setOpen] = useState(false)
  const [connected, setConnected] = useState(false)
  const [invite, setInvite] = useState('')
  const [code, setCode] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const waiting = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    waiting.current = false
    setOpen(false)
    setConfirm(false)
    setInvite('')
    setCode('')
    trigger.current?.focus()
  }, [])
  const run = useCallback(
    async (action: Action, value?: string) => {
      const serial = ++request.current
      const epoch = accountEpoch()
      const current = () => request.current === serial && accountEpoch() === epoch
      setPending(true)
      try {
        const result = await syncFeedbackDevices(accountSession, action, value)
        if (!current()) return
        setConnected(result.connected)
        setError('')
        if (result.invite) {
          waiting.current = true
          setInvite(result.invite)
        }
        if (action === 'join' || action === 'disconnect' || (action === 'sync' && !result.waiting && result.connected && waiting.current)) close()
        if (!result.waiting) {
          waiting.current = false
          setInvite('')
        }
        if (result.changed) reloadHistory()
      } catch (cause) {
        if (current()) setError(action === 'sync' ? '同步暂不可用，已保留本机记录' : commandErrorMessage(cause, '连接失败，请重试'))
      } finally {
        if (current()) setPending(false)
      }
    },
    [accountSession, close, reloadHistory]
  )

  const invalidate = useCallback(() => {
    request.current++
  }, [])
  useEffect(() => {
    const timer = window.setTimeout(() => void run('sync'), 0)
    return () => {
      window.clearTimeout(timer)
      invalidate()
    }
  }, [revision, run, invalidate])
  useEffect(() => {
    if (!invite || !open || pending) return
    const timer = window.setTimeout(() => void run('sync'), 5000)
    return () => window.clearTimeout(timer)
  }, [invite, open, pending, run])

  const label = connected ? '已同步' : '跨设备查看'
  return (
    <>
      <div className="feedback-history-tools">
        <button type="button" className="collection-flat-button" ref={trigger} data-focus="feedback-devices" aria-expanded={open} aria-controls={panel} onClick={() => (open ? close() : setOpen(true))}>
          <Link2 size={16} aria-hidden="true" />
          {error ? '同步未完成' : label}
        </button>
        <button type="button" className="collection-flat-button" onClick={refresh} disabled={busy || pending}>
          <RefreshCw size={15} className={busy ? 'spin' : undefined} />
          刷新
        </button>
      </div>
      {open && (
        <div className="feedback-pair" id={panel}>
          {error && <p role="alert">{error}</p>}
          {confirm && (
            <>
              <p>断开所有设备后，各端只保留自己提交的反馈。</p>
              <div>
                <button className="ui-btn ui-btn-ghost" data-focus="feedback-cancel" type="button" onClick={() => setConfirm(false)}>
                  取消
                </button>
                <button className="ui-btn ui-btn-danger" data-focus="feedback-revoke" type="button" disabled={pending} onClick={() => void run('disconnect')}>
                  确认断开
                </button>
              </div>
            </>
          )}
          {!confirm && invite && (
            <>
              <p>在另一台设备的「我的反馈」里输入此码。</p>
              <output aria-live="polite">{invite.match(/.{4}/g)?.join(' ')}</output>
              <p>5 分钟内有效，仅限本人使用。</p>
            </>
          )}
          {!confirm && !invite && (
            <>
              <p>连接同一 B 站账号的设备，共享已有和今后的非匿名反馈及回复。只与自己的设备连接。</p>
              {!connected && (
                <form
                  onSubmit={event => {
                    event.preventDefault()
                    if (/^\d{12}$/.test(code) && !pending) void run('join', code)
                  }}
                >
                  <input aria-label="另一台设备的连接码" inputMode="numeric" maxLength={24} data-focus="feedback-pair-code" autoComplete="off" placeholder="输入另一台设备的码" value={code} onChange={event => setCode(event.target.value.replace(/[\s-]/g, ''))} />
                  <button className="ui-btn ui-btn-primary" type="submit" data-focus="feedback-connect" disabled={pending || !/^\d{12}$/.test(code)}>
                    连接
                  </button>
                </form>
              )}
              <div>
                <button type="button" className="collection-flat-button" data-focus="feedback-invite" disabled={pending} onClick={() => void run('invite')}>
                  显示本机连接码
                </button>
                {connected && (
                  <button type="button" className="collection-flat-button" data-focus="feedback-disconnect" disabled={pending} onClick={() => setConfirm(true)}>
                    断开同步
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  )
}

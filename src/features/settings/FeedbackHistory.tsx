import {FeedbackDevices} from './FeedbackDevices'
import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react'
import {Activity, ChevronDown, Image} from '../../shared/icons'
import {accountEpoch} from '../../services/accountScope'
import {confirmTrackedFeedback, readTrackedFeedback, readTrackedFeedbackStatus, submitTrackedFeedbackFollowUp, type FeedbackFollowUpInput, type FeedbackResolutionAnswer, type FeedbackStatus, type TrackedFeedback} from '../../services/feedback'
import {commandErrorMessage} from '../../services/userErrors'
import {FeedbackFollowUpComposer} from './FeedbackFollowUpComposer'

const pageSize = 8
const stages = [
  {status: 'new', label: '未开始'},
  {status: 'in_progress', label: '进行中'},
  {status: 'resolved', label: '已完成'}
] as const
const statusLabels = {new: '未开始', in_progress: '进行中', resolved: '已完成', closed: '已关闭'}
type Detail = {status: FeedbackStatus} | {error: string}
type ConfirmResolution = (answer: FeedbackResolutionAnswer, reason?: string) => void
type StatusObserver = (localId: string, updateRevision: string) => void

function hasErrorCode(cause: unknown, code: string) {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === code
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: 'short', day: 'numeric'})
const progressDateFormat = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: 'numeric', day: 'numeric'})
const messageDateFormat = new Intl.DateTimeFormat('zh-CN', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false})

function FeedbackDate({date, format = dateFormat}: {date: string; format?: Intl.DateTimeFormat}) {
  const parsed = new Date(date)
  return Number.isFinite(parsed.getTime()) ? <time dateTime={date}>{format.format(parsed)}</time> : null
}

async function fetchFeedbackDetail(accountSession: string, item: TrackedFeedback): Promise<Detail> {
  try {
    return {status: await readTrackedFeedbackStatus(accountSession, item.localId)}
  } catch (cause) {
    const missing = hasErrorCode(cause, 'feedback_not_found')
    const error = missing ? (item.id ? '该反馈已不可查询' : '等待提交回执') : commandErrorMessage(cause, '暂时无法刷新进度')
    return {error}
  }
}

type HistoryProps = {
  readonly accountSession: string
  readonly initiallyExpanded?: string
  readonly unreadIds?: ReadonlySet<string>
  readonly updateRevisions?: ReadonlyMap<string, string>
  readonly pasteHint?: boolean
  readonly onStatusLoaded?: StatusObserver
  readonly onStatusSeen?: StatusObserver
}

export function FeedbackHistory({accountSession, initiallyExpanded, unreadIds, updateRevisions, pasteHint, onStatusLoaded, onStatusSeen}: HistoryProps) {
  const [entries, setEntries] = useState<TrackedFeedback[]>([])
  const [details, setDetails] = useState<Record<string, Detail>>({})
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [page, setPage] = useState(0)
  const [revision, reload] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState<{localId: string; kind: 'resolution' | 'follow-up'}>()
  const [checking, setChecking] = useState<string>()
  const [resolutionError, setResolutionError] = useState<{localId: string; message: string}>()
  const writeRequest = useRef<symbol | undefined>(undefined)
  const detailRequest = useRef<symbol | undefined>(undefined)
  const checkedUnread = useRef<string | undefined>(undefined)
  const visible = entries.slice(page * pageSize, (page + 1) * pageSize)
  const openUnread = visible.find(item => (expanded === item.localId || (!!item.id && expanded === item.id)) && unreadIds?.has(item.localId))
  const expectedRevision = openUnread && updateRevisions?.get(openUnread.localId)
  const openDetail = openUnread && details[openUnread.localId]
  const displayedRevision = openDetail && 'status' in openDetail ? openDetail.status.updateRevision : undefined

  useEffect(
    () => () => {
      writeRequest.current = undefined
      detailRequest.current = undefined
      checkedUnread.current = undefined
    },
    [accountSession]
  )

  useEffect(() => {
    let active = true
    const epoch = accountEpoch()
    const isCurrent = () => active && accountEpoch() === epoch
    setLoading(true)
    setError('')
    void (async () => {
      try {
        const items = await readTrackedFeedback(accountSession)
        if (!isCurrent()) return
        setEntries(items)
        const visible = items.slice(page * pageSize, (page + 1) * pageSize)
        for (let index = 0; index < visible.length && isCurrent(); index += 3) {
          const batch = await Promise.all(visible.slice(index, index + 3).map(async (item): Promise<[string, Detail]> => [item.localId, await fetchFeedbackDetail(accountSession, item)]))
          if (isCurrent()) setDetails(current => ({...current, ...Object.fromEntries(batch)}))
        }
      } catch (cause) {
        if (isCurrent()) setError(commandErrorMessage(cause, '暂时无法打开反馈记录'))
      } finally {
        if (isCurrent()) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [accountSession, page, revision])

  useEffect(() => {
    if (!openUnread || !expectedRevision || (displayedRevision && displayedRevision >= expectedRevision)) {
      checkedUnread.current = undefined
      return
    }
    const {localId} = openUnread
    const target = `${localId}:${expectedRevision}`
    if (loading || writeRequest.current || detailRequest.current || checkedUnread.current === target) return
    const request = Symbol()
    const epoch = accountEpoch()
    checkedUnread.current = target
    detailRequest.current = request
    setChecking(localId)
    void fetchFeedbackDetail(accountSession, openUnread).then(detail => {
      if (detailRequest.current !== request || accountEpoch() !== epoch) return
      // Keep the conversation (and its draft) available if polling fails.
      if ('status' in detail) setDetails(current => ({...current, [localId]: detail}))
      detailRequest.current = undefined
      setChecking(undefined)
    })
  }, [accountSession, openUnread, expectedRevision, displayedRevision, loading, saving, checking])

  const refresh = () => {
    setLoading(true)
    reload(value => value + 1)
  }
  const reloadHistory = useCallback(() => {
    setPage(0)
    reload(value => value + 1)
  }, [])
  const changePage = (delta: number) => {
    setLoading(true)
    setPage(value => value + delta)
  }
  const confirm = async (localId: string, completionRevision: string, answer: FeedbackResolutionAnswer, reason?: string) => {
    if (writeRequest.current || detailRequest.current || loading) return
    const request = Symbol()
    const epoch = accountEpoch()
    const isCurrent = () => writeRequest.current === request && accountEpoch() === epoch
    writeRequest.current = request
    setSaving({localId, kind: 'resolution'})
    setResolutionError(undefined)
    try {
      const status = await confirmTrackedFeedback(accountSession, localId, completionRevision, answer, reason)
      if (isCurrent()) setDetails(current => ({...current, [localId]: {status}}))
    } catch (cause) {
      if (!isCurrent()) return
      if (hasErrorCode(cause, 'feedback_resolution_stale') || hasErrorCode(cause, 'feedback_not_found')) {
        setResolutionError({localId, message: '反馈状态有变化，请查看最新进度'})
        refresh()
      } else {
        setResolutionError({localId, message: commandErrorMessage(cause, '暂时无法保存确认结果，请重试')})
      }
    } finally {
      if (isCurrent()) {
        writeRequest.current = undefined
        setSaving(undefined)
      }
    }
  }

  const sendFollowUp = async (localId: string, input: FeedbackFollowUpInput) => {
    if (writeRequest.current || detailRequest.current || loading) throw new Error('反馈正在更新，请稍后重试')
    const request = Symbol()
    const epoch = accountEpoch()
    const isCurrent = () => writeRequest.current === request && accountEpoch() === epoch
    writeRequest.current = request
    setSaving({localId, kind: 'follow-up'})
    try {
      const status = await submitTrackedFeedbackFollowUp(accountSession, localId, input)
      if (isCurrent()) setDetails(current => ({...current, [localId]: {status}}))
    } finally {
      if (isCurrent()) {
        writeRequest.current = undefined
        setSaving(undefined)
      }
    }
  }

  const toggle = (item: TrackedFeedback) => {
    const open = expanded === item.localId || (!!item.id && expanded === item.id)
    setExpanded(open ? undefined : item.localId)
  }
  const busy = loading || !!saving || !!checking

  return (
    <section className="feedback-history" aria-label="我的反馈">
      <FeedbackDevices
        accountSession={accountSession}
        busy={busy}
        revision={revision}
        refresh={() => {
          setResolutionError(undefined)
          refresh()
        }}
        reloadHistory={reloadHistory}
      />
      {error && (
        <p className="feedback-history-empty" role="alert">
          {error}
        </p>
      )}
      {!error && !entries.length && (
        <p className="feedback-history-empty" role="status">
          {loading ? '正在读取反馈…' : '暂无可查看的反馈'}
        </p>
      )}
      <div className="feedback-history-list">
        {visible.map(item => (
          <FeedbackHistoryRow
            key={item.localId}
            item={item}
            accountSession={accountSession}
            detail={details[item.localId]}
            open={expanded === item.localId || (!!item.id && expanded === item.id)}
            onToggle={() => toggle(item)}
            busy={busy}
            saving={item.localId === saving?.localId && saving.kind === 'resolution'}
            unread={unreadIds?.has(item.localId)}
            pasteHint={pasteHint}
            resolutionError={resolutionError?.localId === item.localId ? resolutionError.message : undefined}
            onStatusLoaded={onStatusLoaded}
            onStatusSeen={onStatusSeen}
            onConfirm={(completionRevision, answer, reason) => void confirm(item.localId, completionRevision, answer, reason)}
            onFollowUp={input => sendFollowUp(item.localId, input)}
          />
        ))}
      </div>
      {entries.length > pageSize && (
        <div className="feedback-history-pages">
          <button type="button" className="collection-flat-button" disabled={page === 0 || busy} onClick={() => changePage(-1)}>
            上一页
          </button>
          <button type="button" className="collection-flat-button" disabled={(page + 1) * pageSize >= entries.length || busy} onClick={() => changePage(1)}>
            下一页
          </button>
        </div>
      )}
    </section>
  )
}

function FeedbackHistoryRow({
  item,
  accountSession,
  detail,
  open,
  onToggle,
  busy,
  saving,
  unread,
  pasteHint,
  resolutionError,
  onStatusLoaded,
  onStatusSeen,
  onConfirm,
  onFollowUp
}: {
  readonly item: TrackedFeedback
  readonly accountSession: string
  readonly detail?: Detail
  readonly open: boolean
  readonly onToggle: () => void
  readonly busy: boolean
  readonly saving: boolean
  readonly unread?: boolean
  readonly pasteHint?: boolean
  readonly resolutionError?: string
  readonly onStatusLoaded?: StatusObserver
  readonly onStatusSeen?: StatusObserver
  readonly onConfirm: (completionRevision: string, answer: FeedbackResolutionAnswer, reason?: string) => void
  readonly onFollowUp: (input: FeedbackFollowUpInput) => Promise<void>
}) {
  const id = useId()
  const status = detail && 'status' in detail ? detail.status : undefined
  const notice = detail && 'error' in detail ? detail.error : '正在查询进度…'
  const resolution = status?.status === 'resolved' ? status.resolutionCheck : undefined
  const updateRevision = status?.updateRevision
  const description = item.description?.trim() ? item.description : status?.description

  useEffect(() => {
    if (updateRevision) onStatusLoaded?.(item.localId, updateRevision)
  }, [item.localId, onStatusLoaded, updateRevision])

  useEffect(() => {
    if (!open || !updateRevision || !onStatusSeen) return
    const markVisible = () => {
      if (document.visibilityState === 'visible') onStatusSeen(item.localId, updateRevision)
    }
    markVisible()
    document.addEventListener('visibilitychange', markVisible)
    return () => document.removeEventListener('visibilitychange', markVisible)
  }, [item.localId, onStatusSeen, open, updateRevision])

  return (
    <article className="feedback-history-item">
      <button type="button" className="feedback-history-item-toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="feedback-history-item-title">
          <strong>
            {unread && <span className="feedback-row-unread" role="img" aria-label="有新动态" />}
            {item.title}
          </strong>
          <FeedbackDate date={item.createdAt} />
        </span>
        <span className="feedback-status-pill" data-status={status?.status}>
          {status ? statusLabels[status.status] : notice}
        </span>
        <ChevronDown size={17} aria-hidden="true" />
      </button>
      {(open || status) && (
        <div id={id} className="feedback-history-detail" hidden={!open}>
          {description?.trim() && (
            <div className="feedback-history-description">
              <h3>原始描述</h3>
              <p data-native-text-selection>{description}</p>
            </div>
          )}
          {status ? (
            <>
              {status.status === 'closed' ? (
                <div className="feedback-closed">
                  <strong>已关闭</strong>
                  {status.statusChangedAt && <FeedbackDate date={status.statusChangedAt} />}
                </div>
              ) : (
                <ol className="feedback-progress" aria-label="处理进度">
                  {stages.map((stage, index) => {
                    const current = stages.findIndex(step => step.status === status.status)
                    return (
                      <li key={stage.status} data-reached={index <= current || undefined} aria-current={index === current ? 'step' : undefined}>
                        <span>{stage.label}</span>
                        {stage.status === 'resolved' && status.completedAt && <FeedbackDate date={status.completedAt} format={progressDateFormat} />}
                      </li>
                    )
                  })}
                </ol>
              )}
              {(!!status.replies.length || !!status.followUps?.length) && <FeedbackConversation status={status} />}
              <div aria-live="polite">
                {!!status.resolutionHistory?.length && (
                  <ul className="feedback-history-confirmations" aria-label="确认记录">
                    {status.resolutionHistory.map(round => (
                      <li key={round.completionRevision}>
                        <div className="feedback-history-confirmation-heading">
                          <strong>{round.answer === 'resolved' ? '你已确认解决' : '你反馈问题未解决'}</strong>
                          <FeedbackDate date={round.answeredAt} />
                        </div>
                        {round.completionRevision !== resolution?.completionRevision && (
                          <small>
                            本轮完成于 <FeedbackDate date={round.completedAt} />
                          </small>
                        )}
                        {round.reason && <p>{round.reason}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {resolution && !resolution.answer && <FeedbackResolutionPrompt key={resolution.completionRevision} busy={busy} saving={saving} onConfirm={(answer, reason) => onConfirm(resolution.completionRevision, answer, reason)} />}
              {status.canFollowUp && <FeedbackFollowUpComposer accountSession={accountSession} busy={busy} pasteHint={pasteHint} onSubmit={onFollowUp} />}
            </>
          ) : (
            <p className="feedback-history-empty" role="status">
              {notice}
            </p>
          )}
          {resolutionError && (
            <p className="feedback-history-confirmation-error" role="alert">
              {resolutionError}
            </p>
          )}
        </div>
      )}
    </article>
  )
}

function FeedbackConversation({status}: {readonly status: FeedbackStatus}) {
  const messages = [...status.replies.map(reply => ({...reply, author: 'developer' as const, imageCount: 0, hasDiagnostic: false})), ...(status.followUps ?? []).map(reply => ({...reply, author: 'user' as const}))].sort(
    (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.createdAt.localeCompare(right.createdAt)
  )
  return (
    <div className="feedback-replies">
      <h3>沟通记录</h3>
      <ol className="feedback-conversation">
        {messages.map(message => (
          <li className="feedback-reply" data-author={message.author} key={`${message.author}:${message.id}`}>
            <div className="feedback-reply-heading">
              <strong>{message.author === 'developer' ? '开发者' : '我的补充'}</strong>
              <FeedbackDate date={message.createdAt} format={messageDateFormat} />
            </div>
            {message.body && <p>{message.body}</p>}
            {(message.imageCount > 0 || message.hasDiagnostic) && (
              <div className="feedback-reply-attachments">
                {message.imageCount > 0 && (
                  <span>
                    <Image size={14} aria-hidden="true" />
                    {message.imageCount} 张图片
                  </span>
                )}
                {message.hasDiagnostic && (
                  <span>
                    <Activity size={14} aria-hidden="true" />
                    诊断附件
                  </span>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}

function FeedbackResolutionPrompt({busy, saving, onConfirm}: {readonly busy: boolean; readonly saving: boolean; readonly onConfirm: ConfirmResolution}) {
  const label = useId()
  const [reopening, setReopening] = useState(false)
  const [reason, setReason] = useState('')
  const unresolvedButton = useRef<HTMLButtonElement>(null)
  const reasonLabel = useRef<HTMLLabelElement>(null)
  const reasonInput = useRef<HTMLTextAreaElement>(null)
  const keyboardAction = useRef(false)
  const restoreFocus = useRef(false)

  useLayoutEffect(() => {
    if (reopening) (keyboardAction.current ? reasonInput : reasonLabel).current?.focus()
    else if (restoreFocus.current) {
      restoreFocus.current = false
      unresolvedButton.current?.focus()
    }
  }, [reopening])

  return (
    <section className="feedback-history-confirmation" aria-labelledby={label} aria-busy={saving}>
      <strong id={label}>这次处理解决你的问题了吗？</strong>
      {reopening ? (
        <form
          className="feedback-history-reopen"
          onSubmit={event => {
            event.preventDefault()
            onConfirm('unresolved', reason.trim() || undefined)
          }}
        >
          <label ref={reasonLabel} tabIndex={-1} className="feedback-field">
            <span>还有什么问题？（选填）</span>
            <textarea ref={reasonInput} tabIndex={0} value={reason} maxLength={500} rows={2} disabled={busy} onChange={event => setReason(event.target.value)} />
          </label>
          <div className="feedback-history-confirmation-actions">
            <button
              type="button"
              className="collection-flat-button"
              disabled={busy}
              onClick={() => {
                setReason('')
                restoreFocus.current = true
                setReopening(false)
              }}
            >
              取消
            </button>
            <button type="submit" className="collection-primary feedback-primary" disabled={busy}>
              {saving ? '正在提交…' : '提交并继续处理'}
            </button>
          </div>
        </form>
      ) : (
        <div className="feedback-history-confirmation-actions">
          <button type="button" className="collection-flat-button" disabled={busy} onClick={() => onConfirm('resolved')}>
            {saving ? '正在提交…' : '已解决'}
          </button>
          <button
            type="button"
            className="collection-flat-button"
            ref={unresolvedButton}
            disabled={busy}
            onClick={event => {
              keyboardAction.current = event.detail === 0
              setReopening(true)
            }}
          >
            未解决
          </button>
        </div>
      )}
    </section>
  )
}

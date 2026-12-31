import {QRCodeSVG} from 'qrcode.react'
import {useEffect, useState, type ReactNode} from 'react'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {Check, Copy, LoaderCircle, QrCode, RefreshCw, ScanSearch} from '../../shared/icons'
import {accountEpoch} from '../../services/accountScope'
import {syncConfigExport, syncConfigImport, syncConfigPreview, type SyncConfigExport, type SyncConfigPreview} from '../../services/sync'
import {syncErrorMessage} from '../../services/userErrors'

const LONG_PAYLOAD_BYTES = 1600
const QR_BASE_SIZE = 320
const QR_ZOOMED_SIZE = 380

function transferTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'})
}

function formatRemaining(seconds: number) {
  const safe = Math.max(0, seconds)
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`
}

function payloadBytes(payload: string) {
  return typeof TextEncoder === 'undefined' ? payload.length : new TextEncoder().encode(payload).length
}

function TransferSummary({url, username, history, statistics, expiresAt}: {readonly url: string; readonly username: string; readonly history: boolean; readonly statistics: boolean; readonly expiresAt: string}) {
  return (
    <div className="sync-info sync-transfer-summary">
      <span>服务器地址</span>
      <span>{url}</span>
      <span>坚果云账号</span>
      <span>{username}</span>
      <span>播放记录</span>
      <span>{history ? '同步' : '不同步'}</span>
      <span>听歌统计</span>
      <span>{statistics ? '同步' : '不同步'}</span>
      <span>有效期至</span>
      <span>{transferTime(expiresAt)}</span>
    </div>
  )
}

type ExportReadyProps = {
  readonly exported: SyncConfigExport
  readonly zoomed: boolean
  readonly copyState: 'idle' | 'copied' | 'failed'
  readonly busy: boolean
  readonly remaining: number
  readonly onCopy: () => void
  readonly onToggleZoom: () => void
  readonly onRefresh: () => void
}

function ExportReady({exported, zoomed, copyState, busy, remaining, onCopy, onToggleZoom, onRefresh}: ExportReadyProps) {
  const longPayload = payloadBytes(exported.payload) > LONG_PAYLOAD_BYTES
  return (
    <>
      <TransferSummary url={exported.url} username={exported.username} history={exported.history} statistics={exported.statistics} expiresAt={exported.expiresAt} />
      {longPayload && (
        <p className="sync-transfer-hint" role="note">
          配置文本较长，建议改用复制文本粘贴
        </p>
      )}
      <div className={`sync-transfer-qr${zoomed ? ' is-zoomed' : ''}`}>
        <QRCodeSVG value={exported.payload} level="M" marginSize={4} size={zoomed ? QR_ZOOMED_SIZE : QR_BASE_SIZE} role="img" aria-label="同步配置二维码" />
      </div>
      <div className="sync-actions sync-transfer-actions">
        <button type="button" className="sync-primary" onClick={onCopy}>
          <Copy />
          {copyState === 'copied' ? '已复制配置文本' : '复制配置文本'}
        </button>
        <button type="button" aria-pressed={zoomed} onClick={onToggleZoom}>
          <QrCode />
          {zoomed ? '还原二维码大小' : '放大二维码'}
        </button>
        <button type="button" disabled={busy} onClick={onRefresh}>
          <RefreshCw />
          刷新
        </button>
      </div>
      {copyState === 'failed' && (
        <p className="sync-transfer-error" role="alert">
          复制失败，请检查剪贴板权限后重试
        </p>
      )}
      <p className="sync-transfer-countdown" role="timer">
        有效期剩余 {formatRemaining(remaining)}
      </p>
      <p className="sync-note">配置文本包含坚果云应用密码，请勿分享给不信任的设备。二维码仅在本次打开期间保留，关闭后自动清除。</p>
    </>
  )
}

function ExportExpired({busy, onRefresh}: {readonly busy: boolean; readonly onRefresh: () => void}) {
  return (
    <div className="sync-transfer-expired">
      <p role="status">配置已过期，请在源设备重新生成。</p>
      <button type="button" className="sync-primary" disabled={busy} onClick={onRefresh}>
        {busy ? <LoaderCircle className="spin" /> : <RefreshCw />}
        刷新
      </button>
    </div>
  )
}

function ExportErrorView({error, busy, onRefresh}: {readonly error: unknown; readonly busy: boolean; readonly onRefresh: () => void}) {
  return (
    <div className="sync-transfer-expired">
      <p className="sync-transfer-error" role="alert">
        {syncErrorMessage(error)}
      </p>
      <button type="button" className="sync-primary" disabled={busy} onClick={onRefresh}>
        <RefreshCw />
        重试
      </button>
    </div>
  )
}

function ExportPanel() {
  const [exported, setExported] = useState<SyncConfigExport | null>(null)
  const [expired, setExpired] = useState(false)
  const [busy, setBusy] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<unknown>(null)
  const [now, setNow] = useState(() => Date.now())
  const [zoomed, setZoomed] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    let active = true
    const session = accountEpoch()
    const load = async () => {
      try {
        const result = await syncConfigExport()
        if (!active || session !== accountEpoch()) return
        setExported(result)
        setExpired(false)
        setNow(Date.now())
      } catch (loadError) {
        if (active && session === accountEpoch()) setError(loadError)
      } finally {
        if (active) setBusy(false)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [attempt])

  useEffect(() => {
    if (!exported) return
    const expiresAt = Date.parse(exported.expiresAt)
    if (!Number.isFinite(expiresAt)) return
    const timer = setInterval(() => {
      const current = Date.now()
      if (current >= expiresAt) {
        clearInterval(timer)
        setExported(null)
        setExpired(true)
      }
      setNow(current)
    }, 1000)
    return () => clearInterval(timer)
  }, [exported])

  useEffect(() => {
    const clear = () => {
      setExported(null)
      setExpired(false)
      setError(null)
      setCopyState('idle')
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => window.removeEventListener('bilimusic-account-changing', clear)
  }, [])

  const refreshExport = () => {
    setExported(null)
    setExpired(false)
    setError(null)
    setCopyState('idle')
    setZoomed(false)
    setBusy(true)
    setAttempt(value => value + 1)
  }

  const copyPayload = async () => {
    if (!exported) return
    const session = accountEpoch()
    try {
      await navigator.clipboard.writeText(exported.payload)
      if (session === accountEpoch()) setCopyState('copied')
    } catch {
      if (session === accountEpoch()) setCopyState('failed')
    }
  }

  const remaining = exported ? Math.max(0, Math.ceil((Date.parse(exported.expiresAt) - now) / 1000)) : 0

  if (exported) {
    return <ExportReady exported={exported} zoomed={zoomed} copyState={copyState} busy={busy} remaining={remaining} onCopy={() => void copyPayload()} onToggleZoom={() => setZoomed(value => !value)} onRefresh={refreshExport} />
  }
  if (expired) return <ExportExpired busy={busy} onRefresh={refreshExport} />
  if (error != null) return <ExportErrorView error={error} busy={busy} onRefresh={refreshExport} />
  return (
    <p className="sync-transfer-status" role="status">
      <LoaderCircle className="spin" />
      正在生成配置…
    </p>
  )
}

type ImportPreviewProps = {
  readonly preview: SyncConfigPreview
  readonly confirmed: boolean
  readonly parseBusy: boolean
  readonly importBusy: boolean
  readonly onToggleConfirm: (checked: boolean) => void
  readonly onImport: () => void
  readonly onReset: () => void
}

function ImportPreview({preview, confirmed, parseBusy, importBusy, onToggleConfirm, onImport, onReset}: ImportPreviewProps) {
  return (
    <div className="sync-transfer-preview">
      <strong>将导入以下同步配置</strong>
      <TransferSummary url={preview.url} username={preview.username} history={preview.history} statistics={preview.statistics} expiresAt={preview.expiresAt} />
      {preview.replacesExisting && (
        <label className="sync-check sync-transfer-overwrite">
          <input type="checkbox" checked={confirmed} onChange={event => onToggleConfirm(event.target.checked)} />
          <span>本机已有同步配置，导入将覆盖当前配置并更换设备标识。我确认覆盖。</span>
        </label>
      )}
      <div className="sync-actions sync-transfer-actions">
        <button type="button" className="sync-primary" disabled={parseBusy || importBusy || (preview.replacesExisting && !confirmed)} onClick={onImport}>
          {importBusy ? <LoaderCircle className="spin" /> : <Check />}
          导入并同步
        </button>
        <button type="button" disabled={parseBusy || importBusy} onClick={onReset}>
          重新填写
        </button>
      </div>
      <p className="sync-note">导入后将使用当前登录的 B 站账号保存配置，并立即尝试同步。</p>
    </div>
  )
}

type ImportPanelProps = Pick<SyncConfigTransferProps, 'onClose' | 'onImported' | 'renderScan'>

function ImportPanel({onClose, onImported, renderScan}: ImportPanelProps) {
  const [text, setText] = useState('')
  const [pendingPayload, setPendingPayload] = useState('')
  const [preview, setPreview] = useState<SyncConfigPreview | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [parseBusy, setParseBusy] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState<unknown>(null)

  useEffect(() => {
    const clear = () => {
      setText('')
      setPendingPayload('')
      setPreview(null)
      setConfirmed(false)
      setImportError(null)
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => window.removeEventListener('bilimusic-account-changing', clear)
  }, [])

  const clearPreview = () => {
    setPreview(null)
    setPendingPayload('')
    setConfirmed(false)
    setImportError(null)
  }

  const parsePayload = async (raw: string) => {
    const payload = raw.trim()
    clearPreview()
    if (!payload) {
      setImportError('请先粘贴配置文本')
      return
    }
    const session = accountEpoch()
    setParseBusy(true)
    try {
      const result = await syncConfigPreview(payload)
      if (session !== accountEpoch()) return
      setPreview(result)
      setPendingPayload(payload)
    } catch (error) {
      if (session === accountEpoch()) setImportError(error)
    } finally {
      if (session === accountEpoch()) setParseBusy(false)
    }
  }

  const acceptPayload = (payload: string) => {
    setText(payload)
    void parsePayload(payload)
  }

  const importConfig = async () => {
    if (!preview || !pendingPayload) return
    if (preview.replacesExisting && !confirmed) return
    const session = accountEpoch()
    setImportBusy(true)
    setImportError(null)
    try {
      await syncConfigImport(pendingPayload, preview.replacesExisting)
      if (session !== accountEpoch()) return
      setText('')
      setPendingPayload('')
      setPreview(null)
      setConfirmed(false)
      setImportBusy(false)
      await onImported()
      if (session === accountEpoch()) onClose()
    } catch (error) {
      if (session === accountEpoch()) {
        setImportError(error)
        setImportBusy(false)
      }
    }
  }

  return (
    <>
      <p className="sync-note">在源设备打开「传到其它设备」，扫描二维码或粘贴配置文本。</p>
      <label className="sync-transfer-input">
        配置文本
        <textarea
          value={text}
          rows={5}
          spellCheck={false}
          autoComplete="off"
          placeholder="粘贴从其它设备导出的配置文本"
          onChange={event => {
            setText(event.target.value)
            clearPreview()
          }}
        />
      </label>
      <div className="sync-actions sync-transfer-actions">
        <button type="button" className="sync-primary" disabled={parseBusy || importBusy || !text.trim()} onClick={() => void parsePayload(text)}>
          {parseBusy ? <LoaderCircle className="spin" /> : <ScanSearch />}
          解析
        </button>
        {renderScan?.(acceptPayload)}
      </div>
      {importError != null && (
        <p className="sync-transfer-error" role="alert">
          {syncErrorMessage(importError)}
        </p>
      )}
      {preview && <ImportPreview preview={preview} confirmed={confirmed} parseBusy={parseBusy} importBusy={importBusy} onToggleConfirm={setConfirmed} onImport={() => void importConfig()} onReset={clearPreview} />}
    </>
  )
}

export type SyncConfigTransferProps = {
  readonly mode: 'export' | 'import'
  readonly onClose: () => void
  readonly onImported: () => Promise<void>
  /** Mobile scan entry. The scanned text goes through the same parse/import callback as pasted text. */
  readonly renderScan?: (accept: (payload: string) => void) => ReactNode
}

export function SyncConfigTransfer({mode, onClose, onImported, renderScan}: SyncConfigTransferProps) {
  return (
    <CollectionDialog title={mode === 'export' ? '传到其它设备' : '扫码 / 粘贴导入'} className="sync-settings sync-config-transfer" mobileSheet onClose={onClose}>
      {mode === 'export' ? <ExportPanel /> : <ImportPanel onClose={onClose} onImported={onImported} renderScan={renderScan} />}
      <footer>
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </footer>
    </CollectionDialog>
  )
}

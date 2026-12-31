import {useCallback, useState} from 'react'
import {QrCode} from '../../shared/icons'
import {scanEntryAvailable} from './qrScan'
import {SyncQrScanner} from './SyncQrScanner'

export function SyncScanAction({accept}: {readonly accept: (payload: string) => void}) {
  const [open, setOpen] = useState(false)
  const scanned = useCallback(
    (payload: string) => {
      setOpen(false)
      accept(payload)
    },
    [accept]
  )
  const usePaste = useCallback(() => setOpen(false), [])
  if (!scanEntryAvailable()) return null
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        <QrCode />
        扫码
      </button>
      {open && <SyncQrScanner onClose={() => setOpen(false)} onUsePaste={usePaste} onScanned={scanned} />}
    </>
  )
}

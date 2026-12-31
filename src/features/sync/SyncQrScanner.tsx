import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {SCAN_DECODE_INTERVAL_MS, SCAN_STATUS_TEXT, SCAN_TIMEOUT_MS, SCAN_VIDEO_CONSTRAINTS, classifyCameraError, scanCameraAvailable, scanFailureMessage, scanFailureRetryable, scanFrameSize, type ScanFailure} from './qrScan'

type ScanPhase = {readonly kind: 'starting'} | {readonly kind: 'scanning'} | {readonly kind: 'failure'; readonly reason: ScanFailure}

type DecodeQr = (image: {data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number}) => string | null

export function SyncQrScanner({onClose, onUsePaste, onScanned}: {readonly onClose: () => void; readonly onUsePaste: () => void; readonly onScanned: (payload: string) => void}) {
  const [phase, setPhase] = useState<ScanPhase>(() => (scanCameraAvailable() ? {kind: 'starting'} : {kind: 'failure', reason: 'unsupported'}))
  const [attempt, setAttempt] = useState(0)
  const videoRef = useRef<HTMLVideoElement>(null)
  const sessionRef = useRef(0)
  const stopRef = useRef<() => void>(() => {})
  const closeRef = useRef(onClose)
  const scannedRef = useRef(onScanned)
  useLayoutEffect(() => {
    closeRef.current = onClose
    scannedRef.current = onScanned
  })

  useEffect(() => {
    const token = ++sessionRef.current
    let stream: MediaStream | null = null
    let stopped = false
    let settled = false
    let decodeTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', {willReadFrequently: true})

    const clearTimers = () => {
      if (decodeTimer !== undefined) clearTimeout(decodeTimer)
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      decodeTimer = undefined
      timeoutTimer = undefined
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      clearTimers()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      if (stream) {
        for (const track of stream.getTracks()) {
          track.onended = null
          track.stop()
        }
        stream = null
      }
      const video = videoRef.current
      if (video) {
        try {
          video.pause()
        } catch {
          // jsdom and some WebViews do not implement pause without a source.
        }
        video.srcObject = null
      }
    }
    stopRef.current = stop
    const current = () => !stopped && token === sessionRef.current

    const fail = (reason: ScanFailure) => {
      if (!current()) return
      stop()
      setPhase({kind: 'failure', reason})
    }
    function onVisibility() {
      if (document.visibilityState === 'hidden') fail('stopped')
    }
    function onPageHide() {
      fail('stopped')
    }

    if (!scanCameraAvailable()) {
      fail('unsupported')
      return stop
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)

    const begin = async () => {
      let media: MediaStream
      try {
        media = await navigator.mediaDevices.getUserMedia({video: SCAN_VIDEO_CONSTRAINTS, audio: false})
      } catch (error) {
        fail(classifyCameraError(error))
        return
      }
      if (!current()) {
        for (const track of media.getTracks()) track.stop()
        return
      }
      stream = media
      let decodeQr: DecodeQr
      try {
        decodeQr = (await import('./qrDecoder')).decodeQr
      } catch {
        fail('decoder')
        return
      }
      if (!current()) {
        stop()
        return
      }
      const video = videoRef.current
      if (!video || !context) {
        fail('unsupported')
        return
      }
      for (const track of media.getTracks()) {
        track.onended = () => fail('stopped')
      }
      video.srcObject = media
      // Playing is best effort; the decode loop still waits for frames.
      void Promise.resolve()
        .then(() => video.play())
        .catch(() => {})
      setPhase({kind: 'scanning'})

      const tick = () => {
        if (!current() || settled) return
        decodeTimer = setTimeout(tick, SCAN_DECODE_INTERVAL_MS)
        if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return
        const size = scanFrameSize(video.videoWidth, video.videoHeight)
        canvas.width = size.width
        canvas.height = size.height
        let image: ImageData
        try {
          context.drawImage(video, 0, 0, size.width, size.height)
          image = context.getImageData(0, 0, size.width, size.height)
        } catch {
          return
        }
        let payload: string | null
        try {
          payload = decodeQr({data: image.data, width: image.width, height: image.height})
        } catch {
          return
        }
        if (!payload || !current() || settled) return
        settled = true
        stop()
        scannedRef.current(payload)
      }
      tick()
      timeoutTimer = setTimeout(() => fail('timeout'), SCAN_TIMEOUT_MS)
    }
    void begin()
    return stop
  }, [attempt])

  const close = useCallback(() => {
    stopRef.current()
    closeRef.current()
  }, [])
  const usePaste = useCallback(() => {
    stopRef.current()
    onUsePaste()
  }, [onUsePaste])
  const retry = useCallback(() => {
    stopRef.current()
    setPhase({kind: 'starting'})
    setAttempt(value => value + 1)
  }, [])

  const failure = phase.kind === 'failure' ? phase.reason : null
  return (
    <CollectionDialog title="扫描配置二维码" className="sync-settings sync-qr-scan" mobileSheet stacked onClose={close} onRequestClose={close}>
      <div className="sync-qr-viewport">
        <video ref={videoRef} className="sync-qr-video" playsInline muted autoPlay aria-hidden="true" />
        {phase.kind === 'scanning' && <span className="sync-qr-frame" aria-hidden="true" />}
      </div>
      {failure ? (
        <p className="sync-qr-status sync-qr-error" role="alert">
          {scanFailureMessage(failure)}
        </p>
      ) : (
        <p className="sync-qr-status" role="status">
          {phase.kind === 'scanning' ? SCAN_STATUS_TEXT : '正在打开相机…'}
        </p>
      )}
      <footer>
        <button type="button" onClick={usePaste}>
          改用粘贴导入
        </button>
        {failure && scanFailureRetryable(failure) ? (
          <button type="button" className="sync-primary" onClick={retry}>
            继续扫描
          </button>
        ) : (
          <button type="button" className={failure ? 'sync-primary' : undefined} onClick={close}>
            取消
          </button>
        )}
      </footer>
    </CollectionDialog>
  )
}

import {isAndroid, isLargeScreen} from '../../services/platform'

export const SCAN_DECODE_INTERVAL_MS = 160
export const SCAN_TIMEOUT_MS = 25_000
export const SCAN_MAX_FRAME_EDGE = 800

export type ScanFailure = 'unsupported' | 'denied' | 'no-camera' | 'busy' | 'cancelled' | 'stopped' | 'timeout' | 'decoder'

const FAILURE_MESSAGES: Record<ScanFailure, string> = {
  unsupported: '当前设备不支持相机扫码，请改用粘贴导入',
  denied: '未获得相机权限，可在系统设置中允许相机后重试，或改用粘贴导入',
  'no-camera': '未检测到可用相机，请改用粘贴导入',
  busy: '相机正被其它应用占用，请关闭后重试，或改用粘贴导入',
  cancelled: '已取消相机授权，请重试或改用粘贴导入',
  stopped: '相机已停止，请重试或改用粘贴导入',
  timeout: '未识别到二维码，请保持稳定并靠近光线后重试，或改用粘贴导入',
  decoder: '扫码组件加载失败，请改用粘贴导入'
}

export const SCAN_STATUS_TEXT = '将二维码对准取景框'

export function scanFailureMessage(reason: ScanFailure): string {
  return FAILURE_MESSAGES[reason]
}

export function scanFailureRetryable(reason: ScanFailure): boolean {
  return reason !== 'unsupported' && reason !== 'no-camera' && reason !== 'decoder'
}

/** The first phase only shows the scan entry on Android phones and tablets. */
export function scanEntryAvailable(): boolean {
  return isAndroid && !isLargeScreen && scanCameraAvailable()
}

export function scanCameraAvailable(media: Pick<MediaDevices, 'getUserMedia'> | undefined = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices, secure: boolean | undefined = typeof window === 'undefined' ? undefined : window.isSecureContext): boolean {
  return Boolean(media && typeof media.getUserMedia === 'function') && secure !== false
}

export function classifyCameraError(error: unknown): ScanFailure {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as {name?: unknown}).name) : ''
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied'
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'no-camera'
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'busy'
  if (name === 'AbortError') return 'cancelled'
  return 'stopped'
}

export const SCAN_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  facingMode: {ideal: 'environment'},
  width: {ideal: 1280},
  height: {ideal: 720}
}

export function scanFrameSize(width: number, height: number, maxEdge = SCAN_MAX_FRAME_EDGE) {
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return {width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale))}
}

import type {DownloadOptions} from './downloadRequest'

export const downloadOptionsStorageKey = 'bilimusic-download-options-v1'
export const batchDownloadChoices = [
  {id: 30251, label: 'Hi-Res 无损 · FLAC'},
  {id: 30280, label: '高品质 · AAC（192K 档）'},
  {id: 30232, label: '标准 · AAC（132K 档）'},
  {id: 30216, label: '流畅 · AAC（64K 档）'}
]
type DownloadPreferences = Pick<DownloadOptions, 'audioId' | 'exportFormat'>

export function saveDownloadPreferences({audioId, exportFormat}: DownloadPreferences) {
  try {
    localStorage.setItem(downloadOptionsStorageKey, JSON.stringify({audioId, exportFormat}))
  } catch {
    // An accepted batch must stay successful even if storage is blocked or full.
  }
}

export function rememberedDownloadOptions(): DownloadPreferences {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(downloadOptionsStorageKey) || '{}')
    if (typeof stored !== 'object' || stored === null) return {audioId: 0, exportFormat: 'auto'}
    const exportFormat = 'exportFormat' in stored ? stored.exportFormat : undefined
    const audioId = 'audioId' in stored ? stored.audioId : undefined
    const validFormat = exportFormat === 'auto' || exportFormat === 'original' || exportFormat === 'flac'
    const validAudioId = typeof audioId === 'number' && Number.isSafeInteger(audioId) && audioId >= 0 && audioId <= 40000
    return {audioId: exportFormat === 'flac' ? 30251 : validAudioId ? audioId : 0, exportFormat: validFormat ? exportFormat : 'auto'}
  } catch {
    return {audioId: 0, exportFormat: 'auto'}
  }
}

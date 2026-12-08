import type {Track} from './track'

export type DownloadOptions = {directory: string; audioId: number; exportFormat: 'auto' | 'original' | 'flac'; skipExisting: boolean}
export type DownloadOutcome = 'completed' | 'skipped' | 'paused' | 'cancelled'

export type DownloadRecord = {id: string; trackId: string; targetPath: string; status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'missing'; receivedBytes: number; totalBytes?: number; errorMessage?: string; track?: Track; options?: DownloadOptions}

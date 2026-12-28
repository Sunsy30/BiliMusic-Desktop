import {useLayoutEffect, useRef, useState} from 'react'
import type {Track, TrackSource} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import type {Collection} from '../../services/collections'
import {commandErrorMessage, getVideoParts} from '../../services/desktopApi'
import {useOfflinePlayback} from '../player/offlinePlayback'

function uploader({uploaderId, uploaderName}: Pick<TrackSource, 'uploaderId' | 'uploaderName'>): Collection | undefined {
  if (!uploaderId || !Number.isSafeInteger(uploaderId) || uploaderId <= 0) return
  const name = uploaderName?.trim() || ''
  return {bvid: `up:${uploaderId}`, folderId: '', title: name || `UP 主 ${uploaderId}`, coverUrl: '', uploaderName: name}
}

type Menu = {track: Track}
type UploaderActions = {
  onOpen?: (item: Collection) => void
  close: () => void
  onError: (message: string) => void
  isCurrent: () => boolean
}

export function useTrackUploader(menu: Menu | null, {onOpen, close, onError, isCurrent}: UploaderActions) {
  const [loading, setLoading] = useState<Menu | null>(null)
  const pending = !!menu && loading === menu
  const request = useRef<symbol | null>(null)
  useLayoutEffect(() => {
    return () => {
      request.current = null
    }
  }, [menu])

  const open = async () => {
    if (!menu || !onOpen || pending) return
    const {source} = menu.track
    const epoch = accountEpoch()
    const operation = Symbol()
    request.current = operation
    const current = () => operation === request.current && isCurrent() && epoch === accountEpoch() && !useOfflinePlayback.getState().offline
    let item = uploader(source)
    if (!item) {
      setLoading(menu)
      try {
        const detail = await getVideoParts(source.bvid)
        if (detail.bvid === source.bvid) item = uploader(detail)
      } catch (cause) {
        if (current()) onError(commandErrorMessage(cause))
        return
      } finally {
        setLoading(previous => (previous === menu ? null : previous))
      }
    }
    if (!current()) return
    if (!item) return onError('未找到该视频的 UP 主')
    close()
    onOpen(item)
  }
  return {openUploader: onOpen ? open : undefined, pending}
}

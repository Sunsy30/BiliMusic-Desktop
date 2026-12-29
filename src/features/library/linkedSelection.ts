import {accountEpoch} from '../../services/accountScope'
import {getVideoParts} from '../../services/desktopApi'
import {toTrack} from '../../services/collectionTrack'
import {biliRequestPause} from '../../services/biliRequestStatus'
import type {Track} from '../../domain/track'

export type ResolveSelectedTracks = (selected: Track[], current: () => boolean) => Promise<{tracks: Track[]; failed: number} | undefined>

export const resolveSelectedTracks: ResolveSelectedTracks = async (selected, current) => {
  const tracks: Track[] = []
  let failed = 0
  const account = accountEpoch()
  for (const video of selected) {
    if (account !== accountEpoch() || !current()) return
    if (video.sourceExpired) {
      failed++
      continue
    }
    if (!video.resolveParts && video.source.cid > 0) {
      tracks.push(video)
      continue
    }
    const parts = await resolveParts(video)
    if (parts.length) tracks.push(...parts)
    else failed++
  }
  if (account === accountEpoch() && current()) return {tracks: [...new Map(tracks.map(track => [track.id, track])).values()], failed}
}

async function resolveParts(video: Track) {
  try {
    const detail = await getVideoParts(video.source.bvid)
    return detail.parts.filter(part => part.cid > 0).map(part => toTrack(detail, part))
  } catch (error) {
    if (biliRequestPause(error)) throw error
    return []
  }
}

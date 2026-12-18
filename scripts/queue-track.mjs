// Built into the host. Converts an explicit video detail into the shared
// track model without loading playlist scoring or the lexicon index.
import {toTrack} from '../src/services/collectionTrack'

export function convertQueueTrack({op, details, source}) {
  if (op !== 'direct') throw Error('Unsupported queue track operation')
  const detail = details[0]
  const part = detail.parts.find(p => (source.partId ? String(p.cid) === source.partId : !source.part || source.part === p.page))
  if (part && part.cid > 0 && detail.bvid === source.videoId) return toTrack(detail, part)
  return null
}

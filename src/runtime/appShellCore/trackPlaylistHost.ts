import {clearTrackActions, clearTrackPlaylistSelection, useTrackActions} from '../../features/library/trackActionStore'
import {useAccountChangingReset} from './accountSession'

/**
 * Headless host hook for shared `chooseTrackPlaylist` / `chooseVideoPlaylist`
 * requests (e.g., `EntryList` "加入歌单…"). Clears automatically when the active
 * account session changes.
 */
export function useSharedPlaylistSelection() {
  const adding = useTrackActions(state => state.adding)
  useAccountChangingReset(clearTrackActions)
  return {
    adding,
    close: clearTrackPlaylistSelection
  }
}

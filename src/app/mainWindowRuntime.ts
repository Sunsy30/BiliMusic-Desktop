import type {QueryClient} from '@tanstack/react-query'
import {startAutomaticLyrics} from '../features/lyrics/automaticLyrics'
import {startCreatorQueue} from '../features/player/creatorQueue'
import {startPreloadingNextTrack} from '../features/player/preloadNextTrack'
import {startFloatingLyrics} from '../features/lyrics/floatingLyricsRuntime'
import {startListeningStatistics} from '../features/player/listeningStatistics'
import {installAccountQueryScope} from '../services/queryKeys'
import {startCloudSync} from '../features/sync/librarySync'
import {startUpdateChecks} from '../services/updates'
import {startMusicLexiconChecks} from '../services/musicLexicon'
import {startFeedbackUpdateChecks} from '../services/feedbackUpdates'
import {installPluginMaintenance} from '../services/pluginRegistry'
import {installExtensionHost} from '../features/plugins/host'
import {installMcpHostBridge} from '../features/mcp/hostBridge'
import {installMcpConfirmBridge} from '../features/mcp/confirmBridge'
import {installMcpServiceRestore} from '../services/mcp'
import {installSafeAreaPlugins} from '../features/plugins/safeAreaRuntime'
import {installLocalPlayback} from './localPlayback'

export function installMainWindowRuntime(client: QueryClient) {
  const stop = [
    installAccountQueryScope(client),
    installLocalPlayback(client),
    startUpdateChecks(),
    startMusicLexiconChecks(),
    startFeedbackUpdateChecks(),
    installSafeAreaPlugins(),
    installPluginMaintenance(),
    installExtensionHost(),
    installMcpHostBridge(),
    installMcpConfirmBridge(),
    startCloudSync(client),
    startAutomaticLyrics(),
    startListeningStatistics(),
    startPreloadingNextTrack(),
    startCreatorQueue(),
    startFloatingLyrics(),
    installMcpServiceRestore()
  ]
  return () => {
    while (stop.length) stop.pop()?.()
  }
}

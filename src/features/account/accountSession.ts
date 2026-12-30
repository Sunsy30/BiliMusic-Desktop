import type {QueryClient} from '@tanstack/react-query'
import {logoutBilibili} from '../../services/desktopApi'
import {accountQueryFilter, resetAccountQueries} from '../../services/queryKeys'
import {resetPlayerForAccount} from '../player/playerStore'

export type AccountSessionDeps = {
  readonly logoutBilibili?: () => Promise<void>
  readonly resetPlayerForAccount?: () => Promise<void>
  readonly resetAccountQueries?: (client: QueryClient) => Promise<void>
  readonly dispatchEvent?: (event: Event) => boolean
}

/**
 * Atomically logs out the active Bilibili account across both shells:
 * 1. Completes `logoutBilibili()` first so the backend sync gate, database,
 *    and cookie jar switch to guest before `accountEpoch` advances.
 * 2. Only after logout succeeds: cancels in-flight account queries, resets
 *    player state (advancing `accountEpoch` and firing `bilimusic-account-changing`),
 *    resets account queries, and broadcasts `bilimusic-account-changed` and
 *    `bilimusic-sync-configured`.
 */
export async function logoutAccountSession(client: QueryClient, deps: AccountSessionDeps = {}): Promise<void> {
  const logout = deps.logoutBilibili ?? logoutBilibili
  const resetPlayer = deps.resetPlayerForAccount ?? resetPlayerForAccount
  const resetQueries = deps.resetAccountQueries ?? resetAccountQueries
  const dispatch = deps.dispatchEvent ?? (event => window.dispatchEvent(event))

  await logout()
  await client.cancelQueries(accountQueryFilter)
  await resetPlayer()
  await resetQueries(client)
  dispatch(new Event('bilimusic-account-changed'))
  dispatch(new Event('bilimusic-sync-configured'))
}

/**
 * Completes an authenticated login transition after the backend has already
 * switched the active account session.
 */
export async function completeAuthenticatedAccountSwitch(client: QueryClient, deps: Omit<AccountSessionDeps, 'logoutBilibili'> = {}): Promise<void> {
  const resetPlayer = deps.resetPlayerForAccount ?? resetPlayerForAccount
  const resetQueries = deps.resetAccountQueries ?? resetAccountQueries
  const dispatch = deps.dispatchEvent ?? (event => window.dispatchEvent(event))

  await client.cancelQueries(accountQueryFilter)
  await resetPlayer()
  await resetQueries(client)
  dispatch(new Event('bilimusic-account-changed'))
  dispatch(new Event('bilimusic-sync-configured'))
}

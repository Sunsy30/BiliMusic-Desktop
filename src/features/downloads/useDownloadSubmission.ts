import {useState} from 'react'
import {useQueryClient} from '@tanstack/react-query'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/desktopApi'
import {startDownloadBatch, useDownloadBatch} from './downloadBatch'
import {rememberedDownloadOptions, saveDownloadPreferences} from './downloadOptions'
import {clearDownloadRequest, useDownloadRequest, type DownloadOptions, type DownloadRequest} from './downloadRequest'

export function useDownloadSubmission(request: DownloadRequest, batchOptions: Pick<DownloadOptions, 'skipExisting' | 'retryDirectories'>) {
  const client = useQueryClient()
  const epoch = accountEpoch()
  const [options, setOptions] = useState(rememberedDownloadOptions)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const current = () => epoch === accountEpoch() && useDownloadRequest.getState().request === request

  const close = () => {
    if (!starting) clearDownloadRequest(request)
  }
  const submit = async () => {
    if (starting || !current()) return
    setStarting(true)
    setError('')
    try {
      const started = await startDownloadBatch(request.tracks, client, {...options, directory: request.directory, ...batchOptions})
      if (!current()) return
      if (started) {
        saveDownloadPreferences(options)
        clearDownloadRequest(request)
      } else if (useDownloadBatch.getState().busy) setError('所选歌曲已在下载队列中')
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    } finally {
      if (current()) setStarting(false)
    }
  }
  return {options, setOptions, starting, error, close, submit}
}

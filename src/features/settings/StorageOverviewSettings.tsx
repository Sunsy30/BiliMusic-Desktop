import {useQuery} from '@tanstack/react-query'
import {invoke} from '@tauri-apps/api/core'
import {useState} from 'react'
import {HardDrive} from '../../shared/icons'
import type {StorageOverview_Serialize as StorageOverview} from '../../services/bindings.gen'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {SettingsDisclosure} from './SettingsDisclosure'
import {StorageOverviewContent} from './StorageOverviewContent'

export function StorageOverviewSettings() {
  const [open, setOpen] = useState(false)
  const query = useQuery({
    queryKey: ['storage-overview'],
    queryFn: () => invoke<StorageOverview>('storage_overview'),
    enabled: open && inDesktopShell,
    networkMode: 'always',
    staleTime: 0,
    retry: false
  })
  return (
    <SettingsDisclosure icon={<HardDrive />} title="存储空间" description="查看磁盘剩余空间与应用占用" onToggle={setOpen}>
      <StorageOverviewContent data={query.data} loading={query.isPending} error={query.error ? commandErrorMessage(query.error) : undefined} refreshing={query.isFetching} onRefresh={() => void query.refetch()} />
    </SettingsDisclosure>
  )
}

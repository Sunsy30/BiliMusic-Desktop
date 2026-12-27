import {useEffect, useState} from 'react'
import type {IconThemeDocument} from '../../../packages/plugin-sdk/theme.mjs'
import {iconThemeKey, readExtensionIconTheme} from '../../services/extensionIconTheme'
import {usePluginStore} from '../../services/pluginRegistry'
import {Heart, Home, Library, ListMusic, Pause, Play, Search, Settings, SkipBack, SkipForward} from '../../shared/icons'
import {Select} from '../../shared/Select'

export function PluginIconThemeChoices({plugin, galleryVersion, galleryIcon}: Readonly<{plugin: string; galleryVersion?: string; galleryIcon?: {id: string; theme: IconThemeDocument}}>) {
  const row = usePluginStore(state => state.snapshot?.installed.find(item => item.package.id === plugin))
  const selection = usePluginStore(state => state.snapshot?.selectedIconTheme)
  const busy = usePluginStore(state => state.busy)
  const error = usePluginStore(state => (state.errorSource === 'icon-theme' ? state.error : undefined))
  const declarations = row?.manifest?.contributes?.iconThemes
  const version = row?.package.version
  const [choice, setChoice] = useState<string>()
  const gallery = Boolean(galleryVersion && galleryVersion === version && (!galleryIcon || declarations?.some(theme => theme.id === galleryIcon.id)))
  const id = gallery ? galleryIcon?.id : (declarations?.find(theme => theme.id === (choice ?? (selection?.plugin === plugin ? selection.id : undefined)))?.id ?? declarations?.[0]?.id)
  const [preview, setPreview] = useState<{key: string; document?: IconThemeDocument}>()
  const key = `${plugin}:${version}:${id}`

  useEffect(() => {
    if (gallery || !id || !version) return
    let current = true
    void readExtensionIconTheme({plugin, id, version}, true).then(
      document => {
        if (current) return setPreview({key, document})
        return undefined
      },
      () => {
        if (current) setPreview({key})
      }
    )
    return () => {
      current = false
    }
  }, [gallery, id, key, plugin, row, version])

  if (!row || !id || !declarations?.length) return null
  const installedTheme = preview?.key === key ? preview.document : undefined
  const theme = gallery ? galleryIcon?.theme : installedTheme
  const selected = row.enabled && iconThemeKey(selection) === iconThemeKey({plugin, id})

  return (
    <section className="plugin-section">
      <h3>图标风格</h3>
      <div className="plugin-icon-theme-actions">
        {!gallery && declarations.length > 1 && <Select wrapLabels label="预览图标风格" data-focus="plugin-preview-icon-theme" value={id} options={declarations.map(item => ({value: item.id, label: item.title}))} onChange={setChoice} />}
        <button className="plugin-secondary" type="button" data-focus="plugin-apply-icon-theme" disabled={Boolean(busy) || (!selected && !theme)} onClick={() => void usePluginStore.getState().selectIconTheme(selected ? null : {plugin, id})}>
          {selected ? '恢复默认图标' : '使用此图标风格'}
        </button>
      </div>
      {theme && !gallery && (
        <div className="plugin-icon-theme-preview" role="img" aria-label="图标预览，含播放控制、喜欢、导航、搜索与设置">
          <Play theme={theme} />
          <Pause theme={theme} />
          <SkipBack theme={theme} />
          <SkipForward theme={theme} />
          <Heart theme={theme} />
          <Heart theme={theme} active className="liked" />
          <Home theme={theme} />
          <Library theme={theme} />
          <Search theme={theme} />
          <ListMusic theme={theme} />
          <Settings theme={theme} />
        </div>
      )}
      {preview?.key === key && !theme && <p>图标预览暂不可用</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

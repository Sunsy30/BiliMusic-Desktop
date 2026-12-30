import {useEffect, useState, type CSSProperties} from 'react'
import {LoaderCircle} from '../../shared/icons'
import {FloatingLyricsColors} from '../lyrics/FloatingLyricsColors'
import {FloatingLyricMarquee} from '../lyrics/FloatingLyricMarquee'
import {FloatingCenteredLines} from '../lyrics/FloatingCenteredLines'
import {SettingsDisclosure} from './SettingsDisclosure'
import {floatingBackgroundTones, floatingLanguages, resolveFloatingBackgroundTone, useFloatingPreferences} from '../../services/floatingLyricsPreferences'
import {floatingCapability, setFloatingLyrics, useFloatingLyrics, type FloatingCapability} from '../../services/floatingLyrics'
import {isMobile, isOHOS, isAndroid} from '../../services/platform'
import {commandErrorMessage} from '../../services/desktopApi'

// Centered original preview uses several short sentences so packing and true centering are visible.
const previewFlowLines = [
  {timeMs: 0, text: '起风了', translation: 'The wind rises'},
  {timeMs: 1200, text: '听', translation: 'Listen'},
  {timeMs: 1800, text: '风的声音', translation: 'The sound of wind'},
  {timeMs: 2400, text: '向前走', translation: 'Keep walking on'},
  {timeMs: 3000, text: '慢慢听', translation: 'Listen slowly'}
]
function previewLine(language: string) {
  if (language === 'romanization') return '春の風'
  if (language === 'bilingual') return 'The wind rises'
  return language === 'translation' ? 'Listen closely' : '慢慢听'
}
export function FloatingLyricsSettings() {
  const {enabled, busy, error} = useFloatingLyrics()
  const {fontSize, locked, showUnlockButton, activeColor, inactiveColor, alignment, language, background, backgroundTone, backgroundOpacity, update} = useFloatingPreferences()
  const [capability, setCapability] = useState<FloatingCapability | null>(null)
  useEffect(() => {
    let alive = true
    void floatingCapability()
      .then(value => {
        if (alive) setCapability(value)
      })
      .catch(cause => {
        if (alive) setCapability({supported: false, enabled: false, reason: commandErrorMessage(cause)})
      })
    return () => {
      alive = false
    }
  }, [])
  const description = capability && !capability.supported ? capability.reason || '此系统暂不支持' : isOHOS ? '通过系统桌面歌词显示' : '在其他窗口上方显示歌词'
  const fontSupported = capability?.supported && capability.fontSizeSupported !== false
  const colorSupported = capability?.supported && capability.colorSupported !== false && !isOHOS
  const alignmentSupported = capability?.supported && (!isMobile || isAndroid)
  const backdropSupported = !isOHOS && (!isMobile || isAndroid)
  const previewBackgroundTone = backdropSupported && background ? resolveFloatingBackgroundTone(activeColor, inactiveColor, backgroundTone) : undefined
  return (
    <SettingsDisclosure
      icon={
        <span className="floating-lyrics-icon" aria-hidden="true">
          词
        </span>
      }
      title="悬浮歌词"
      description={`${enabled ? '已开启 · ' : ''}${description}`}
    >
      <div className="floating-settings-content">
        <div className="floating-enable-setting">
          <button type="button" className="auto-resume-switch" role="switch" aria-checked={enabled} aria-labelledby="floating-lyrics-label" disabled={busy || !capability?.supported} onClick={() => void setFloatingLyrics(!enabled)}>
            {busy ? <LoaderCircle size={16} className="spin" /> : <span aria-hidden="true" />}
          </button>
          <strong id="floating-lyrics-label">开启悬浮歌词</strong>
          <small>{!capability ? '正在检查…' : enabled ? '已开启' : '已关闭'}</small>
        </div>
        {capability?.supported && (fontSupported || colorSupported) && (
          <div className="floating-settings-layout">
            <div className="floating-settings-row">
              <div className="floating-settings-preview" aria-label="悬浮歌词样式预览" style={{'--preview-active': activeColor, '--preview-inactive': inactiveColor, '--preview-font-size': `${fontSize}px`, '--floating-background-opacity': String(backgroundOpacity / 100)} as CSSProperties}>
                <small>样式预览</small>
                <div className="floating-preview-stage" data-background={(backdropSupported && background) || undefined} data-background-tone={previewBackgroundTone}>
                  {alignment === 'center' && language !== 'romanization' ? (
                    <FloatingCenteredLines
                      lines={previewFlowLines}
                      timeMs={1300}
                      fontSize={fontSize}
                      identityPrefix="preview-flow"
                      language={language === 'translation' || language === 'bilingual' ? language : 'original'}
                      className="floating-lyric-lines floating-preview-lines"
                      style={{'--floating-font-size': `${fontSize}px`, '--floating-active': activeColor, '--floating-inactive': inactiveColor} as CSSProperties}
                    />
                  ) : (
                    <div className="floating-preview-lines" data-reading={language === 'romanization' || undefined}>
                      <FloatingLyricMarquee identity="preview-first" active={false} timeMs={0} centerSlot={alignment === 'center' && language !== 'romanization' ? 0 : undefined}>
                        <p>
                          {language === 'romanization' && 'haru no kaze'}
                          {language === 'translation' && 'The wind rises'}
                          {language !== 'romanization' && language !== 'translation' && (
                            <>
                              <span>起风</span>了
                            </>
                          )}
                        </p>
                      </FloatingLyricMarquee>
                      <FloatingLyricMarquee identity="preview-next" active={false} timeMs={0} centerSlot={alignment === 'center' && language !== 'romanization' ? 1 : undefined}>
                        <p>{language === 'romanization' ? <span>{previewLine(language)}</span> : previewLine(language)}</p>
                      </FloatingLyricMarquee>
                    </div>
                  )}
                </div>
              </div>
              {colorSupported && (
                <div className="floating-palette-setting">
                  <span>歌词配色</span>
                  <FloatingLyricsColors showPresetNames activeColor={activeColor} inactiveColor={inactiveColor} update={update} />
                </div>
              )}
            </div>
            {(alignmentSupported || fontSupported) && (
              <div className="floating-settings-row floating-settings-options">
                {alignmentSupported && (
                  <div className="floating-settings-choice-groups">
                    <div className="floating-palette-setting">
                      <span>歌词对齐</span>
                      <div className="floating-choice-options floating-alignment-options" role="group" aria-label="歌词对齐">
                        <button type="button" className="ui-btn ui-btn-ghost" aria-pressed={alignment === 'edges'} onClick={() => update({alignment: 'edges'})}>
                          两端
                        </button>
                        <button type="button" className="ui-btn ui-btn-ghost" aria-pressed={alignment === 'center'} onClick={() => update({alignment: 'center'})}>
                          居中
                        </button>
                      </div>
                    </div>
                    <div className="floating-palette-setting">
                      <span>歌词语言</span>
                      <div className="floating-choice-options floating-language-options" role="group" aria-label="悬浮歌词语言">
                        {floatingLanguages
                          .filter(item => !isMobile || isAndroid || item.id !== 'romanization')
                          .map(item => (
                            <button key={item.id} type="button" className="ui-btn ui-btn-ghost" aria-pressed={language === item.id} onClick={() => update({language: item.id})}>
                              {item.label}
                            </button>
                          ))}
                      </div>
                    </div>
                  </div>
                )}
                {fontSupported && (
                  <label className="floating-font-setting">
                    <span>
                      歌词字号
                      <output>
                        {fontSize}
                        <small>px</small>
                      </output>
                    </span>
                    <input aria-label="悬浮歌词字号" type="range" min="18" max="48" step="2" value={fontSize} style={{'--range-fill': `${((fontSize - 18) / 30) * 100}%`} as CSSProperties} onChange={event => update({fontSize: Number(event.target.value)})} />
                  </label>
                )}
              </div>
            )}
            {backdropSupported && (
              <div className="floating-settings-backdrop">
                <label className="floating-backdrop-toggle">
                  <input type="checkbox" aria-label="开启歌词背景" checked={background} onChange={event => update({background: event.target.checked})} />
                  <span>
                    歌词背景<small>给歌词区域加圆角半透明底板，提升可读性</small>
                  </span>
                </label>
                <div className="floating-backdrop-options" data-disabled={!background || undefined}>
                  <div className="floating-palette-setting">
                    <span>背景明暗</span>
                    <div className="floating-choice-options floating-background-tones" role="group" aria-label="歌词背景明暗">
                      {floatingBackgroundTones.map(item => (
                        <button key={item.id} type="button" className="ui-btn ui-btn-ghost" aria-pressed={backgroundTone === item.id} disabled={!background} onClick={() => update({backgroundTone: item.id})}>
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <label className="floating-font-setting">
                    <span>
                      背景不透明度
                      <output>
                        {backgroundOpacity}
                        <small>%</small>
                      </output>
                    </span>
                    <input aria-label="歌词背景不透明度" type="range" min="20" max="85" step="1" value={backgroundOpacity} disabled={!background} style={{'--range-fill': `${((backgroundOpacity - 20) / 65) * 100}%`} as CSSProperties} onChange={event => update({backgroundOpacity: Number(event.target.value)})} />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}
        {capability?.supported && !fontSupported && !colorSupported && <p className="floating-settings-note">字号与配色由系统桌面歌词管理。</p>}
        {capability?.supported && capability.lockSupported !== false && (
          <label className="floating-lock-setting">
            <input type="checkbox" aria-label="锁定悬浮歌词位置" checked={locked} onChange={event => update({locked: event.target.checked})} />
            <span>
              锁定位置<small>{locked ? (isAndroid ? (showUnlockButton ? '触碰屏幕后，可点击歌词旁的图标解锁' : '解锁按钮已隐藏，请在这里取消锁定') : isMobile ? '点击歌词旁的解锁图标，也可在这里解锁' : '已锁定，悬停歌词可解锁') : isMobile ? '固定歌词位置，防止误拖动' : '歌词区域可点击穿透，悬停时显示解锁按钮'}</small>
            </span>
          </label>
        )}
        {isAndroid && capability?.supported && capability.lockSupported !== false && (
          <label className="floating-lock-setting">
            <input type="checkbox" checked={showUnlockButton} onChange={event => update({showUnlockButton: event.target.checked})} />
            <span>
              显示解锁按钮<small>{showUnlockButton ? '触碰屏幕后显示，闲置 4 秒后隐藏' : '隐藏后，请回到此处取消“锁定位置”以解锁歌词'}</small>
            </span>
          </label>
        )}
        {capability && !capability.supported && <p className="floating-settings-note">{description}</p>}
        {error && (
          <p className="settings-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </SettingsDisclosure>
  )
}

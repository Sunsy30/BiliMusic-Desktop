import {useArtworkUrl} from './useArtworkUrl'
import {ResourceArtwork} from './ResourceArtwork'
import type {ArtworkSource} from './artworkQueue'
import {Music2} from './icons'
import {useState, type ReactNode, type Ref, type SyntheticEvent} from 'react'
import {artworkThumbnail} from './artworkThumbnail'

type ArtworkProps = {
  readonly resource?: ArtworkSource
  readonly src?: string
  readonly className?: string
  readonly fallback?: ReactNode
  readonly adaptAspect?: boolean
  readonly variant?: 'thumbnail' | 'progressive'
  readonly onAspectRatio?: (ratio: number) => void
  readonly imageOverlay?: ReactNode
  readonly elementRef?: Ref<HTMLSpanElement>
  readonly onError?: () => void
  readonly visualRole?: 'artwork' | 'avatar' | 'title' | 'container'
  readonly visualKey?: string
  readonly visualSession?: string
}
export function Artwork(props: ArtworkProps) {
  if (props.resource) return <ResourceArtwork source={props.resource} className={props.className} fallback={props.fallback ?? <Music2 aria-hidden="true" />} onError={props.onError} visualRole={props.visualRole} visualKey={props.visualKey} visualSession={props.visualSession} variant={props.variant} />
  if (props.src?.startsWith('local:music:')) return <LocalArtwork {...props} />
  return <SourceArtwork {...props} />
}
function LocalArtwork(props: ArtworkProps) {
  const src = useArtworkUrl(props.src)
  return <SourceArtwork {...props} src={src} />
}
function SourceArtwork({src, className = '', fallback = <Music2 aria-hidden="true" />, adaptAspect = false, variant, onAspectRatio, imageOverlay, elementRef, onError, visualRole, visualKey, visualSession}: ArtworkProps) {
  const normalized = src?.replace(/^(?:http:)?\/\//, 'https://')
  const progressive = variant === 'progressive'
  const thumbnail = variant ? artworkThumbnail(normalized) : undefined
  const [failed, setFailed] = useState<string | undefined>()
  const [failedThumbnail, setFailedThumbnail] = useState<string>()
  const [wideImage, setWideImage] = useState<string>()
  const [loaded, setLoaded] = useState<string>()
  const [previewLoaded, setPreviewLoaded] = useState<string>()
  const availableThumbnail = thumbnail && failedThumbnail !== thumbnail ? thumbnail : undefined
  const mainSrc = variant === 'thumbnail' && availableThumbnail ? availableThumbnail : normalized
  // Lazy images can use their laid-out width (sizes=auto). Older engines
  // use the row-size fallback. Never supply alternate URLs for signed art.
  const larger = variant === 'thumbnail' && availableThumbnail ? artworkThumbnail(normalized, 'preview') : undefined
  const qq = larger?.startsWith('https://y.gtimg.cn/')
  const hasImage = Boolean(mainSrc && failed !== mainSrc)
  const showPreview = progressive && Boolean(availableThumbnail)
  const fullReady = progressive && hasImage && loaded === mainSrc
  const previewReady = showPreview && previewLoaded === availableThumbnail
  const reportRatio = ({currentTarget}: SyntheticEvent<HTMLImageElement>) => {
    const {naturalWidth, naturalHeight} = currentTarget
    if (!naturalWidth || !naturalHeight) return
    const ratio = naturalWidth / naturalHeight
    if (adaptAspect) setWideImage(ratio > 1.2 ? normalized : undefined)
    onAspectRatio?.(ratio)
  }
  return (
    <span
      ref={elementRef}
      className={`artwork ${className}`}
      data-artwork-fit={adaptAspect ? 'natural' : undefined}
      data-reveal-on-load={progressive || undefined}
      data-artwork-loaded={fullReady || undefined}
      data-artwork-preview-loaded={previewReady || undefined}
      data-artwork-wide={adaptAspect && (hasImage || previewReady) && wideImage === normalized ? true : undefined}
      data-visual-role={visualRole}
      data-visual-key={visualKey}
      data-visual-session={visualSession}
      data-theme-part="cover"
      data-theme-variant={visualRole === 'avatar' ? 'avatar' : variant === 'thumbnail' ? 'thumbnail' : 'artwork'}
    >
      {progressive ? <span className="artwork-placeholder">{fallback}</span> : !hasImage && fallback}
      {showPreview && (
        <img
          key={availableThumbnail}
          className="artwork-preview"
          src={availableThumbnail}
          alt=""
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={event => {
            setPreviewLoaded(availableThumbnail)
            if (!fullReady) reportRatio(event)
          }}
          onError={() => setFailedThumbnail(availableThumbnail)}
        />
      )}
      {hasImage && (
        <img
          key={mainSrc}
          className={progressive ? 'artwork-original' : undefined}
          src={mainSrc}
          sizes={larger ? 'auto, 64px' : undefined}
          srcSet={larger ? `${availableThumbnail} ${qq ? 150 : 160}w, ${larger} ${qq ? 300 : 320}w` : undefined}
          alt=""
          loading={progressive ? 'eager' : 'lazy'}
          decoding="async"
          referrerPolicy="no-referrer"
          fetchPriority={showPreview ? 'low' : undefined}
          onError={() => {
            if (mainSrc === availableThumbnail) setFailedThumbnail(availableThumbnail)
            else {
              setFailed(mainSrc)
              onError?.()
            }
          }}
          onLoad={
            adaptAspect || onAspectRatio || progressive
              ? event => {
                  if (progressive) setLoaded(mainSrc)
                  reportRatio(event)
                }
              : undefined
          }
        />
      )}
      {hasImage && imageOverlay}
    </span>
  )
}

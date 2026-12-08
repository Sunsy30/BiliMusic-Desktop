export interface ReleaseAsset {
  releaseUrl?: string
  size?: number
  sha256?: string
}

export type AssetFetcher = (url: URL, init: {redirect: 'manual'; signal: AbortSignal}) => Promise<Response>

export function validateReleaseUrl(value: unknown, redirect?: boolean): URL
export function downloadReleaseAsset(asset: ReleaseAsset, fetchAsset?: AssetFetcher): Promise<Uint8Array>

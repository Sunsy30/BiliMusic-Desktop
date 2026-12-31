import jsQR from 'jsqr'

export type QrImageData = {
  readonly data: Uint8ClampedArray<ArrayBuffer>
  readonly width: number
  readonly height: number
}

/**
 * Decodes one QR code from an RGBA frame.
 *
 * Import this module lazily when the scan dialog opens so jsQR stays out of the
 * first-screen bundle. Replacing the decoder only needs a new implementation of
 * this function.
 */
export function decodeQr(imageData: QrImageData): string | null {
  return jsQR(imageData.data, imageData.width, imageData.height, {inversionAttempts: 'dontInvert'})?.data ?? null
}

// Chromium 66 does not always report RAM. Constrain speculation, never data or visible image quality.
export function listResources(large: boolean, gib?: number) {
  return large && !(gib && gib > 2) ? {overscan: 4, margin: '120px', jobs: 4, perPlugin: 2, idle: 24, idleBytes: 8 * 1024 * 1024} : {overscan: 8, margin: '240px', jobs: 8, perPlugin: 4, idle: 128, idleBytes: Infinity}
}
export const resources = listResources(import.meta.env?.VITE_BILIMUSIC_EDITION === 'large-screen', typeof navigator === 'undefined' ? undefined : (navigator as Navigator & {deviceMemory?: number}).deviceMemory)

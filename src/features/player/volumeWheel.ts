export function stepVolumeFromWheel(current: number, deltaY: number, step = 0.05): number | null {
  if (deltaY === 0) return null
  const next = current + (deltaY < 0 ? step : -step)
  return Math.round(Math.max(0, Math.min(1, next)) * 100) / 100
}

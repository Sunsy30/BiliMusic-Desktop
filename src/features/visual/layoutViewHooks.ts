import {useEffect, useState} from 'react'

export type SafeAreaInsets = {readonly top: number; readonly right: number; readonly bottom: number; readonly left: number}

const EMPTY_SAFE_AREA: SafeAreaInsets = {top: 0, right: 0, bottom: 0, left: 0}

function readSafeArea(): SafeAreaInsets {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return EMPTY_SAFE_AREA
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => {
    const value = Number.parseFloat(style.getPropertyValue(name))
    return Number.isFinite(value) && value > 0 ? value : 0
  }
  return {top: read('--safe-area-top'), right: read('--safe-area-right'), bottom: read('--safe-area-bottom'), left: read('--safe-area-left')}
}

function sameSafeArea(left: SafeAreaInsets, right: SafeAreaInsets) {
  return left.top === right.top && left.right === right.right && left.bottom === right.bottom && left.left === right.left
}

export function useSafeArea() {
  const [area, setArea] = useState<SafeAreaInsets>(() => readSafeArea())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const read = () => {
      const next = readSafeArea()
      setArea(previous => (sameSafeArea(previous, next) ? previous : next))
    }
    read()
    window.addEventListener('resize', read)
    window.addEventListener('bilimusic-viewport', read)
    return () => {
      window.removeEventListener('resize', read)
      window.removeEventListener('bilimusic-viewport', read)
    }
  }, [])
  return area
}

export function useViewportWidth() {
  const [width, setWidth] = useState(() => (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0))
  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = () => setWidth(Number.isFinite(window.innerWidth) ? window.innerWidth : 0)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return width
}

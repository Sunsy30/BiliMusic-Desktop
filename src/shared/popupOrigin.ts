export function popupOrigin(x: number, y: number, left: number, top: number, width: number, height: number) {
  return `${x > left + width / 2 ? 'right' : 'left'} ${y > top + height / 2 ? 'bottom' : 'top'}`
}

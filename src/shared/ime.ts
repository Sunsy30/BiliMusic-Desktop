/** Detect active IME composition across Chromium, Firefox, and Safari/WebKit. */
export function isImeComposing(event: KeyboardEvent): boolean {
  // eslint-disable-next-line sonarjs/deprecation -- Safari/WebKit reports IME composition via keyCode 229 even when isComposing is false.
  return event.isComposing || event.key === 'Process' || event.keyCode === 229
}

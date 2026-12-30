// History contains inert values only. Never retain a live page, image element,
// event handler or a second tree for the duration of a navigation stack.
type Picture = {
  tag: string
  namespace: string | null
  attributes: [string, string][]
  children: (Picture | string)[]
  left: number
  top: number
}
const excluded = '[hidden], [inert], [role="dialog"], [role="menu"], .list-skeleton, .swipe-pane-placeholder, script, iframe, object, embed, style, link, source, video, audio'
function snapshot(node: Element, viewport: DOMRect): Picture {
  const attributes: [string, string][] = []
  for (const attr of node.attributes) {
    if (attr.name === 'id' || attr.name === 'autofocus' || attr.name.startsWith('on')) continue
    attributes.push([attr.name, attr.value])
  }
  if (node instanceof HTMLImageElement && node.complete && node.naturalWidth) attributes.push(['loading', 'eager'])
  const children: Picture['children'] = []
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      children.push(child.textContent ?? '')
      continue
    }
    if (!(child instanceof Element) || child.matches(excluded)) continue
    if (child.hasAttribute('data-index') || child.matches('[data-order-row],.result-card,.video-result-card,.library-gallery-item')) {
      const bounds = child.getBoundingClientRect()
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) {
        // Keep scroll geometry without walking or copying an offscreen row.
        children.push({tag: 'div', namespace: node.namespaceURI, attributes: [['style', 'height:' + bounds.height + 'px;transition:none']], children: [], left: 0, top: 0})
        continue
      }
    }
    children.push(snapshot(child, viewport))
  }
  return {tag: node.localName, namespace: node.namespaceURI, attributes, children, left: node.scrollLeft, top: node.scrollTop}
}
export function captureStagePreview(source: HTMLElement | null) {
  if (source) return snapshot(source, source.getBoundingClientRect())
}
function clearChildren(host: HTMLElement) {
  while (host.firstChild) host.removeChild(host.firstChild)
}

export function mountStagePreview(host: HTMLElement, preview?: Picture) {
  const scroll: [Element, number, number][] = []
  function create(value: Picture | string): Node {
    if (typeof value === 'string') return document.createTextNode(value)
    const element = document.createElementNS(value.namespace, value.tag)
    for (const [key, v] of value.attributes) element.setAttribute(key, v)
    for (const child of value.children) element.appendChild(create(child))
    if (value.left || value.top) scroll.push([element, value.left, value.top])
    return element
  }
  clearChildren(host)
  if (preview) host.appendChild(create(preview))
  for (const [node, x, y] of scroll) {
    node.scrollLeft = x
    node.scrollTop = y
  }
}

export function bindStagePreview(host: HTMLElement, preview?: Picture) {
  const show = () => mountStagePreview(host, preview)
  const clear = () => clearChildren(host)
  host.addEventListener('bm-preview-start', show)
  host.addEventListener('bm-preview-end', clear)
  return () => {
    host.removeEventListener('bm-preview-start', show)
    host.removeEventListener('bm-preview-end', clear)
    clear()
  }
}

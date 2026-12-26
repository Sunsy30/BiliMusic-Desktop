import './copy-command.js?v=1'
import {filterMarketPlugins, marketPlatforms, marketSearchParams, marketSorts, readMarketFilters} from './plugin-market-filters.js?v=1'

const registry = '/plugin-registry/'
const categories = new Map([
  ['theme', {label: '外观', symbol: '◒'}],
  ['recommendation', {label: '推荐', symbol: '♫'}],
  ['hot-search', {label: '热搜', symbol: '↗'}],
  ['tool', {label: '工具', symbol: '◇'}],
  ['provider', {label: '内容来源', symbol: '♫'}]
])
const platformNames = new Map([
  ['macos', 'macOS'],
  ['windows', 'Windows'],
  ['linux', 'Linux'],
  ['ios', 'iOS / iPadOS'],
  ['android', 'Android 手机 / 平板'],
  ['car', '车机 / TV'],
  ['harmony', '鸿蒙']
])
const permissionNames = new Map([['recommendation-account', '使用推荐服务的账号状态']])
const publisherName = '[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?'
const pluginName = `${publisherName}\\.${publisherName}`
const publisherPattern = new RegExp(`^${publisherName}$`)
const pluginPattern = new RegExp(`^${pluginName}$`)
const assetPattern = new RegExp(`^assets/${pluginName}/[a-z0-9][a-z0-9-]{0,63}\\.(?:png|jpe?g|webp)$`)

const heading = document.querySelector('#plugin-heading')
const title = document.querySelector('#plugin-title')
const intro = document.querySelector('#plugin-intro')
const searchBox = document.querySelector('#plugin-browse')
const form = document.querySelector('#plugin-form')
const query = document.querySelector('#plugin-query')
const categoryField = document.querySelector('#plugin-category')
const platformField = document.querySelector('#plugin-platform')
const sortField = document.querySelector('#plugin-sort')
const content = document.querySelector('#plugin-content')
const status = document.querySelector('#plugin-status')
const back = document.querySelector('#plugin-back')
const retry = document.querySelector('#plugin-retry')
const paths = location.pathname.split('/').filter(Boolean)
const authorPage = paths.length === 3 && paths[1] === 'authors'
const pluginPage = paths.length === 2
const marketPage = !authorPage && !pluginPage
for (const marketOnly of document.querySelectorAll('#plugin-market-actions, #plugin-developer')) {
  marketOnly.hidden = !marketPage
}
// Place the deep-linked guide before the async results so loading, retrying
// and updating statistics never shift it or require a second scroll.
if (marketPage && location.hash === '#plugin-developer') {
  searchBox.before(document.querySelector('#plugin-developer'))
}
let marketFilters = readMarketFilters(location.search, categories, query.maxLength)
let statistics
const numberFormat = new Intl.NumberFormat('zh-CN')
const compactNumberFormat = new Intl.NumberFormat('zh-CN', {notation: 'compact', maximumFractionDigits: 1})

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function link(label, href, className) {
  const node = element('a', className, label)
  node.href = href
  return node
}

function marketPath(subpath = '') {
  return '/plugins' + subpath + marketSearchParams(marketFilters)
}

function setStatus(message) {
  status.textContent = message
  status.hidden = !message
}

function authorLink(author, className) {
  return link(author.name, marketPath(`/authors/${author.id}`), className)
}

function ownershipBadge(plugin) {
  const organization = plugin.publisher.organization
  const official = organization?.id === 'bilimusic' && organization.official === true
  const badge = element('span', 'plugin-ownership-badge', official ? '官方' : '社区')
  badge.dataset.ownership = official ? 'official' : 'community'
  if (official && organization.name) badge.title = organization.name
  return badge
}

function httpsLink(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}

function isGitHubUsername(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 39) return false
  if (!/[a-z0-9]/i.test(value[0]) || !/[a-z0-9]/i.test(value.at(-1))) return false
  return /^[a-z0-9-]+$/i.test(value)
}

function pluginContacts(plugin, community) {
  const maintainers = plugin.maintainers ?? plugin.publisher.maintainers ?? []
  const repository = httpsLink(plugin.repository)
  const support = httpsLink(plugin.supportUrl)
  if (!maintainers.length && !repository && !support && !community) return undefined
  const block = element('section', 'plugin-contacts')
  block.append(element('h2', '', '维护与反馈'))
  const fields = element('dl', 'plugin-contact-fields')
  if (maintainers.length) {
    const people = element('ul', 'plugin-maintainers')
    for (const person of maintainers) {
      const github = isGitHubUsername(person.github) && `https://github.com/${person.github}`
      const href = github || httpsLink(person.url)
      const row = element('li')
      row.append(href ? link(person.name, href, 'plugin-link') : element('span', '', person.name))
      people.append(row)
    }
    const list = element('dd')
    list.append(people)
    fields.append(element('dt', '', '维护者'), list)
  }
  for (const [label, href] of [
    ['源码仓库', repository],
    ['问题反馈', support]
  ]) {
    if (!href) continue
    const row = element('dd')
    row.append(link(label === '源码仓库' ? '查看源码' : '前往反馈页', href, 'plugin-link'))
    fields.append(element('dt', '', label), row)
  }
  if (fields.childElementCount) block.append(fields)
  if (community) block.append(element('p', 'plugin-community-note', '由社区作者独立维护，功能建议与使用问题请优先前往插件仓库或反馈页联系维护者。'))
  return block
}

function pluginIcon(plugin) {
  const node = element('span', 'plugin-icon', categories.get(plugin.category)?.symbol || '♫')
  node.setAttribute('aria-hidden', 'true')
  node.dataset.category = plugin.category
  if (assetPattern.test(plugin.icon)) {
    const image = element('img')
    image.alt = ''
    image.src = registry + plugin.icon
    image.addEventListener('error', () => image.remove(), {once: true})
    node.append(image)
  }
  return node
}

function metricIcon(kind, filled = false) {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('fill', filled ? 'currentColor' : 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', kind === 'rating' ? '1.8' : '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const path = document.createElementNS(namespace, 'path')
  path.setAttribute('d', kind === 'rating' ? 'M12 2.8l2.8 5.7 6.3.9-4.5 4.4 1 6.2-5.6-3-5.6 3 1-6.2-4.5-4.4 6.3-.9L12 2.8z' : 'M12 3.5v11m-4-4 4 4 4-4M5 20h14')
  svg.append(path)
  return svg
}

function metricNumber(value) {
  const full = numberFormat.format(value)
  const display = value < 100_000 ? full : compactNumberFormat.format(value)
  const node = element('strong', 'plugin-metric-number', display)
  if (display !== full) node.title = full
  return node
}

function applyStatistics(node) {
  const id = node.dataset.pluginStats
  if (!statistics) return
  const downloads = statistics.counts[id] ?? 0
  const rating = statistics.ratings[id]
  if (!Number.isSafeInteger(downloads) || downloads < 0) return
  const hasRatings = rating && Number.isSafeInteger(rating.count) && rating.count > 0 && Number.isFinite(rating.average) && rating.average >= 1 && rating.average <= 5
  const score = element('span', 'plugin-metric plugin-rating')
  score.append(metricIcon('rating', hasRatings))
  if (hasRatings) {
    score.dataset.rated = ''
    score.setAttribute('role', 'group')
    score.setAttribute('aria-label', '平均评分及评分数')
    const count = rating.count < 100_000 ? numberFormat.format(rating.count) : compactNumberFormat.format(rating.count)
    score.append(element('strong', 'plugin-metric-number', rating.average.toFixed(1)), element('span', 'plugin-metric-label', `${count} 份`))
  } else {
    score.append(element('span', 'plugin-metric-label', '暂无评分'))
  }
  const total = element('span', 'plugin-metric plugin-download-count')
  total.append(metricIcon('download'), metricNumber(downloads), element('span', 'plugin-metric-label', '次下载'))
  node.replaceChildren(score, total)
  node.hidden = false
}

function pluginStatistics(plugin) {
  const node = element('div', 'plugin-statistics')
  node.dataset.pluginStats = plugin.id
  node.hidden = true
  applyStatistics(node)
  return node
}

async function loadStatistics(refreshMarket) {
  try {
    const response = await fetch('/api/v1/plugin-download-stats')
    if (!response.ok) return
    const result = await response.json()
    if (result.available !== true || !result.counts || !result.ratings) return
    statistics = result
    if (refreshMarket && marketFilters.sort !== 'recommended') refreshMarket()
    else document.querySelectorAll('[data-plugin-stats]').forEach(applyStatistics)
  } catch {
    // Browsing the registry is independent of the statistics service.
  }
}

function cards(plugins) {
  const list = element('ul', 'plugin-list')
  for (const plugin of plugins) {
    const card = element('li', 'plugin-card')
    const copy = element('div', 'plugin-card-copy')
    const name = element('h3')
    name.append(link(plugin.name, marketPath(`/${plugin.id}`), 'plugin-card-title'))
    const credit = element('div', 'plugin-card-credit')
    credit.append(authorLink(plugin.publisher, 'plugin-card-author'), ownershipBadge(plugin))
    copy.append(name, credit)
    if (plugin.description) copy.append(element('p', '', plugin.description))
    copy.append(pluginStatistics(plugin))
    card.append(pluginIcon(plugin), copy)
    list.append(card)
  }
  return list
}

function section(label) {
  const block = document.createElement('section')
  const heading = element('h2', '', label)
  block.append(heading)
  return block
}

function renderMarket(plugins) {
  if (!plugins.length) {
    setStatus('插件市场暂未发布插件。')
    return
  }
  searchBox.hidden = false
  const displayedCategories = new Map([...categories].filter(([id]) => plugins.some(plugin => plugin.category === id)))
  categoryField.replaceChildren(new Option('全部', ''), ...Array.from(displayedCategories, ([id, {label}]) => new Option(label, id)))
  platformField.replaceChildren(...Array.from(marketPlatforms, ([id, label]) => new Option(label, id)))
  sortField.replaceChildren(...Array.from(marketSorts, ([id, label]) => new Option(label, id)))

  let editingQuery = false
  function renderResults() {
    const matched = filterMarketPlugins(plugins, marketFilters, statistics)
    setStatus(matched.length ? '' : '没有找到匹配的插件。试试其他关键词或筛选条件。')
    content.replaceChildren(...(matched.length ? [cards(matched)] : []))
  }

  function restoreFilters() {
    marketFilters = readMarketFilters(location.search, displayedCategories, query.maxLength)
    query.value = marketFilters.q
    categoryField.value = marketFilters.category
    sortField.value = marketFilters.sort
    platformField.value = marketFilters.platform
    editingQuery = false
    renderResults()
  }

  function updateFilters(replace) {
    marketFilters = {q: query.value.trim(), sort: sortField.value, category: categoryField.value, platform: platformField.value}
    const next = marketPath()
    if (next !== location.pathname + location.search) {
      if (replace) history.replaceState(null, '', next)
      else history.pushState(null, '', next)
      renderResults()
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    updateFilters(editingQuery)
    editingQuery = false
  })
  query.addEventListener('input', () => {
    updateFilters(editingQuery)
    editingQuery = true
  })
  query.addEventListener('blur', () => {
    editingQuery = false
  })
  for (const field of [categoryField, sortField, platformField]) field.addEventListener('change', () => updateFilters(false))
  window.addEventListener('popstate', restoreFilters)
  restoreFilters()
  return renderResults
}

function renderRelease(release, latest) {
  const version = `v${release.version}`
  const block = element(latest ? 'div' : 'details', 'plugin-release')
  block.append(element(latest ? 'h3' : 'summary', '', version))
  const lines = element('ul')
  for (const change of release.changelog) lines.append(element('li', '', change))
  block.append(lines)
  return block
}

function installation(plugin) {
  const panel = element('aside')
  panel.append(element('h2', '', '在应用内安装'), element('p', '', '在「设置 → 插件」中搜索插件名称或编号。'))
  const id = element('code', 'plugin-id', plugin.id)
  const button = element('button', 'button', '复制插件编号')
  const feedback = element('p', 'plugin-sr-only')
  feedback.setAttribute('role', 'status')
  button.type = 'button'
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(plugin.id)
      feedback.textContent = '已复制插件编号。'
      button.textContent = '已复制'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(id)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      feedback.textContent = '已选中插件编号，请手动复制。'
      button.textContent = '已选中，等待复制'
    }
  })
  panel.append(id, button, feedback)

  const release = plugin.releases[0]
  const details = element('dl', 'plugin-details')
  const fields = [
    ['版本', release.version],
    ['最低版本', `BiliMusic ${release.minAppVersion}`],
    ['支持平台', release.platforms.map(platform => platformNames.get(platform) || platform).join('、')],
    ...(release.minWebView
      ? [
          [
            '页面 WebView',
            release.platforms
              .flatMap(platform => {
                const minimum = release.minWebView[platform]
                return minimum ? [`${platformNames.get(platform) || platform} ${minimum}+`] : []
              })
              .join('、')
          ]
        ]
      : []),
    [
      '权限',
      release.permissions
        .map(permission => {
          if (typeof permission === 'string') return permissionNames.get(permission) || permission
          const supported = permission.platforms?.map(platform => platformNames.get(platform) || platform).join('、')
          const scope = supported ? '（' + supported + '）' : ''
          return `${permissionNames.get(permission.name) || permission.name}${permission.required === false ? '（可选）' : ''}${scope}`
        })
        .join('、') || '无额外权限'
    ]
  ]
  for (const [label, value] of fields) details.append(element('dt', '', label), element('dd', '', value))
  panel.append(details)
  return panel
}

function renderPlugin(plugin) {
  if (!plugin) {
    renderMissing('找不到此插件', '它可能已下架。你可以返回市场查找其他插件。')
    return
  }
  showHeading(plugin.name)
  heading.classList.add('plugin-heading-detail')
  title.prepend(pluginIcon(plugin))
  const credit = element('div', 'plugin-attribution')
  const badge = ownershipBadge(plugin)
  credit.append(authorLink(plugin.publisher, 'plugin-link'), badge, pluginStatistics(plugin))
  heading.insertBefore(credit, intro)
  intro.textContent = plugin.description

  const layout = element('div', 'plugin-detail')
  const information = element('div', 'plugin-information')
  const contacts = pluginContacts(plugin, badge.dataset.ownership === 'community')
  if (contacts) layout.append(contacts)
  const screenshots = plugin.screenshots.filter(path => assetPattern.test(path))
  if (screenshots.length) {
    const preview = section('界面预览')
    const images = element('div', 'plugin-screenshots')
    screenshots.forEach((path, index) => {
      const image = element('img')
      image.alt = `${plugin.name}界面截图 ${index + 1}`
      image.loading = 'lazy'
      image.src = registry + path
      images.append(image)
      image.addEventListener(
        'error',
        () => {
          image.remove()
          if (!images.childElementCount) preview.remove()
        },
        {once: true}
      )
    })
    preview.append(images)
    information.append(preview)
  }
  const history = plugin.releases.filter(release => release.changelog.length)
  if (history.length) {
    const versions = section('更新记录')
    versions.append(...history.map((release, index) => renderRelease(release, index === 0)))
    information.append(versions)
  }
  layout.append(installation(plugin), information)
  content.replaceChildren(layout)
}

function renderAuthor(author, plugins) {
  if (!author) {
    renderMissing('找不到此作者', '作者可能已移除主页。你可以返回市场继续浏览。')
    return
  }
  showHeading(author.name)
  intro.textContent = author.description
  intro.hidden = !author.description
  if (typeof author.homepage === 'string' && /^https:\/\//i.test(author.homepage)) {
    const url = new URL(author.homepage)
    if (!url.username && !url.password) {
      const homepage = link('访问作者网站', url, 'plugin-link')
      homepage.rel = 'noopener noreferrer'
      heading.append(homepage)
    }
  }
  const authored = plugins.filter(plugin => plugin.author === author.id)
  if (!authored.length) {
    setStatus('该作者暂无已发布的插件。')
    return
  }
  content.replaceChildren(element('h2', 'plugin-author-title', '发布的插件'), cards(authored))
}

function showHeading(label) {
  document.title = `${label} · 插件市场 · BiliMusic`
  title.textContent = label
  heading.classList.remove('plugin-heading-market')
  back.href = marketPath()
  back.hidden = false
  setStatus('')
}

function renderMissing(label, message) {
  showHeading(label)
  intro.textContent = message
}

async function readMarketIndex(version) {
  const filename = version === 1 ? 'index.json' : `index-v${version}.json`
  const response = await fetch(registry + filename, {cache: 'no-cache'})
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Plugin index unavailable')
  const index = await response.json()
  if (index.schemaVersion !== version || !Number.isFinite(index.expiresAt) || index.expiresAt * 1000 <= Date.now()) {
    throw new Error('Invalid or expired plugin index')
  }
  return {index, version}
}

async function readOlderMarket() {
  for (const version of [3, 2, 1]) {
    const available = await readMarketIndex(version)
    if (available) return available
  }
  return null
}

async function loadMarket() {
  retry.hidden = true
  setStatus('正在加载插件目录…')
  try {
    const [newer, older] = await Promise.allSettled([readMarketIndex(4), readOlderMarket()])
    const current = newer.status === 'fulfilled' ? newer.value : null
    const legacy = older.status === 'fulfilled' ? older.value : null
    if (!current && !legacy) {
      if (newer.status === 'rejected' || older.status === 'rejected') throw new Error('Plugin index unavailable')
      setStatus('插件市场暂未发布插件。')
      return
    }
    const authors = new Map()
    const pluginsById = new Map()
    for (const published of [legacy, current].filter(Boolean)) {
      const {index, version} = published
      for (const author of index.authors) {
        if (publisherPattern.test(author.id)) authors.set(author.id, author)
      }
      const revoked = new Set((index.revoked || []).map(release => `${release.id}/${release.version}`))
      for (const item of index.plugins) {
        const plugin = version === 2 ? item.entry : item
        if (!pluginPattern.test(plugin.id)) continue
        const authoritativeDesktop = version === 3 && (current || newer.status === 'rejected')
        const releases = plugin.releases.filter(release => !revoked.has(`${plugin.id}/${release.version}`) && (!authoritativeDesktop || release.format !== 'bmplugin/1'))
        const prior = pluginsById.get(plugin.id)
        const combined = [...releases, ...(prior?.releases ?? [])]
        if (combined.length) pluginsById.set(plugin.id, {...plugin, category: plugin.category === 'integration' ? 'provider' : plugin.category, releases: combined})
      }
    }
    const plugins = Array.from(pluginsById.values()).flatMap(plugin => {
      const publisher = authors.get(plugin.author)
      return publisher ? [{...plugin, publisher, screenshots: plugin.screenshots || []}] : []
    })
    let refreshMarket
    if (authorPage) renderAuthor(authors.get(paths[2]), plugins)
    else if (pluginPage) renderPlugin(plugins.find(plugin => plugin.id === paths[1]))
    else refreshMarket = renderMarket(plugins)
    if (plugins.length) void loadStatistics(refreshMarket)
  } catch {
    setStatus('插件目录暂时无法加载，请稍后重试。')
    retry.hidden = false
  }
}

retry.addEventListener('click', loadMarket)
loadMarket()

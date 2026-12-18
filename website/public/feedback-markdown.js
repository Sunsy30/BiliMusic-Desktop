export const feedbackAdminApi = '/api/v1/admin/feedback'

export function feedbackImagePath(feedbackId, imageId) {
  return `${feedbackAdminApi}/${encodeURIComponent(feedbackId)}/images/${encodeURIComponent(imageId)}`
}

export const categories = {bug: '遇到问题', suggestion: '功能建议', copyright: '版权与权利反馈', other: '其他'}
export const resolutionLabels = {resolved: '用户已确认解决', unresolved: '用户反馈未解决'}
export const statuses = {new: '待处理', in_progress: '处理中', resolved: '已完成', closed: '已关闭'}
export const environmentLabels = {
  system: '系统',
  systemBuild: '系统构建',
  deviceModel: '设备型号',
  architecture: '应用架构',
  webview: 'WebView',
  webviewPackage: 'WebView 包',
  apiLevel: '系统 API',
  largeScreen: '应用形态'
}
export const diagnosticAreas = {playback: '播放', video: '视频', sync: '同步', download: '下载', startup: '启动', plugin: '插件', update: '更新'}
export const diagnosticOutcomes = {started: '开始', succeeded: '成功', failed: '失败', skipped: '跳过', cancelled: '取消'}
export const diagnosticFields = {
  code: '错误码',
  initialCode: '初始错误码',
  bvid: 'BV',
  cid: 'CID',
  source: '来源',
  origin: '入口',
  engine: '播放器',
  elapsedMs: '耗时（毫秒）',
  codec: '编码',
  actualQuality: '实际音质',
  requestedQuality: '请求音质',
  http: 'HTTP',
  bytes: '字节数',
  domain: '范围',
  pluginId: '插件 ID',
  pluginVersion: '插件版本'
}

export function feedbackLink(origin, id = '') {
  const url = new URL('/admin/feedback', origin)
  if (id) url.searchParams.set('id', id)
  return url
}

export function compareMessages(a, b) {
  return (a.created_at || '').localeCompare(b.created_at || '') || (a.id || '').localeCompare(b.id || '')
}

export function feedbackPlatform(item, fallback = '未知平台') {
  const platform = labelFor({'Android Large Screen': '车机 / TV', website: '网站', other: '其他'}, item.platform)
  return [hasValue(platform) ? platform : fallback, item.version].filter(hasValue).join(' / ')
}

function labelFor(labels, value) {
  return Object.hasOwn(labels, value) ? labels[value] : value
}

function hasValue(value) {
  return value != null && (typeof value !== 'string' || value.trim() !== '')
}

function inline(value) {
  return String(value)
    .split(/\r\n?|\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/[\\`*_[\]<>#&~!]/g, '\\$&')
}

function fields(entries) {
  return entries
    .filter(([, value]) => hasValue(value))
    .map(([label, value]) => `- ${label}：${inline(value)}`)
    .join('\n')
}

function literalBlock(value) {
  const body = value.replace(/\r\n?/g, '\n')
  let fenceLength = 3
  for (const run of body.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, run[0].length + 1)
  const fence = '`'.repeat(fenceLength)
  return `${fence}\n${body}\n${fence}`
}

function diagnosticRecord({at, build, event = {}}) {
  const time = hasValue(at) ? new Date(at) : null
  const values = [['时间', time && Number.isFinite(time.getTime()) ? time.toISOString() : at], ['模块', labelFor(diagnosticAreas, event.area)], ['阶段', event.step], ['结果', labelFor(diagnosticOutcomes, event.outcome)], ['版本', build], ...Object.entries(diagnosticFields).map(([key, label]) => [label, event[key]])]
  return values
    .filter(([, value]) => hasValue(value))
    .map(([label, value]) => `${label}：${inline(value)}`)
    .join(' · ')
}

export function formatFeedbackMarkdown(item, origin) {
  const blocks = [`# ${inline(hasValue(item.title) ? item.title : '反馈详情')}`]
  const add = (heading, content) => {
    if (content) blocks.push(heading, content)
  }

  const basics = fields([
    ['反馈编号', item.id],
    ['处理状态', labelFor(statuses, item.status)],
    ['分类', labelFor(categories, item.category)],
    ['使用平台与版本', feedbackPlatform(item, '')],
    ['提交时间', item.created_at],
    ['状态更新时间', item.status_changed_at]
  ])
  const contacts = fields([
    ['回复邮箱', item.contact_email],
    ['B 站 UID', item.bilibili_uid],
    ['其他联系方式', item.contact]
  ])
  const link = hasValue(item.id) ? `- 后台链接：<${feedbackLink(origin, item.id).href}>` : ''
  add('## 基础信息', [basics, link, contacts].filter(Boolean).join('\n'))

  blocks.push('## 反馈描述')
  if (hasValue(item.message)) blocks.push(literalBlock(item.message))
  const originalTitle = item.original_title === item.title ? undefined : item.original_title
  const originalCategory = item.original_category === item.category ? undefined : item.original_category
  const originalMessage = item.original_message === item.message ? undefined : item.original_message
  const originalFields = fields([
    ['原始标题', originalTitle],
    ['原始分类', labelFor(categories, originalCategory)]
  ])
  add('### 原始反馈', [originalFields, hasValue(originalMessage) && literalBlock(originalMessage)].filter(Boolean).join('\n\n'))

  const environment = item.environment || {}
  add(
    '## 设备环境',
    fields(
      Object.entries(environmentLabels).map(([key, label]) => {
        const value = environment[key]
        if (key === 'largeScreen' && typeof value === 'boolean') return [label, value ? '车机 / TV' : '普通版']
        return [label, value]
      })
    )
  )

  const diagnostic = item.diagnostic
  const records = (diagnostic?.records || []).map(diagnosticRecord).filter(Boolean)
  add('## 诊断记录', [fields([['operation', diagnostic?.operation]]), records.map((record, index) => `${index + 1}. ${record}`).join('\n')].filter(Boolean).join('\n\n'))

  const followUps = [...(item.follow_ups || [])].sort(compareMessages)
  const images = [...(item.images || []), ...followUps.flatMap(entry => entry.images || [])].filter(image => hasValue(image.id))
  if (hasValue(item.id) && images.length) {
    add(
      '## 截图',
      [
        `共 ${images.length} 张`,
        images
          .map((image, index) => {
            const url = new URL(feedbackImagePath(item.id, image.id), origin)
            return `${index + 1}. <${url.href}>`
          })
          .join('\n')
      ].join('\n\n')
    )
  }

  const resolutions = [...(item.resolutions || [])].sort((a, b) => (a.answeredAt || '').localeCompare(b.answeredAt || ''))
  add(
    '## 用户确认',
    resolutions
      .map(entry => {
        const result = labelFor(resolutionLabels, entry.answer)
        return [entryHeading(hasValue(result) ? result : '确认记录', entry.answeredAt), fields([['完成时间', entry.completedAt]]), hasValue(entry.reason) && literalBlock(entry.reason)].filter(Boolean).join('\n\n')
      })
      .join('\n\n')
  )

  const conversation = [...(item.replies || []).map(entry => ({entry, label: '开发者回复'})), ...followUps.map(entry => ({entry, label: '用户补充'}))].sort((a, b) => compareMessages(a.entry, b.entry))
  add(
    '## 反馈对话',
    conversation
      .map(({entry, label}) => {
        const attachments = fields([
          ['补充截图', entry.images?.length ? `${entry.images.length} 张` : undefined],
          ['补充诊断', entry.diagnostic?.records?.length ? `${entry.diagnostic.records.length} 条` : undefined]
        ])
        return [entryHeading(label, entry.created_at), hasValue(entry.body) && literalBlock(entry.body), attachments].filter(Boolean).join('\n\n')
      })
      .join('\n\n')
  )

  add(
    '## 内部备注',
    [...(item.notes || [])]
      .sort(compareMessages)
      .map(note => [entryHeading(hasValue(note.author) ? note.author : '备注', note.created_at), hasValue(note.body) && literalBlock(note.body)].filter(Boolean).join('\n\n'))
      .join('\n\n')
  )

  return blocks.join('\n\n') + '\n'
}

function entryHeading(label, time) {
  return '### ' + [label, time].filter(hasValue).map(inline).join(' · ')
}

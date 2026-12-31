import {useState} from 'react'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {type McpConfirmRequest, type McpConfirmRisk, useMcpConfirmStore} from './confirmBridge'
import './mcp-confirm.css'

const RISK_LABELS: Record<McpConfirmRisk, string> = {
  read: '只读',
  write: '写入',
  destructive: '不可逆',
  external: '对外'
}

const ARGUMENT_LIMIT = 2000

type McpArgumentView = {
  text: string
  total: number
  truncated: boolean
}

/** Formats the call arguments as selectable JSON; long values stay intact for expansion. */
function argumentView(value: McpConfirmRequest['arguments']): McpArgumentView | null {
  if (value === null || value === undefined) return null
  const text = JSON.stringify(value, null, 2)
  return {text, total: text.length, truncated: text.length > ARGUMENT_LIMIT}
}

function displayedArguments(view: McpArgumentView | null, expanded: boolean) {
  if (!view) return ''
  if (!view.truncated || expanded) return view.text
  return `${view.text.slice(0, ARGUMENT_LIMIT)}\n…`
}

function settle(id: number, approved: boolean) {
  useMcpConfirmStore.getState().settle(id, approved)
}

/** Asks the user before a tool call the host policy marks as confirmed. */
export function McpConfirmDialog() {
  const request = useMcpConfirmStore(state => state.pending[0])
  const [expandedId, setExpandedId] = useState<number | null>(null)
  if (!request) return null
  const view = argumentView(request.arguments)
  const expanded = expandedId === request.id
  const shown = displayedArguments(view, expanded)
  const resolved = request.resolved && Array.isArray(request.resolved.details) ? request.resolved : null
  return (
    <CollectionDialog key={request.id} trusted title="MCP 客户端请求调用工具" className="mcp-confirm-dialog" mobileSheet onClose={() => settle(request.id, false)}>
      <div className="mcp-confirm">
        <p className="mcp-confirm-lead">本机 MCP 客户端请求执行下面的工具。只有你允许后才会运行。</p>
        <dl className="mcp-confirm-facts">
          <div>
            <dt>工具</dt>
            <dd>
              <code>{request.tool}</code>
            </dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>{request.owner === 'builtin' ? 'BiliMusic 内置' : request.owner}</dd>
          </div>
          <div>
            <dt>风险</dt>
            <dd>
              <span className={`mcp-confirm-risk is-${request.risk}`}>{RISK_LABELS[request.risk] ?? request.risk}</span>
            </dd>
          </div>
        </dl>
        <p className="mcp-confirm-description">
          {request.title ? `${request.title}：` : ''}
          {request.description}
        </p>
        {resolved && (
          <section className="mcp-confirm-resolved" aria-label="解析后的目标">
            <h3>解析后的目标</h3>
            {resolved.title && <p className="mcp-confirm-resolved-title">{resolved.title}</p>}
            <dl className="mcp-confirm-resolved-details">
              {resolved.details.map((detail, index) => (
                <div key={`${detail.label}-${index}`}>
                  <dt>{detail.label}</dt>
                  <dd>{detail.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {view && (
          <>
            <pre className="mcp-confirm-arguments">{shown}</pre>
            {view.truncated && (
              <div className="mcp-confirm-arguments-meta">
                <span>{expanded ? `参数共 ${view.total} 字符，已显示完整内容` : `参数共 ${view.total} 字符，当前显示前 ${ARGUMENT_LIMIT} 字符`}</span>
                <button type="button" className="ui-btn ui-btn-ghost mcp-confirm-expand" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : request.id)}>
                  {expanded ? '收起完整参数' : '展开完整参数'}
                </button>
              </div>
            )}
          </>
        )}
        <p className="mcp-confirm-note">参数与解析后的目标只在本机显示，不会写入审计记录。拒绝、关闭窗口或超时都会取消这次调用。</p>
      </div>
      <footer>
        <button type="button" className="ui-btn ui-btn-secondary" data-dialog-autofocus onClick={() => settle(request.id, false)}>
          拒绝
        </button>
        <button type="button" className={`ui-btn ${request.risk === 'destructive' || request.risk === 'external' ? 'ui-btn-danger' : 'ui-btn-primary'}`} onClick={() => settle(request.id, true)}>
          允许
        </button>
      </footer>
    </CollectionDialog>
  )
}

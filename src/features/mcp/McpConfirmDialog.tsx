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

function argumentText(value: McpConfirmRequest['arguments']) {
  if (!value) return ''
  const text = JSON.stringify(value, null, 2)
  return text.length > ARGUMENT_LIMIT ? `${text.slice(0, ARGUMENT_LIMIT)}\n…` : text
}

function settle(id: number, approved: boolean) {
  useMcpConfirmStore.getState().settle(id, approved)
}

/** Asks the user before a tool call the host policy marks as confirmed. */
export function McpConfirmDialog() {
  const request = useMcpConfirmStore(state => state.pending[0])
  if (!request) return null
  const argumentsText = argumentText(request.arguments)
  return (
    <CollectionDialog title="MCP 客户端请求调用工具" className="mcp-confirm-dialog" mobileSheet onClose={() => settle(request.id, false)}>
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
        {argumentsText && <pre className="mcp-confirm-arguments">{argumentsText}</pre>}
        <p className="mcp-confirm-note">参数只在本机显示，不会写入审计记录。拒绝、关闭窗口或超时都会取消这次调用。</p>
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

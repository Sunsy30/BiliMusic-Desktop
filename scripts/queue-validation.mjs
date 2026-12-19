// Built into the host. Validates queue protocol payloads with the shared
// contract source only; scoring modules and the lexicon index stay unloaded.
import {validateProtocolPayload} from '../packages/plugin-sdk/contract.mjs'

export function validateQueuePayload({op, entry, result}) {
  if (op === 'entry') return validateProtocolPayload('ContentEntry', entry)
  if (op === 'resolver') {
    const value = validateProtocolPayload('ResolveResult', result)
    if (value.kind === 'candidates') return value.items[0]
    return value.kind === 'unavailable' ? null : value
  }
  throw Error('Unsupported queue validation operation')
}

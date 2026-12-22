// Require JSDoc on declarations that form a package's public surface.
//
// TypeScript declarations are generated from the TS sources, so documenting the
// source declarations is also what gives consumers hover documentation in the
// generated `.d.mts` entries. Rust has the equivalent compiler check through
// `#![deny(missing_docs)]` in library crates.
import {docTextIssue} from './doc-quality.mjs'

function hasJsDoc(sourceCode, node) {
  const comments = sourceCode.getCommentsBefore(node) ?? []
  return comments.some(comment => comment.type === 'Block' && comment.value.startsWith('*'))
}

function jsDocComment(sourceCode, node) {
  const comments = sourceCode.getCommentsBefore(node) ?? []
  return comments.find(comment => comment.type === 'Block' && comment.value.startsWith('*'))
}

function requireDoc(context, node, description) {
  if (hasJsDoc(context.sourceCode, node)) return
  context.report({node, messageId: 'missing', data: {description}})
}

function isDocumentedMember(member) {
  if (member.type === 'MethodDefinition' && member.kind === 'constructor') return member.value?.params?.length !== 0
  if (member.type === 'PropertyDefinition' || member.type === 'MethodDefinition') {
    const key = member.key
    if (!key) return false
    if (key.type === 'PrivateIdentifier') return false
    const name = String(key.value ?? key.name ?? '')
    return !name.startsWith('_')
  }
  return false
}

function checkClass(context, node) {
  if (node.id) requireDoc(context, node, 'class')
  for (const member of node.body.body) {
    if (isDocumentedMember(member)) requireDoc(context, member, member.type === 'MethodDefinition' ? 'class method' : 'class field')
  }
}

const declarationHandlers = {
  ClassDeclaration: (context, statement, declaration) => checkClass(context, declaration),
  ClassExpression: (context, statement, declaration) => checkClass(context, declaration),
  FunctionDeclaration: (context, statement, declaration) => declaration.id && requireDoc(context, statement, 'function'),
  TSDeclareFunction: (context, statement, declaration) => declaration.id && requireDoc(context, statement, 'function'),
  TSInterfaceDeclaration: (context, statement) => requireDoc(context, statement, 'interface'),
  TSTypeAliasDeclaration: (context, statement) => requireDoc(context, statement, 'type alias')
}

const requirePublicJsDoc = {
  meta: {
    type: 'problem',
    docs: {description: 'Require JSDoc on public declarations and class members'},
    schema: [],
    messages: {missing: 'Public {{description}} must have a JSDoc comment.'}
  },
  create(context) {
    const visit = statement => {
      if (statement.type === 'ImportDeclaration' || statement.type === 'ExportAllDeclaration') return
      let declaration = statement
      if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') {
        if (!statement.declaration) return
        declaration = statement.declaration
        requireDoc(context, statement, 'export')
      }
      const handler = declarationHandlers[declaration.type]
      if (handler) handler(context, statement, declaration)
    }
    return {Program: node => node.body.forEach(visit)}
  }
}

// Parse the small TSDoc/JSDoc subset used by package sources: summary prose
// plus block tags such as @param, @returns, @see and @internal.
function parseJsDoc(comment) {
  const lines = comment.value.split(/\r?\n/).map(line => line.replace(/^\s*\*\s?/, '').trim())
  const summary = []
  const tags = new Map()
  let current
  for (const line of lines) {
    const tag = /^@([A-Za-z][\w-]*)/.exec(line)
    if (tag && (tag[0].length === line.length || /\s/.test(line[tag[0].length]))) {
      const rest = line.slice(tag[0].length).trim()
      current = {name: tag[1], lines: rest ? [rest] : []}
      if (!tags.has(tag[1])) tags.set(tag[1], [])
      tags.get(tag[1]).push(current)
      continue
    }
    if (current) current.lines.push(line)
    else summary.push(line)
  }
  return {
    summary: summary.join(' ').trim(),
    tags,
    tagText: entry => entry.lines.join(' ').trim(),
    internal: tags.has('internal')
  }
}

function parseParamTag(text) {
  let rest = text.trim()
  if (rest.startsWith('{')) {
    const end = rest.indexOf('}')
    if (end > 0 && /\s/.test(rest[end + 1] ?? '')) rest = rest.slice(end + 1).trimStart()
  }
  const name = /^[A-Za-z_$][\w$]*/.exec(rest)
  if (!name) return {name: null, description: text}
  const after = rest.slice(name[0].length)
  if (after && !/^\s/.test(after)) return {name: null, description: text}
  return {name: name[0], description: after.trim()}
}

function functionParamName(param) {
  if (!param) return null
  if (param.type === 'Identifier') return param.name
  if (param.type === 'RestElement') return functionParamName(param.argument)
  if (param.type === 'AssignmentPattern') return functionParamName(param.left)
  return null
}

function checkSummary(context, node, {doc, description, names}) {
  const issue = docTextIssue(doc.summary, {names})
  if (!issue) return true
  context.report({node, messageId: issue === 'empty' ? 'empty' : 'weak', data: {description}})
  return false
}

function checkComponentSee(context, node, {doc, name}) {
  const expected = 'PROTOCOLS.md#component-' + name.toLowerCase()
  const valid = (doc.tags.get('see') ?? []).some(value => {
    const text = doc.tagText(value)
    return !docTextIssue(text, {names: [name]}) && text.includes(expected)
  })
  if (!valid) context.report({node, messageId: 'see', data: {name, anchor: 'component-' + name.toLowerCase()}})
}

function checkReturnsTag(context, node, {doc, name}) {
  const returns = [...(doc.tags.get('returns') ?? []), ...(doc.tags.get('return') ?? [])]
  if (!returns.length) {
    context.report({node, messageId: 'returns', data: {name}})
    return
  }
  const meaningful = returns.some(entry => !docTextIssue(doc.tagText(entry), {names: [name]}))
  if (!meaningful) context.report({node, messageId: 'tag', data: {description: 'function ' + name, tag: 'returns'}})
}

function checkFunctionTags(context, node, {doc, name, params}) {
  const paramTags = (doc.tags.get('param') ?? []).map(entry => parseParamTag(doc.tagText(entry)))
  for (const raw of params) {
    const param = functionParamName(raw)
    if (!param) continue
    const tag = paramTags.find(entry => entry.name === param)
    if (!tag) {
      context.report({node, messageId: 'param', data: {name, param}})
      continue
    }
    if (docTextIssue(tag.description)) context.report({node, messageId: 'tag', data: {description: 'function ' + name, tag: 'param'}})
  }
  checkReturnsTag(context, node, {doc, name})
}

function checkEntry(context, node, {doc, entry}) {
  checkSummary(context, node, {doc, description: entry.description, names: entry.names})
  if (entry.kind === 'component') checkComponentSee(context, node, {doc, name: entry.name})
  else if (entry.kind === 'function') checkFunctionTags(context, node, {doc, name: entry.name, params: entry.params})
}

function variableEntry(declarator) {
  const name = declarator.id.name
  const init = declarator.init
  if (init?.type === 'CallExpression' && init.callee?.type === 'Identifier' && init.callee.name === 'hostComponent') return {kind: 'component', name, description: 'component ' + name, names: [name]}
  if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') return {kind: 'function', name, description: 'function ' + name, names: [name], params: init.params}
  return {kind: 'constant', name, description: 'constant ' + name, names: [name]}
}

function variableEntries(declaration) {
  const entries = []
  for (const declarator of declaration.declarations) {
    if (declarator.id.type === 'Identifier') entries.push(variableEntry(declarator))
  }
  return entries
}

function namedDeclarationEntry(declaration) {
  if (declaration.type === 'FunctionDeclaration') {
    const name = declaration.id?.name ?? 'default'
    return {kind: 'function', name, description: 'function ' + name, names: [name], params: declaration.params}
  }
  if (declaration.type === 'TSTypeAliasDeclaration') {
    const name = declaration.id.name
    return {kind: 'type', name, description: 'type ' + name, names: [name]}
  }
  if (declaration.type === 'TSInterfaceDeclaration') {
    const name = declaration.id.name
    return {kind: 'interface', name, description: 'interface ' + name, names: [name]}
  }
  if (declaration.type === 'ClassDeclaration') {
    const name = declaration.id?.name ?? 'default'
    return {kind: 'class', name, description: 'class ' + name, names: [name]}
  }
  return null
}

function exportEntries(statement) {
  const declaration = statement.declaration
  if (!declaration) {
    const names = (statement.specifiers ?? []).map(specifier => specifier.local?.name ?? specifier.exported?.name).filter(Boolean)
    return [{kind: 'export', description: names.length ? 'export ' + names.join(', ') : 'export', names}]
  }
  if (declaration.type === 'VariableDeclaration') return variableEntries(declaration)
  return [namedDeclarationEntry(declaration) ?? {kind: 'export', description: 'export', names: []}]
}

function visitStatement(context, statement) {
  if (statement.type !== 'ExportNamedDeclaration' && statement.type !== 'ExportDefaultDeclaration') return
  const entries = exportEntries(statement)
  const comment = jsDocComment(context.sourceCode, statement)
  if (!comment) {
    for (const entry of entries) context.report({node: statement, messageId: 'missing', data: {description: entry.description}})
    return
  }
  const doc = parseJsDoc(comment)
  if (doc.internal) return
  for (const entry of entries) checkEntry(context, statement, {doc, entry})
}

const requireComponentJsDoc = {
  meta: {
    type: 'problem',
    docs: {description: 'Require meaningful JSDoc on plugin-ui public exports and components'},
    schema: [],
    messages: {
      missing: 'Public {{description}} must have a JSDoc comment.',
      empty: 'Public {{description}} JSDoc must contain a meaningful summary.',
      weak: 'Public {{description}} JSDoc summary must be meaningful, not a placeholder or name.',
      see: 'Component {{name}} JSDoc must include @see pointing to PROTOCOLS.md#{{anchor}}.',
      param: 'Public function {{name}} JSDoc must document parameter {{param}} with @param.',
      returns: 'Public function {{name}} JSDoc must include @returns.',
      tag: 'Public {{description}} JSDoc tag @{{tag}} must be meaningful.'
    }
  },
  create(context) {
    return {Program: node => node.body.forEach(statement => visitStatement(context, statement))}
  }
}

export default {rules: {'require-public-jsdoc': requirePublicJsDoc, 'require-component-jsdoc': requireComponentJsDoc}}

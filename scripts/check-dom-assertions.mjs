import {readFileSync} from 'node:fs'
import ts from 'typescript'

const lookup = /^(?:querySelector|closest|getElementById|createElement|(?:get|query)By[A-Z]\w*)$/
const property = /^(?:activeElement|parentElement|parentNode|firstChild|lastChild|firstElementChild|lastElementChild|nextElementSibling|previousElementSibling|container|documentElement)$/
const equality = /^(?:not)?(?:deep)?(?:strict)?equal$/i

function domValue(expr, aliases) {
  if (!expr) return false
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr)) return domValue(expr.expression, aliases)
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return domValue(expr.left, aliases)
  if (ts.isIdentifier(expr)) return aliases.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) return property.test(expr.name.text)
  if (!ts.isCallExpression(expr)) return false
  const callee = expr.expression
  return ts.isIdentifier(callee) ? lookup.test(callee.text) : ts.isPropertyAccessExpression(callee) && lookup.test(callee.name.text)
}

// An assertion failure can recursively inspect the DOM, Fiber and the whole window.
// Keep the comparison itself, but never hand those objects to the diff formatter.
export function unsafeAssertions(path, text) {
  if (!/\bassert\./.test(text)) return []
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const findings = []
  function visit(node, aliases) {
    if (ts.isBlock(node)) aliases = new Set(aliases)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (domValue(node.initializer, aliases)) aliases.add(node.name.text)
      else aliases.delete(node.name.text)
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const {expression, name} = node.expression
      if (ts.isIdentifier(expression) && expression.text === 'assert' && equality.test(name.text) && node.arguments.slice(0, 2).some(arg => domValue(arg, aliases))) findings.push(node)
    }
    ts.forEachChild(node, child => visit(child, aliases))
  }
  visit(source, new Set())
  return findings
}

export function checkDomAssertions(files) {
  for (const path of files) {
    if (!/^tests\/.*\.test\.[cm]?[jt]sx?$/.test(path)) continue
    const text = readFileSync(path, 'utf8')
    for (const node of unsafeAssertions(path, text)) {
      const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1
      console.error(path + ':' + line + ' Compare DOM identity with assert.ok(actual === expected) or assert a primitive value.')
      process.exitCode = 1
    }
  }
}

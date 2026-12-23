declare module '*scripts/plugins/contracts.mjs' {
  export interface ComponentDoc {
    summary: string
    children: string
    constraints: string[]
    props: Record<string, string>
    events: Record<string, string>
    example: string
    reference?: string
  }
  export type MutableComponentDoc = Omit<ComponentDoc, 'summary' | 'example' | 'reference'> & {
    summary?: string
    example?: string
    reference?: string
    [key: string]: unknown
  }
  export const components: Record<string, unknown>
  export const componentDocs: Record<string, ComponentDoc>
  export function validateComponentDocs(schemas?: unknown, docs?: unknown): string[]
}

declare module '*scripts/plugins/check-npm-pack.mjs' {
  export function packIssues(packageName: string, files: string[]): string[]
}

declare module '*scripts/eslint-plugin-public-jsdoc.mjs' {
  const plugin: import('eslint').ESLint.Plugin
  export default plugin
}

/**
 * 代码高亮主题：只改 `.hl-*` 颜色变量；syntect 仍输出 class。
 * `auto` = 跟随界面浅/深（github / github-dark）。
 */

import data from './code-themes-data.json'

export type CodeThemeColors = {
  keyword: string
  string: string
  comment: string
  number: string
  constant: string
  function: string
  type: string
  variable: string
  macro: string
  tag: string
  attr: string
  namespace: string
  operator: string
  punct: string
  preproc: string
  invalid: string
}

export type CodeTheme = {
  id: string
  zh: string
  en: string
  kind: 'auto' | 'light' | 'dark'
  colors: CodeThemeColors | null
}

export const CODE_THEMES = data as CodeTheme[]

export const CODE_THEME_BY_ID: Record<string, CodeTheme> = Object.fromEntries(
  CODE_THEMES.map((t) => [t.id, t]),
)

const LIGHT_FALLBACK = 'github'
const DARK_FALLBACK = 'github-dark'

export function resolveCodeThemeId(raw: string, uiDark: boolean): string {
  const id = (raw || 'auto').trim()
  if (id === 'auto') return uiDark ? DARK_FALLBACK : LIGHT_FALLBACK
  if (CODE_THEME_BY_ID[id]?.colors) return id
  return uiDark ? DARK_FALLBACK : LIGHT_FALLBACK
}

export function applyCodeTheme(root: HTMLElement, codeThemeId: string, uiDark = false): string {
  const id = resolveCodeThemeId(codeThemeId, uiDark)
  const theme = CODE_THEME_BY_ID[id] ?? CODE_THEME_BY_ID[LIGHT_FALLBACK]!
  const c = theme.colors
  root.dataset.codeTheme = codeThemeId === 'auto' ? 'auto' : id
  if (!c) return id
  root.style.setProperty('--hl-keyword', c.keyword)
  root.style.setProperty('--hl-string', c.string)
  root.style.setProperty('--hl-comment', c.comment)
  root.style.setProperty('--hl-number', c.number)
  root.style.setProperty('--hl-constant', c.constant)
  root.style.setProperty('--hl-function', c.function)
  root.style.setProperty('--hl-type', c.type)
  root.style.setProperty('--hl-variable', c.variable)
  root.style.setProperty('--hl-macro', c.macro)
  root.style.setProperty('--hl-tag', c.tag)
  root.style.setProperty('--hl-attr', c.attr)
  root.style.setProperty('--hl-namespace', c.namespace)
  root.style.setProperty('--hl-operator', c.operator)
  root.style.setProperty('--hl-punct', c.punct)
  root.style.setProperty('--hl-preproc', c.preproc)
  root.style.setProperty('--hl-invalid', c.invalid)
  return id
}

export function codeThemeLabel(id: string): string {
  const t = CODE_THEME_BY_ID[id] ?? CODE_THEME_BY_ID.auto
  return t ? `${t.zh} · ${t.en}` : id
}

/**
 * 命名主题体系：原 Inkora 对齐十四套 + 书法意象增补（碑拓 / 蝉翼 / 朱砂等）。
 * 令牌写入 CSS 变量；`data-theme` 仍为 light|dark，兼容旧样式。
 */

import data from './themes-data.json'

export type ThemeKind = 'light' | 'dark'

export type NamedTheme = {
  id: string
  en: string
  zh: string
  kind: ThemeKind
  serif: boolean
  colors: {
    paper: string
    paperRaised: string
    ink: string
    inkSoft: string
    inkFaint: string
    hairline: string
    accent: string
    accentSoft: string
  }
}

export const NAMED_THEMES = data as NamedTheme[]

export const THEME_BY_ID: Record<string, NamedTheme> = Object.fromEntries(
  NAMED_THEMES.map((t) => [t.id, t]),
)

/** 设置里可存的值：auto | light | dark | 命名主题 id。 */
export function resolveThemeId(raw: string, prefersDark: boolean): string {
  const id = (raw || 'xuan').trim()
  if (id === 'auto') return prefersDark ? 'mo' : 'xuan'
  if (id === 'light') return 'snow'
  if (id === 'dark') return 'mo'
  if (THEME_BY_ID[id]) return id
  return 'xuan'
}

export function applyNamedTheme(root: HTMLElement, themeId: string, prefersDark = false): string {
  const id = resolveThemeId(themeId, prefersDark)
  const theme = THEME_BY_ID[id] ?? THEME_BY_ID.xuan!
  const c = theme.colors
  const desk = theme.kind === 'dark' ? c.paper : mixDesk(c.paper, c.hairline)
  root.dataset.theme = theme.kind
  root.dataset.palette = theme.id
  root.style.setProperty('--bg', c.paper)
  root.style.setProperty('--bg-bar', desk)
  root.style.setProperty('--bg-panel', c.paperRaised)
  root.style.setProperty('--bg-outline', desk)
  root.style.setProperty('--desk', desk)
  root.style.setProperty('--paper', c.paperRaised)
  root.style.setProperty('--fg', c.ink)
  root.style.setProperty('--fg-dim', c.inkSoft)
  root.style.setProperty('--fg-faint', c.inkFaint)
  root.style.setProperty('--border', c.hairline)
  root.style.setProperty('--border-soft', c.hairline)
  root.style.setProperty('--accent', c.accent)
  root.style.setProperty('--accent-soft', c.accentSoft)
  root.style.setProperty('--code-bg', desk)
  root.style.setProperty('--code-line', c.hairline)
  root.style.setProperty('--quote', c.hairline)
  root.style.setProperty('--statusbar-bg', desk)
  root.style.setProperty('--chip-bg', desk)
  root.style.setProperty('--tab-active', c.paperRaised)
  root.style.setProperty('--menu-bg', c.paperRaised)
  root.style.setProperty('--scrollbar', c.inkFaint)
  if (theme.serif) {
    root.style.setProperty(
      '--md-font',
      '"Songti SC", "Source Han Serif SC", "Noto Serif SC", "Palatino Linotype", serif',
    )
  } else {
    root.style.removeProperty('--md-font')
  }
  return theme.id
}

function mixDesk(paper: string, hairline: string): string {
  // 工具区略偏 hairline，避免与纸色完全同色。
  return hairline || paper
}

export function themeLabel(id: string): string {
  const t = THEME_BY_ID[resolveThemeId(id, false)]
  return t ? `${t.zh} · ${t.en}` : id
}

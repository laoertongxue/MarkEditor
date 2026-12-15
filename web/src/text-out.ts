/**
 * 离开编辑器的文本：只去掉「整段只为占位」的 U+200B。
 * 和 Rust `scrub_zwsp_placeholders` 同一条规则。夹在正文里的零宽字符保留。
 */

const ZWSP = '\u200b'

export function stripPlaceholderZwsp(text: string): string {
  if (!text.includes(ZWSP)) return text
  return text.replace(/(^|\r?\n)\u200b(?=\r?\n|$)/g, '$1')
}

/** 未挂载块没有渲染 DOM 时，从源码里抽出大概能读的字。只在复制时用。 */
export function roughPlain(src: string): string {
  return stripPlaceholderZwsp(src)
    .replace(/<mark>([\s\S]*?)<\/mark>/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|~~|`)([\s\S]*?)\1/g, '$2')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
}

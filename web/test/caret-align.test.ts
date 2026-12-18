// 2026-12-18 光标-源码映射：可见文本投影（长 URL / HTML 实体 / 反斜杠转义 / 行内 HTML / 代码跨度 / 自动链接）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { alignSource as align, alignWithProjection, decodeEntityAt, htmlTagEnd, projectVisible } from '../src/caret-project.ts'

// 基本实体/转义
assert.equal(decodeEntityAt('&copy;', 0)?.text, '©')
assert.equal(decodeEntityAt('&#169;', 0)?.text, '©')
assert.equal(decodeEntityAt('&#x1F600;', 0)?.text, '😀')
assert.equal(decodeEntityAt('&notanentity;', 0), null)
assert.equal(decodeEntityAt('&amp', 0), null)

const ent = 'x &copy; y &mdash; z &lt;tag&gt; &nbsp;end &amp; more &#169; &#x1F600;'
const entDom = 'x © y — z <tag> \u00a0end & more © 😀'
assert.equal(projectVisible(ent).text, entDom)
const entMap = align(ent, entDom)!
assert.ok(entMap)
// 光标在 © 前 = 实体起点；© 后 = 实体结束（分号后）
assert.equal(entMap[2], 2)
assert.equal(entMap[3], 8)
assert.equal(entMap[entDom.length], ent.length)
// 实体字符边界上的点击不落到相邻文字
assert.equal(entMap[entDom.indexOf('y')], ent.indexOf(' y ') + 1)

assert.equal(projectVisible('**bold *italic***').text, 'bold italic')
assert.equal(projectVisible('*a **b***').text, 'a b')

// 反斜杠转义：光标不能在 \ 与 * 之间，前边界=反斜杠前，后边界=* 后
const esc = 'hello \\*world\\* end \\\\ slash \\_under\\_'
const escDom = 'hello *world* end \\ slash _under_'
assert.equal(projectVisible(esc).text, escDom)
const escMap = align(esc, escDom)!
const starAt = escDom.indexOf('*')
assert.equal(escMap[starAt], esc.indexOf('\\*'))
assert.equal(escMap[starAt + 1], esc.indexOf('\\*') + 2)
assert.equal(escMap[escDom.indexOf('w')], esc.indexOf('world'))
const slashAt = escDom.indexOf('\\ slash')
assert.equal(escMap[slashAt], esc.indexOf('\\\\ slash'))
assert.equal(escMap[slashAt + 1], esc.indexOf('\\\\ slash') + 2)

// 行内 HTML：标签/长属性完全不可见，不参与对齐；实体 &lt;b&gt; 是可见字面 <b>
const longStyle = 'color:red;font-weight:bold;padding:10px;border:1px solid #ccc;background:#eef;display:inline-block;min-width:120px'
const htmlSrc = `前 &lt;b&gt; <b>bold</b> 中 <span style="${longStyle}">红色文字</span> 后`
const htmlDom = '前 <b> bold 中 红色文字 后'
assert.equal(projectVisible(htmlSrc).text, htmlDom)
const htmlMap = align(htmlSrc, htmlDom)!
assert.equal(htmlMap[htmlDom.indexOf('bold')], htmlSrc.indexOf('<b>bold') + 3, 'click before bold → inside <b>, not tag name')
assert.equal(htmlMap[htmlDom.indexOf('红色文字')], htmlSrc.indexOf('>红色文字') + 1)
assert.equal(htmlMap[htmlDom.length], htmlSrc.length)
assert.equal(htmlTagEnd('<span title="a>b">x</span>', 0), '<span title="a>b">'.length)
assert.equal(htmlTagEnd('<https://example.com/a>', 0), null, 'autolink is not an HTML tag')

// 长 URL 链接：链接前后+链接文字全程可映射；URL 不参与可见文本（不会误匹配 URL 里的字符）
const longUrl = 'https://example.com/a/very/long/path/that/is/definitely/more/than/64/characters/long?x=1'
const linkSrc = `段落 [一个很长很长的链接文字](${longUrl}) 尾巴。`
const linkDom = '段落 一个很长很长的链接文字 尾巴。'
assert.equal(projectVisible(linkSrc).text, linkDom)
const linkMap = align(linkSrc, linkDom)!
assert.equal(linkMap[0], 0)
assert.equal(linkMap[linkDom.indexOf('尾')], linkSrc.indexOf(' 尾巴') + 1)
assert.equal(linkMap[linkDom.length], linkSrc.length)
// URL 里包含的 'a' 不应被错当成可见字符（旧贪心遇 URL 里重复字会早停）
const tricky = 'a [x](http://x/aaaa)aa'
assert.equal(projectVisible(tricky).text, 'a xaa')
const trickyMap = align(tricky, 'a xaa')!
assert.equal(trickyMap[2], 3) // before x
assert.equal(trickyMap[3], tricky.indexOf('aa', tricky.indexOf(')')))

// 长图片：alt/URL 全部不可见；前后文字正常对齐
const imgSrc = `前文 ![示例图片](${longUrl.replace('long?x=1', 'long.png')}) 后文。`
const imgDom = '前文  后文。'
assert.equal(projectVisible(imgSrc).text, imgDom)
const imgMap = align(imgSrc, imgDom)!
assert.equal(imgMap[0], 0)
assert.equal(imgMap[imgDom.indexOf('后')], imgSrc.indexOf(' 后文') + 1)
assert.equal(imgMap[imgDom.length], imgSrc.length)

// 行内代码跨度：内部实体/转义保持字面，不参与解码
const codeSrc = '前 `a &copy; \\* b` 后'
assert.equal(projectVisible(codeSrc).text, '前 a &copy; \\* b 后')
const codeMap = align(codeSrc, '前 a &copy; \\* b 后')!
assert.equal(codeMap[0], 0)
assert.equal(codeMap['前 a '.length], codeSrc.indexOf('&copy;'))

// 自动链接：可见文本是 URL 本身
const autoSrc = `链接 <${longUrl}> 尾`
assert.equal(projectVisible(autoSrc).text, `链接 ${longUrl} 尾`)
const autoMap = align(autoSrc, `链接 ${longUrl} 尾`)!
assert.equal(autoMap[autoSrc.indexOf('链接') + 3], autoSrc.indexOf(longUrl))

// 成对强调/删除线/高亮标记不可见；内容正常映射
const markSrc = '前缀 **粗体** 与 *斜体* 与 ~~删~~ 与 ==亮== 后'
assert.equal(projectVisible(markSrc).text, '前缀 粗体 与 斜体 与 删 与 亮 后')
const markMap = align(markSrc, '前缀 粗体 与 斜体 与 删 与 亮 后')!
assert.equal(markMap[3], markSrc.indexOf('粗体'))

// 字面 emoji/代理对：原子 span，内部偏移不落进半个字符
const emo = 'a 😀 b'
const emoDom = 'a 😀 b'
assert.equal(projectVisible(emo).text, emoDom)
const emoMap = align(emo, emoDom)!
assert.equal(emoMap[0], 0)
assert.equal(emoMap[2], 2) // before emoji
assert.equal(emoMap[3], 4) // 不落进 surrogate 中间；映射到 emoji 结束
assert.equal(emoMap[4], 4) // after emoji
assert.equal(emoMap[emoDom.length], emo.length)

// 硬换行（反斜杠 / 两个空格）与 soft break：comrak 输出 `<br />\n`，换行后若还有正文，
// 浏览器把 `\n` 留在文本节点里（DOM 可见文本含 \n）；投影必须同样保留，否则实体后字符走贪心落段尾。
const hb = 'a\\\nb' // a\ + newline + b
assert.equal(projectVisible(hb).text, 'a\nb')
const hbMap = align(hb, 'a\nb')!
assert.equal(hbMap[0], 0)
assert.equal(hbMap[2], hb.indexOf('b'))
assert.equal(projectVisible(hb.replace('\n', '\r\n')).text, 'a\nb')
const sp = 'a  \nb'
assert.equal(projectVisible(sp).text, 'a\nb')
const spMap = align(sp, 'a\nb')!
assert.equal(spMap[2], sp.indexOf('b'))
assert.equal(projectVisible('a\nb').text, 'a\nb') // soft break 保留换行（DOM 文本节点含 \n）
assert.equal(projectVisible('a<br>b').text, 'ab')
assert.equal(projectVisible('a<!-- note -->b').text, 'ab')

// 转义实体：\&copy; 应显示字面 &copy;，不能再按实体解码
const escEnt = '\\&copy;'
assert.equal(projectVisible(escEnt).text, '&copy;')
assert.equal(align(escEnt, '&copy;')![0], 0)

// 不匹配 DOM（例如脚注编号/KaTeX 合成文本）→ 回退旧贪心，不抛错
const synth = align('甲[^b] 后', '甲1 后')
assert.ok(synth)
// 真实渲染的混合长链接+长图+实体+粗体
const fixtures = JSON.parse(readFileSync(new URL('./caret-fixtures.json', import.meta.url), 'utf8')) as { name: string; src: string; html: string }[]
function visibleFromHtml(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&nbsp;/g, '\u00a0')
}
for (const name of ['longLink', 'longLinkTitle', 'longImage', 'entities', 'escapes', 'inlineHtml', 'mixed', 'inlineCode', 'autolink']) {
  const f = fixtures.find((x) => x.name === name)!
  const p = projectVisible(f.src)
  const dom = visibleFromHtml(f.html.replace(/^<p[^>]*>/, '').replace(/<\/p>\s*$/, ''))
  assert.equal(p.text, dom, `fixture ${name} projection should equal rendered text`)
  const m = alignWithProjection(f.src, dom)
  assert.ok(m, `fixture ${name} exact alignment`)
}
// taskLine 列表标记/checkbox 仍由旧贪心回退可用
const task = fixtures.find((x) => x.name === 'taskLine')!
assert.ok(align(task.src, ' 待办 A普通项') || align(task.src.slice(0, 10), ' 待办 A'))

console.log('caret-align ok')

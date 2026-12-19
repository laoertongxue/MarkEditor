// 2026-12-18 表格语义/交互深挖修复：转义竖线、Tab 光标落点、合并保留内联/对齐、合并后 HTML 表操作、列宽幂等。
// 纯函数行为测试（不依赖 Rust / DOM）；main.ts 接线另见本文件末尾静态守卫。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  isHtmlTable,
  isTable,
  tableAddRow,
  tableAlign,
  tableCaretCell,
  tableCellOffset,
  tableCellStart,
  tableCellStartAtIndex,
  tableColIndex,
  tableColWidths,
  tableDataIndex,
  tableDeleteRow,
  tableDeleteRowAt,
  tableInsertCol,
  tableInsertColAt,
  tableInsertColTarget,
  tableMerge,
  tableNav,
  tableRowCount,
  tableSetColWidth,
} from '../src/markup-edit.ts'

const typeAt = (src: string, caret: number, text: string) => src.slice(0, caret) + text + src.slice(caret)

// ---------------------------------------------------------------------------
// 1) 转义竖线 \|（UX-10 / B-14）：奇数反斜杠转义的竖线是格内字面量，\\| 仍是分隔符
// ---------------------------------------------------------------------------
{
  const src = '| 甲 \\| 乙 | 丙 |\n| --- | --- |\n| 1 \\| 2 | 3 |'
  assert.equal(isTable(src), true)
  assert.equal(tableRowCount(src), 2, 'escaped pipes: header + 1 data row')
  assert.equal(tableDataIndex(src, src.indexOf('乙')), 0, 'escaped pipe stays in first cell')
  assert.equal(tableDataIndex(src, src.indexOf('丙')), 1)
  assert.equal(tableDataIndex(src, src.indexOf('3')), 3)
  assert.equal(tableColIndex(src, src.indexOf('甲')), 0)
  assert.equal(tableColIndex(src, src.indexOf('乙')), 0, 'column after \\| is still col 0')
  assert.equal(tableColIndex(src, src.indexOf('丙')), 1)
  assert.equal(tableColIndex(src, src.indexOf('3')), 1)

  // 加行：2 列 → 2 格（旧实现按裸 | 数成 3 列 → 3 格）
  assert.equal(tableAddRow(src), `${src}\n|  |  |`)

  // 右侧插列：不把「甲 \| 乙」从 \| 处劈开
  const ins = tableInsertColAt(src, 0)
  assert.equal(ins, '| 甲 \\| 乙 |  | 丙 |\n| --- | --- | --- |\n| 1 \\| 2 |  | 3 |')
  // tableInsertCol 用光标所在 cell 定位，光标在转义竖线两侧都属于第 0 列
  assert.equal(tableInsertCol(src, src.indexOf('乙')), ins)
  assert.equal(tableInsertCol(src, src.indexOf('丙')), tableInsertColAt(src, 1))

  // 删除行 / 表头保护
  assert.equal(tableDeleteRowAt(src, 1), '| 甲 \\| 乙 | 丙 |\n| --- | --- |')
  assert.equal(tableDeleteRowAt(src, 0), src, 'header row must not be deleted')
  assert.equal(tableDeleteRow(src, src.indexOf('3')), '| 甲 \\| 乙 | 丙 |\n| --- | --- |')
  assert.equal(tableDeleteRow(src, src.indexOf('甲')), src, 'header row must not be deleted')

  // 对齐不改写含 \| 的格内容
  assert.equal(
    tableAlign(src, 'center'),
    '| 甲 \\| 乙 | 丙 |\n| :---: | :---: |\n| 1 \\| 2 | 3 |',
  )

  // 合并：第一列垂直合并后内容含字面 |，不丢字、不裂成多列
  const merged = tableMerge(src, 0, 0, 1, 0)
  assert.ok(merged.includes('<th rowspan="2">甲 | 乙</th>'), 'merged header keeps literal pipe content')
  assert.ok(merged.includes('<th>丙</th>'))
  assert.ok(merged.includes('<td>3</td>'))
  assert.equal(merged.includes('\\|'), false, 'escape consumed in rendered HTML')

  // 列宽：按 2 列数组记账，不因为 \| 多出第 3 列
  const sized = tableSetColWidth(src, 1, 200)
  assert.deepEqual(tableColWidths(sized), [0, 200])
  assert.ok(sized.includes('<!-- mo-cols: 0,200 -->'))
  // 加行/插列时保留注释且注释仍在表体之后
  const added = tableAddRow(sized)
  assert.ok(added.endsWith('\n|  |  |\n<!-- mo-cols: 0,200 -->'))
  const insSized = tableInsertColAt(sized, 0)
  // F-08：在 col0 右侧插新列 → 新空列占 0，原 col1 的 200 右移到 col2
  assert.ok(insSized.endsWith('\n<!-- mo-cols: 0,0,200 -->'), JSON.stringify(insSized.slice(-60)))
  assert.deepEqual(tableColWidths(insSized), [0, 0, 200])
  assert.equal(isTable(insSized), true)

  // Tab 导航与 cell 起点
  assert.equal(tableNav(src, src.indexOf('甲'), 1), src.indexOf('丙'))
  assert.equal(tableNav(src, src.indexOf('丙'), -1), src.indexOf('甲'))
  assert.equal(tableNav(src, src.indexOf('3'), 1), 'add')
  assert.equal(tableCellStart(src, 0, 0), src.indexOf('甲'))
  assert.equal(tableCellStart(src, 0, 1), src.indexOf('丙'))
  assert.equal(tableCellStart(src, 1, 0), src.indexOf('1'))
  assert.deepEqual(tableCaretCell(src, src.indexOf('乙')), { row: 0, cell: 0 }, 'caret cell map stays in first cell across escaped pipe')
}
{
  // \\| （偶数个反斜杠）仍是分隔符；\\\| 才转义。表头 3 格时分隔行也必须是 3 格（否则 comrak 不认表）。
  const even = '| a \\\\| b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |'
  assert.equal(isTable(even), true)
  assert.equal(tableAddRow(even).split('\n').at(-1), '|  |  |  |', 'even backslashes still split: 3 columns')
  assert.equal(tableInsertColAt(even, 0).split('\n')[0], '| a \\\\|  | b | c |')
  const odd3 = '| a \\\\\\| b | c |\n| --- | --- |\n| 1 | 2 |'
  assert.equal(tableAddRow(odd3).split('\n').at(-1), '|  |  |', 'odd backslashes escape the pipe: 2 columns')
  assert.equal(tableCellStart(odd3, 0, 0), odd3.indexOf('a'))
  assert.equal(tableCellStart(odd3, 0, 1), odd3.indexOf('c'))
}

// ---------------------------------------------------------------------------
// 2) Tab / 加行加列光标落点（B-13 / B-20 / UX-04）
// ---------------------------------------------------------------------------
{
  const spaced = '|   x |  y |\n| --- | --- |\n|  z | w |'
  // 内容起点跳过前导空白，不是格区间起点
  assert.equal(tableCellStart(spaced, 0, 0), spaced.indexOf('x'))
  assert.equal(tableCellStart(spaced, 0, 1), spaced.indexOf('y'))
  assert.equal(tableCellStart(spaced, 1, 0), spaced.indexOf('z'))
  // 旧 tableCellOffset 保留“格结构起点”语义（兼容既有调用/测试），不回归
  assert.equal(tableCellOffset(spaced, spaced.indexOf('x'), 1), spaced.indexOf('|', spaced.indexOf('x')) + 1)

  // Tab 向右 → 内容起点；Shift+Tab 向左 → 也放内容起点（一致行为）
  assert.equal(tableNav(spaced, spaced.indexOf('x'), 1), spaced.indexOf('y'))
  assert.equal(tableNav(spaced, spaced.indexOf('y'), -1), spaced.indexOf('x'))
  assert.equal(tableNav(spaced, spaced.indexOf('z'), -1), spaced.indexOf('y'))
  // 首格 Shift+Tab 返回 null，让调用方 preventDefault 留在编辑器（而不是焦点逃逸）
  assert.equal(tableNav(spaced, spaced.indexOf('x'), -1), null)
  // 末格 Tab → 'add'，不是绕回表头第一格
  assert.equal(tableNav(spaced, spaced.indexOf('w'), 1), 'add')
  // 光标在块尾（尾 | 之后/注释之后）时 Tab 也不该绕回表头
  assert.equal(tableNav(spaced, spaced.length, 1), 'add')
  assert.equal(tableNav(spaced, spaced.length, -1), spaced.indexOf('w'))

  // 末格 Tab 加行：新行第一格内容起点；直接输入落在格内而不是尾 | 之外
  const next = tableAddRow(spaced)
  const row = tableRowCount(next) - 1
  const caret = tableCellStart(next, row, 0)
  assert.ok(caret != null, 'new row first cell caret exists')
  assert.equal(tableNav(spaced, spaced.indexOf('w'), 1), 'add')
  let typed = typeAt(next, caret, 'new')
  assert.equal(tableColIndex(typed, caret), 0, 'typed text belongs to first column')
  assert.equal(tableDataIndex(typed, caret), 4, 'typed text is inside new row first cell')
  assert.equal(tableRowCount(typed), 3)
  const lastLine = typed.split('\n').at(-1)!
  assert.ok(lastLine.startsWith('|') && lastLine.endsWith('|'), 'new row keeps outer pipes')
  assert.ok(lastLine.includes('new'), 'typed text visible in row')
  assert.ok(lastLine.indexOf('new') < lastLine.lastIndexOf('|'), 'typed text is before trailing pipe, inside the cell')

  // 右侧加列（菜单场景）：新列内容起点落在新增空列，输入不会跑到表外
  const ins = tableInsertColAt(spaced, 0)
  const c2 = tableCellStart(ins, 0, 1)
  assert.ok(c2 != null)
  typed = typeAt(ins, c2, 'k')
  assert.equal(tableColIndex(typed, c2), 1, 'typed text lands in the new column')
  assert.equal(isTable(typed), true)
  assert.equal(tableRowCount(typed), 2)
  assert.ok(typed.split('\n')[0]!.includes('k'))
}
{
  // 无首尾竖线的表也按内容起点
  const plain = 'a | b | c\n--- | --- | ---\n1 | 2 | 3'
  assert.equal(tableNav(plain, 0, 1), plain.indexOf('b'))
  assert.equal(tableNav(plain, plain.indexOf('b'), -1), 0)
  assert.equal(tableNav(plain, plain.indexOf('c'), 1), plain.indexOf('1'), 'header last cell Tab goes to next row first cell')
  assert.equal(tableNav(plain, plain.indexOf('3'), 1), 'add')
  assert.equal(tableCellStart(plain, 1, 2), plain.indexOf('3'))
}
{
  // CRLF 文档：加行/插列/列宽都保持 CRLF，不混入裸 LF
  const crlf = '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |'
  assert.equal(tableAddRow(crlf), '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n|  |  |')
  const sized = tableSetColWidth(crlf, 1, 200)
  assert.ok(sized.endsWith('\r\n<!-- mo-cols: 0,200 -->'))
  assert.equal(tableAddRow(sized), '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n|  |  |\r\n<!-- mo-cols: 0,200 -->')
  assert.equal(tableCellStart(crlf, 0, 1), crlf.indexOf('b'))
  assert.equal(tableNav(crlf, crlf.indexOf('a'), 1), crlf.indexOf('b'))
  const mergedCrlf = tableMerge(crlf, 1, 0, 1, 0)
  assert.equal(/(?<!\r)\n/.test(mergedCrlf), false, 'merge keeps CRLF in CRLF docs')
  assert.equal(tableAddRow(mergedCrlf).includes('\r\n<tr><td></td><td></td></tr>\r\n'), true)
}

// ---------------------------------------------------------------------------
// 3) 合并保留内联 Markdown / 表头 / 对齐 / 列宽；不输出空 <tr></tr>
// ---------------------------------------------------------------------------
{
  const md =
    '| **粗体** | `code` | [链接](https://e.com) |\n' +
    '| :---: | ---: | :--- |\n' +
    '| 甲 ==高亮== | *斜体* | ~~删~~ |\n' +
    '| 4 | 5 | 6 |'
  const merged = tableMerge(md, 0, 0, 0, 1)
  assert.equal(isTable(merged), false)
  assert.equal(isHtmlTable(merged), true)
  // 表头 <th>，合并的左上格带 colspan/rowspan + 对齐
  assert.ok(
    merged.includes('<th colspan="2" style="text-align:center"><strong>粗体</strong></th>'),
    'header th keeps colspan/style/strong',
  )
  assert.ok(
    merged.includes('<th style="text-align:left"><a href="https://e.com">链接</a></th>'),
    'link rendered as HTML in header th',
  )
  // 数据格保留内联格式与各自列对齐
  assert.ok(merged.includes('<td style="text-align:left"><del>删</del></td>'))
  assert.ok(merged.includes('<td style="text-align:center">甲 <mark>高亮</mark></td>'))
  assert.ok(merged.includes('<td style="text-align:right"><em>斜体</em></td>'))
  assert.ok(merged.includes('<td style="text-align:center">4</td><td style="text-align:right">5</td><td style="text-align:left">6</td>'))
  // 不再出现字面 Markdown
  for (const literal of ['**粗体**', '[链接]', '==高亮==', '*斜体*', '~~删~~', '`code`']) {
    assert.equal(merged.includes(literal), false, `no literal markdown: ${literal}`)
  }
  // 被合并的格消失（code 在合并区内）
  assert.equal(merged.includes('code'), false)
  assert.ok(merged.includes('<thead>') && merged.includes('<tbody>'))
  assert.equal(merged.includes('</th></tr>\n<tr><td colspan="2"'), false)

  // 垂直合并保留 rowspan（右侧还有未覆盖列时）
  const part = '| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |'
  const pm = tableMerge(part, 1, 0, 2, 0)
  assert.ok(pm.includes('<th>a</th>') && pm.includes('<th>b</th>') && pm.includes('<th>c</th>'))
  assert.ok(pm.includes('<td rowspan="2">1</td>'), 'partial vertical merge keeps rowspan')
  assert.ok(pm.includes('<tr><td>5</td><td>6</td></tr>'), 'row covered only in col 0 still emitted')
  assert.equal(tableRowCount(pm), 3)

  // 整行宽合并：不为完全被 rowspan 覆盖的行输出空 <tr></tr>，且不残留会吞新行的 rowspan
  const full = '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |'
  const fm = tableMerge(full, 1, 0, 2, 1)
  assert.equal(fm.includes('<tr></tr>'), false, 'no empty <tr></tr> for fully covered row')
  assert.equal((fm.match(/<tr>/g) ?? []).length, 2, 'header row + one merged body row')
  assert.equal(tableRowCount(fm), 2)
  assert.equal(fm.includes('rowspan'), false, 'effective rowspan shrinks when covered rows are dropped')
  assert.ok(fm.includes('<td colspan="2">1</td>'))
  // 合并后还能正常“下方加一行”，新行 2 格且光标在第一格
  const fmAdded = tableAddRow(fm)
  assert.ok(fmAdded.includes('<tr><td></td><td></td></tr>'), 'HTML add row emits correct td count')
  assert.equal(tableRowCount(fmAdded), 3)
  let c = tableCellStart(fmAdded, 2, 0)
  assert.ok(c != null)
  c = tableCellStart(fmAdded, tableRowCount(fmAdded) - 1, 0)!
  const fmTyped = typeAt(fmAdded, c, 'x')
  assert.ok(fmTyped.includes('<td>x</td><td></td>'), 'typing in new row first cell stays inside td')
}
{
  // 行内 Markdown 细节：<br>、原始 <mark>、转义、实体、代码内字面、图片、双链、强调嵌套
  const inline =
    '| a<br>b | <mark>hi</mark> | \\*no\\* | &amp; &#65; |\n' +
    '| --- | --- | --- | --- |\n' +
    '| `**x** & <y>` | ~~d~~ | **b** | ![猫](cat.png) |'
  const im = tableMerge(inline, 1, 0, 1, 0)
  assert.ok(im.includes('<th>a<br>b</th>'), '<br> preserved in cell')
  assert.ok(im.includes('<th><mark>hi</mark></th>'), 'raw <mark> preserved')
  assert.ok(im.includes('<th>*no*</th>'), 'backslash escapes make literal stars, not emphasis')
  assert.ok(im.includes('<th>&amp; &#65;</th>'), 'HTML entities preserved, not double-escaped')
  assert.ok(im.includes('<td><code>**x** &amp; &lt;y&gt;</code></td>'), 'code span literal content escaped')
  assert.ok(im.includes('<td><del>d</del></td>'))
  assert.ok(im.includes('<td><strong>b</strong></td>'))
  assert.ok(im.includes('<td><img src="cat.png" alt="猫"></td>'))

  const extra =
    '| 1 | 2 | 3 |\n| --- | --- | --- |\n' +
    '| **[l](u)** | ![w](cat.png){width=240} | [[笔记]] |\n' +
    '| [x](https://e.com/a_(b)) | `a\\|b` | plain |'
  const em = tableMerge(extra, 1, 0, 1, 0)
  assert.ok(em.includes('<td><strong><a href="u">l</a></strong></td>'))
  assert.ok(em.includes('<td><img src="cat.png" alt="w" width="240"></td>'))
  assert.ok(em.includes('<td>[[笔记]]</td>'), 'wikilink text kept for enhanceWikilinks')
  assert.ok(em.includes('<td><a href="https://e.com/a_(b)">x</a></td>'), 'balanced parens in link URL')
  assert.ok(em.includes('<td><code>a|b</code></td>'), 'escaped pipe inside code renders as literal pipe, not a split cell')
}
{
  // 安全：危险 scheme / 原始脚本 / 事件属性不得原样进入 HTML
  const unsafe =
    '| [x](javascript:alert(1)) | <script>alert(1)</script> | <a href="javascript:alert(1)" onclick="x()">a</a> |\n' +
    '| --- | --- | --- |\n' +
    '| ![i](data:text/html;base64,xx) | ![ok](data:image/png;base64,AA) | <img src="cat.png" onerror="x()" width="120"> |'
  const um = tableMerge(unsafe, 1, 0, 1, 0)
  assert.equal(/href="javascript:/i.test(um), false, 'javascript href dropped')
  assert.equal(um.includes('<script'), false, 'raw script escaped')
  assert.ok(um.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.equal(um.includes('onerror'), false, 'event handlers stripped')
  assert.equal(um.includes('onclick'), false)
  assert.equal(um.includes('data:text/html'), false, 'data:text/html image rejected')
  assert.ok(um.includes('<img src="data:image/png;base64,AA" alt="ok">'), 'data:image allowed for images')
  assert.ok(um.includes('<img src="cat.png" alt="" width="120">'))
  assert.ok(um.includes('<td>x</td>') || um.includes('javascript:alert(1)') === false)
}
{
  // 列宽随合并保留：<colgroup> + 注释；读取兼容 colgroup；设置幂等，不重复累积注释
  const base = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  const sized = tableSetColWidth(base, 1, 200)
  assert.deepEqual(tableColWidths(sized), [0, 200], 'placeholder 0 preserved')
  const wm = tableMerge(sized, 1, 0, 1, 0)
  assert.ok(wm.includes('<colgroup><col><col style="width:200px"></colgroup>'), 'colgroup preserves widths')
  assert.ok(wm.endsWith('<!-- mo-cols: 0,200 -->'), 'mo-cols comment preserved after merge')
  assert.deepEqual(tableColWidths(wm), [0, 200])
  // 没有注释时也能从 colgroup 读回
  const noComment = wm.replace(/\n<!-- mo-cols:[\s\S]*?-->/, '')
  assert.deepEqual(tableColWidths(noComment), [0, 200], 'read widths from colgroup')

  // HTML 表上继续拖列宽：更新 colgroup 与唯一注释，连续调用幂等
  const onceHtml = tableSetColWidth(wm, 0, 180)
  assert.deepEqual(tableColWidths(onceHtml), [180, 200])
  assert.equal((onceHtml.match(/<!--\s*mo-cols:/g) ?? []).length, 1, 'HTML table keeps single mo-cols comment')
  assert.equal((onceHtml.match(/<colgroup>/g) ?? []).length, 1)
  assert.ok(onceHtml.includes('<colgroup><col style="width:180px"><col style="width:200px"></colgroup>'))
  assert.equal(tableSetColWidth(onceHtml, 0, 180), onceHtml, 'HTML col width set is idempotent')
  const twiceHtml = tableSetColWidth(onceHtml, 1, 240)
  assert.deepEqual(tableColWidths(twiceHtml), [180, 240])
  assert.equal((twiceHtml.match(/<!--\s*mo-cols:/g) ?? []).length, 1)

  // Markdown 表列宽：幂等，且旧稿里重复注释会被收成一条
  const mdTwice = tableSetColWidth(tableSetColWidth(base, 0, 180), 0, 180)
  assert.equal(mdTwice, tableSetColWidth(base, 0, 180))
  assert.equal((mdTwice.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  const dup = `${base}\n<!-- mo-cols: 100,0 -->\n<!-- mo-cols: 120,0 -->`
  const dupFixed = tableSetColWidth(dup, 0, 180)
  assert.equal((dupFixed.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  assert.deepEqual(tableColWidths(dupFixed), [180, 0])
  assert.ok(tableColWidths(dupFixed).length === 2)
}

// ---------------------------------------------------------------------------
// 4) 合并后的 HTML 表：可加行/插列/删行/Tab/列宽；对齐与再合并安全 no-op
// ---------------------------------------------------------------------------
{
  const base3 = '| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |'
  // 合并首列上两行：header th a 带 rowspan=2；第二行被覆盖第 0 列
  const merged = tableMerge(base3, 0, 0, 1, 0)
  assert.equal(isHtmlTable(merged), true)
  assert.equal(isTable(merged), false)
  assert.equal(tableRowCount(merged), 3)
  assert.ok(merged.includes('<th rowspan="2">a</th>'))
  const atText = (text: string) => merged.indexOf(`>${text}<`) + 1
  // rowspan 覆盖区不能当独立格；右侧格按视觉列定位
  assert.equal(tableCellStart(merged, 0, 0), atText('a'))
  assert.equal(tableCellStart(merged, 0, 1), atText('b'))
  assert.equal(tableCellStart(merged, 1, 0), null, 'rowspan-covered cell has no own td')
  assert.equal(tableCellStart(merged, 1, 1), atText('2'))
  assert.equal(tableCellStart(merged, 2, 0), atText('4'))
  assert.deepEqual(tableCaretCell(merged, atText('b')), { row: 0, cell: 1 })
  assert.deepEqual(tableCaretCell(merged, atText('2')), { row: 1, cell: 0 })
  assert.equal(tableCellStartAtIndex(merged, 1, 0), atText('2'), 'DOM child-index start skips the rowspan-covered column')

  // Tab 导航（HTML 表）：内容起点；首格 Shift+Tab 停在原地；末格 Tab → add
  assert.equal(tableNav(merged, atText('a'), 1), atText('b'))
  assert.equal(tableNav(merged, atText('b'), -1), atText('a'))
  assert.equal(tableNav(merged, atText('a'), -1), null)
  assert.equal(tableNav(merged, atText('6'), 1), 'add')

  // 加行：列数正确（3），在 </tbody> 前，不追加字面 Markdown
  const added = tableAddRow(merged)
  assert.ok(added.includes('<tr><td></td><td></td><td></td></tr>'))
  assert.equal(added.includes('|  |'), false)
  assert.ok(added.indexOf('<tr><td></td><td></td><td></td></tr>') < added.indexOf('</tbody>'))
  assert.equal(tableRowCount(added), 4)
  const newRow = tableRowCount(added) - 1
  let caret = tableCellStart(added, newRow, 0)
  assert.ok(caret != null, 'new HTML row first cell caret exists')
  assert.ok(caret <= added.lastIndexOf('</tr>'))
  const typed = typeAt(added, caret, 'x')
  assert.ok(typed.includes('<tr><td>x</td><td></td><td></td></tr>'), 'typing stays in first new td')
  assert.equal(tableRowCount(typed), 4)

  // 右侧加列（HTML 表）：点击 a（视觉列 0）→ 边界 1；各行的格按视觉列对齐
  const ins = tableInsertColAt(merged, 0)
  assert.ok(ins.includes('<th rowspan="2">a</th><th></th><th>b</th><th>c</th>'), 'header new th after col 0')
  assert.ok(ins.includes('<tr><td></td><td>2</td><td>3</td></tr>'), 'covered-row new cell starts before col1 cell')
  assert.ok(ins.includes('<tr><td>4</td><td></td><td>5</td><td>6</td></tr>'), 'data row new cell after col 0')
  assert.equal((ins.match(/<tr\b/g) ?? []).length, 3)
  const insCaret = tableCellStart(ins, 0, 1)
  assert.ok(insCaret != null, 'new HTML column cell caret exists')
  const insTyped = typeAt(ins, insCaret, 'h')
  assert.ok(insTyped.includes('<th rowspan="2">a</th><th>h</th><th>b</th><th>c</th>'))
  // 点击 b（视觉列 1）→ 边界 2
  const ins2 = tableInsertColAt(merged, 1)
  assert.ok(ins2.includes('<th rowspan="2">a</th><th>b</th><th></th><th>c</th>'))
  assert.ok(ins2.includes('<tr><td>2</td><td></td><td>3</td></tr>'))
  assert.ok(ins2.includes('<tr><td>4</td><td>5</td><td></td><td>6</td></tr>'))

  // 删除行：删掉被 rowspan 覆盖的那行时，上方 rowspan 收缩，余下数据不错位
  const del = tableDeleteRowAt(merged, 1)
  assert.equal((del.match(/<tr\b/g) ?? []).length, 2)
  assert.equal(del.includes('rowspan'), false, 'deleting a spanned row shrinks the rowspan above')
  assert.ok(del.includes('<tr><td>4</td><td>5</td><td>6</td></tr>'))
  assert.equal(tableCellStart(del, 1, 0), del.indexOf('>4<') + 1, 'row below realigns to col 0')
  assert.equal(tableRowCount(del), 2)
  // 表头行不删
  assert.equal(tableDeleteRowAt(merged, 0), merged)
  assert.equal(tableDeleteRow(merged, atText('2')), del.replace('', ''), 'caret-based HTML row delete matches by row')
  assert.equal(tableDeleteRow(merged, atText('a')), merged, 'HTML header row not deleted')

  // 对齐 / 再合并：安全 no-op（菜单里隐藏）
  assert.equal(tableAlign(merged, 'center'), merged)
  assert.equal(tableMerge(merged, 0, 0, 1, 1), merged)

  // 列宽：HTML 表设置后仍然可加行/读取/幂等
  const sizedMerged = tableSetColWidth(tableSetColWidth(merged, 0, 180), 2, 220)
  assert.deepEqual(tableColWidths(sizedMerged), [180, 0, 220])
  assert.ok(sizedMerged.includes('<colgroup><col style="width:180px"><col><col style="width:220px"></colgroup>'))
  assert.equal((sizedMerged.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  const sizedAdded = tableAddRow(sizedMerged)
  assert.ok(sizedAdded.includes('<tr><td></td><td></td><td></td></tr>'))
  assert.ok(sizedAdded.endsWith('<!-- mo-cols: 180,0,220 -->'))
  assert.equal(tableRowCount(sizedAdded), 4)
  // 删行后列宽状态仍在
  const sizedDel = tableDeleteRowAt(sizedMerged, 1)
  assert.deepEqual(tableColWidths(sizedDel), [180, 0, 220])
  assert.ok(sizedDel.includes('<colgroup>') && sizedDel.endsWith('<!-- mo-cols: 180,0,220 -->'))
}
{
  // 合并数据行覆盖到表末（B-15 原例）：不产生空 <tr></tr>，仍可再加行
  const lastTwo = '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |'
  const merged = tableMerge(lastTwo, 1, 0, 2, 1)
  assert.equal(merged.includes('<tr></tr>'), false)
  assert.ok(merged.includes('<td colspan="2">1</td>'))
  const added = tableAddRow(merged)
  assert.ok(added.includes('<tr><td></td><td></td></tr>'))
  assert.equal(tableRowCount(added), 3)
  const caret = tableCellStart(added, 2, 0)
  assert.ok(caret != null)
  assert.ok(typeAt(added, caret, 'y').includes('<td>y</td><td></td>'))
}

// ---------------------------------------------------------------------------
// 5) 既有 tableCellOffset 兼容（p2-editor 仍断言“结构格起点”）
// ---------------------------------------------------------------------------
{
  const plain = 'a | b | c\n--- | --- | ---\n1 | 2 | 3\n4 | 5 | 6'
  assert.equal(tableCellOffset(plain, 0, 1), 3)
  assert.equal(tableCellOffset(plain, 44, 1), 'add')
  assert.equal(tableCellOffset(plain, 4, -1), 0)
}

// ---------------------------------------------------------------------------
// 6) main.ts 接线守卫（UX-09 重渲染重绑、右键保留选区、Timing/caret、菜单降级）
// ---------------------------------------------------------------------------
{
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const between = (src: string, a: string, b: string): string => {
    const i = src.indexOf(a)
    assert.ok(i >= 0, `missing anchor: ${a}`)
    const j = src.indexOf(b, i)
    assert.ok(j > i, `missing anchor: ${b}`)
    return src.slice(i, j)
  }
  // 重渲染后重绑：按实际 <table> 元素身份（WeakSet），不再在 .blk 上留 dataset.tableWired 早退
  assert.ok(/const wiredTables = new WeakSet<HTMLTableElement>\(\)/.test(main), 'table wiring must use WeakSet identity')
  const wire = between(main, 'function wireTable(', 'function tableCellGridPos(')
  assert.equal(/dataset\.tableWired/.test(wire), false, 'no stale tableWired flag on block element')
  assert.ok(/wiredTables\.has\(table\)/.test(wire) && /wiredTables\.add\(table\)/.test(wire))
  assert.ok(/if \(cellRange && !cellRange\.table\.isConnected\) cellRange = null/.test(wire), 'stale range cleared after rerender')
  // 右键 pointerdown 不清框选；左键/Shift 左键才改 cellRange
  assert.ok(/if \(e\.button !== 0\) return/.test(wire), 'right-button pointerdown must not reset cell selection')
  assert.ok(/cellRange\?\.table === table/.test(wire), 'cellRange keyed by actual table identity')
  // 挂载：Markdown 表和合并后的 HTML 表都加宽/接线
  assert.ok(/isTable\(src\) \|\| isHtmlTable\(src\)/.test(main), 'onMount must wire both md and HTML tables')
  assert.ok(/wireTable\(el, i, src\)/.test(main))
  // 切换标签/文档时清空选区
  assert.ok(/clearCellRange\(\)/.test(between(main, 'async function gotoTab(', '/** 关掉标签页。')), 'gotoTab must clear cellRange')
  assert.ok(/clearCellRange\(\)/.test(between(main, 'async function activateBlock(', 'async function activateAt')), 'activating another block clears stale range')
  // Tab：统一 tableNav（内容起点），末格加行后 caret 回调落到新行首格；首格 Shift+Tab 返回 true 吞键
  const tab = between(main, 'function handleTableTab(', 'function mutateBlock(')
  assert.ok(/tableNav\(activeRaw, caretRaw, shift \? -1 : 1\)/.test(tab), 'handleTableTab uses tableNav')
  assert.ok(/tableCellStartAtIndex\(next, tableRowCount\(next\) - 1, 0\)/.test(tab), 'add-row Tab puts caret in new row first cell')
  assert.ok(/return true\s*\}\s*\n\s*\/\*\*/.test(tab), 'first-cell Shift+Tab path returns true (preventDefault, stay in editor)')
  // mutateBlock caret 回调：编辑落地后设置光标并定位代理选区
  const mutate = between(main, 'function mutateBlock(', 'function selectImage(')
  assert.ok(/caret\?: \(next: string\) => number \| null/.test(mutate), 'mutateBlock accepts caret callback')
  assert.ok(/placeProxySel\(activeRaw, at, at\)/.test(mutate), 'mutateBlock places caret after edit')
  // 右键：未选区重置为当前格、选区内保留（且 Shift 可扩选）
  const ctx = between(main, "document.addEventListener(\n    'contextmenu',", '// 源码模式：整篇文档一个 textarea')
  assert.ok(/cellRange\.table === table/.test(ctx) && /clearCellRange\(\)/.test(ctx), 'contextmenu preserves/resets cell range')
  assert.ok(/cellRange = \{ index, table, r0: hit\.r, c0: hit\.c, r1: hit\.r, c1: hit\.c \}/.test(ctx), 'unselected right-click resets to current cell')
  // 菜单：HTML 表隐藏对齐/合并；加行/插列/删行都带 caret 回调
  const menu = between(main, 'function showEditorContextMenu(', '// --- M5 图片')
  assert.ok(/if \(!htmlTable\) \{/.test(menu), 'HTML table hides md-only align/merge entries')
  assert.ok(/!htmlTable &&\s*\n\s*cellRange/.test(menu), 'merge entry hidden for HTML table')
  assert.ok(/tableInsertColAt\(src, clickedCol/.test(menu) && /tableDeleteRowAt\(src, clickedRow/.test(menu), 'menu uses clicked row/col')
  assert.ok(/tableCellStartAtIndex\(/.test(menu), 'menu caret target uses cell-index helper')
  // F-09：插列 caret 按调整后的视觉列定位新格（colspan 内部会挪到跨列格之后），不再用 clickedCellIndex+1。
  assert.ok(/tableInsertColTarget\(next, clickedCol/.test(menu), 'insert-col caret uses tableInsertColTarget')
  assert.ok(/tableCellStart\(next, Math\.max\(0, clickedRow\), target\)/.test(menu), 'insert-col caret targets visual column')
  assert.equal(/clickedCellIndex/.test(menu), false, 'no stale child-index caret')
  // F-06/F-12/只读：wireTable 早退；菜单对容器/嵌套表与只读不暴露编辑项。
  assert.ok(/if \(readOnly \|\| \(!isTable\(src\) && !isHtmlTable\(src\)\)\) return/.test(wire), 'wireTable guards readOnly and non-top-level tables')
  assert.ok(/grip\.addEventListener\('pointerdown', \(e\) => \{\s*\n\s*if \(readOnly\) return/.test(wire), 'col-resize drag ignored in readOnly')
  assert.ok(/table\.addEventListener\('pointerdown', \(e\) => \{\s*\n\s*if \(readOnly\) return/.test(wire), 'cellRange pointerdown ignored in readOnly')
  assert.ok(/table\.addEventListener\('pointerover', \(e\) => \{\s*\n\s*if \(readOnly \|\|/.test(wire), 'cellRange hover ignored in readOnly')
  assert.ok(/blockSrc = index === activeBlock \? activeRaw : ''/.test(menu), 'menu validates clicked block source is a top-level table')
  assert.ok(/!isTable\(blockSrc\) && !isHtmlTable\(blockSrc\)/.test(menu), 'menu rejects container/nested tables')
  assert.ok(/引用\/列表内的表格暂不支持表格操作/.test(menu), 'menu shows unsupported-table hint')
  assert.ok(/else if \(readOnly\)/.test(menu), 'menu has readOnly branch')
  assert.ok(/只读模式：不能修改表格/.test(menu), 'menu shows readOnly hint')
  assert.ok(/const tableEditable = !!table && !readOnly && \(isTable\(activeRaw\) \|\| isHtmlTable\(activeRaw\)\)/.test(ctx), 'contextmenu only paints/ranges editable top-level tables')
  const ro = between(main, 'async function setReadOnly(', '/** 保存所有脏标签')
  assert.ok(/content\.querySelectorAll\('\.col-resize'\)\.forEach\(\(n\) => n\.remove\(\)\)/.test(ro), 'readOnly toggle removes col handles')
  assert.ok(/void v\?\.refreshMounted\(\)/.test(ro), 'leaving readOnly re-wires mounted tables')
  assert.ok(/if \(readOnly\) return Promise\.resolve\(\)/.test(mutate), 'mutateBlock refuses edits in readOnly')
  // 宽度：HTML 表按 colgroup 设宽；高亮：合并表按表内位置标 md-cell
  const widths = between(main, 'function applyTableWidths(', 'const wiredTables')
  assert.ok(/querySelectorAll\('colgroup col'\)/.test(widths), 'applyTableWidths handles colgroup')
  const paint = between(main, 'function paintTableCell(', 'function announceSelection')
  assert.ok(/isHtmlTable\(activeRaw\)/.test(paint) && /tableCaretCell\(/.test(paint), 'paintTableCell supports merged HTML table')
}

console.log('table-deep ok')


// 新 bug：跨 thead→tbody 的 rowspan 在 Chrome 不会跨行组；触及表头且 rowspan 进入数据行时改单 tbody。
{
  const md = '| 姓名 | 数值 | 备注 |\n| --- | --- | --- |\n| 甲 | 1 | 第一行 |\n| 乙 | 2 | 第二行 |'
  const m = tableMerge(md, 0, 0, 1, 1)
  assert.ok(m.includes('<tbody>') && !m.includes('<thead>'), 'cross-header merge must use a single tbody')
  assert.ok(m.includes('<th colspan="2" rowspan="2">'), 'header cell keeps th + spans')
  const hOnly = tableMerge(md, 0, 0, 0, 1)
  assert.ok(hOnly.includes('<thead>') && hOnly.includes('<tbody>'), 'header-only colspan still uses thead/tbody')
  const bodyOnly = tableMerge(md, 1, 0, 2, 1)
  assert.ok(bodyOnly.includes('<thead>') && bodyOnly.includes('<tbody>'), 'body-row merge still uses thead/tbody')
  // 单 tbody 里 <th> 仍是首行；后续 HTML 表操作（加行/插列/删行/列宽）仍可用
  const added = tableAddRow(m)
  assert.ok((added.match(/<tr>/g) || []).length === 4, 'add row after single-section merge')
  assert.ok(added.includes('<tr><td></td><td></td><td></td></tr>'), 'new row has full td count')
}

// ---- 第二轮深挖表格回归（F-02/03/04/05/07/08） ----
{
  // F-02：1~2 个 `-` 的合法 GFM 分隔行
  const short = '| a | b |\n| - | - |\n| 1 | 2 |'
  assert.equal(isTable(short), true)
  assert.equal(tableRowCount(short), 2)
  assert.ok(tableAddRow(short).endsWith('|  |  |'))
  assert.equal(tableDeleteRowAt(short, 1), '| a | b |\n| - | - |')
  assert.equal(tableNav(short, short.indexOf('1'), 1), short.indexOf('2'))
  assert.ok(tableMerge(short, 1, 0, 1, 1).startsWith('<table>'))
  assert.equal(isTable('| - | - |'), false, 'delimiter alone is not a table')

  // F-03：数据行全是 --- 时不是分隔行（只有表头后的第 2 个表格行才是）
  const dash = '| a | b |\n| --- | --- |\n| --- | --- |\n| 3 | 4 |'
  assert.equal(tableRowCount(dash), 3)
  const dashData = dash.lastIndexOf('--- | ---')
  assert.equal(tableCellStart(dash, 1, 0), dashData)
  assert.equal(tableNav(dash, dash.indexOf('3'), 1), dash.indexOf('4'))
  assert.equal(tableDeleteRowAt(dash, 2), '| a | b |\n| --- | --- |\n| --- | --- |')
  const dm = tableMerge(dash, 1, 0, 2, 1)
  assert.ok(dm.includes('colspan="2"') && dm.includes('>---<'), dm)

  // F-04：无首尾竖线表加行仍保持一行合法表格行
  const bl = 'a | b\n--- | ---\n1 | 2'
  const blAdded = tableAddRow(bl)
  assert.equal(blAdded.split('\n').at(-1), '|  |  |')
  assert.equal(isTable(blAdded), true)

  // F-05：CRLF 删末行不留下孤立 \r / 多空行
  const crlf = '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n'
  assert.equal(tableDeleteRowAt(crlf, 1), '| a | b |\r\n| --- | --- |\r\n')
  assert.ok(!tableDeleteRowAt(crlf, 1).includes('\r\r'))

  // F-07：删除拥有 rowspan 的数据行 → 下方被覆盖行在对应列补空 td，不再左移
  const rs = '<table>\n<thead><tr><th>A</th><th>B</th><th>C</th></tr></thead>\n<tbody>\n<tr><td rowspan="2">X</td><td>1</td><td>2</td></tr>\n<tr><td>3</td><td>4</td></tr>\n</tbody>\n</table>'
  const rsDel = tableDeleteRowAt(rs, 1)
  assert.ok(rsDel.includes('<tr><td></td><td>3</td><td>4</td></tr>'), rsDel)
  assert.ok(!rsDel.includes('rowspan="2"'))
  assert.equal((rsDel.match(/<tr>/g) || []).length, 2)

  // F-08：HTML 表插列同步 colgroup/注释（无 colspan，boundary=1）；Markdown 表插列同步宽度数组
  const hm = '<table>\n<colgroup><col><col style="width:180px"><col></colgroup>\n<thead><tr><th>A</th><th>B</th><th>C</th></tr></thead>\n<tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody>\n</table>\n<!-- mo-cols: 0,180,0 -->'
  const hi = tableInsertColAt(hm, 0)
  assert.equal((hi.match(/<col\b/g) || []).length, 4, hi.slice(0, 120))
  assert.ok(hi.includes('<colgroup><col><col><col style="width:180px"><col></colgroup>'), hi.slice(0, 160))
  assert.deepEqual(tableColWidths(hi), [0, 0, 180, 0])
  const mdW = tableSetColWidth('| a | b |\n| --- | --- |\n| 1 | 2 |', 1, 180)
  const mdIns = tableInsertColAt(mdW, 0)
  assert.deepEqual(tableColWidths(mdIns), [0, 0, 180])
  assert.ok(mdIns.includes('| a |  | b |\n| --- | --- | --- |'), mdIns)
  assert.ok(mdIns.endsWith('\n<!-- mo-cols: 0,0,180 -->'), mdIns)
  console.log('table-round2 ok')
}

// ---- 第三轮修复回归：F-06 / F-09 / F-10 / F-11 / F-12 ----
{
  // F-06：引用/列表内嵌表、header/分隔行格数不一致、4 空格缩进代码块都不是顶层表；操作必须安全 no-op。
  const quote = '> | a | b |\n> | --- | --- |\n> | 1 | 2 |'
  const list = '- | a | b |\n  | --- | --- |\n  | 1 | 2 |'
  const quoteHtml = '> <table>\n<tr><td>a</td></tr>\n</table>'
  const listHtml = '- <table>\n<tr><td>a</td></tr>\n</table>'
  for (const [name, src] of [
    ['quote', quote],
    ['list', list],
    ['quoteHtml', quoteHtml],
    ['listHtml', listHtml],
  ] as const) {
    assert.equal(isTable(src), false, `${name}: not a top-level md table`)
    assert.equal(isHtmlTable(src), false, `${name}: not a top-level html table`)
    assert.equal(tableAddRow(src), src, `${name}: addRow no-op`)
    assert.equal(tableSetColWidth(src, 0, 150), src, `${name}: setColWidth no-op`)
    assert.equal(tableInsertColAt(src, 0), src, `${name}: insertCol no-op`)
    assert.equal(tableDeleteRowAt(src, 1), src, `${name}: deleteRow no-op`)
    assert.equal(tableDeleteRow(src, 0), src, `${name}: deleteRow(caret) no-op`)
    assert.equal(tableMerge(src, 0, 0, 1, 1), src, `${name}: merge no-op`)
    assert.equal(tableAlign(src, 'center'), src, `${name}: align no-op`)
    assert.equal(tableRowCount(src), 0, `${name}: row count 0`)
    assert.equal(tableCaretCell(src, 0), null, `${name}: carets not mapped`)
    assert.equal(tableDataIndex(src, 0), -1, `${name}: data index -1`)
    assert.equal(tableNav(src, 0, 1), null, `${name}: Tab nav 0`)
    assert.equal(tableCellStart(src, 0, 0), null, `${name}: cell start null`)
  }
  // 列表表旧实现会误判 isTable=true（- | 被当表头格）；header 3 格 / sep 2 格 comrak 判 Paragraph，不能当表。
  assert.equal(isTable(list), false)
  const badCount = '| a | b | c |\n| --- | --- |\n| 1 | 2 |'
  assert.equal(isTable(badCount), false)
  assert.equal(tableRowCount(badCount), 0)
  assert.equal(tableAddRow(badCount), badCount)
  assert.equal(tableInsertColAt(badCount, 1), badCount)
  assert.equal(tableMerge(badCount, 0, 0, 1, 1), badCount)
  assert.equal(tableDeleteRowAt(badCount, 1), badCount)
  assert.equal(tableSetColWidth(badCount, 0, 100), badCount)
  // 合法短分隔行 + 等宽表仍识别；≤3 空格缩进仍是顶层表；4 空格是代码块；无外竖线 `- | -` 是列表不是表。
  assert.equal(isTable('| a | b |\n| - | - |\n| 1 | 2 |'), true)
  assert.equal(isTable('a | b\n-- | --\n1 | 2'), true)
  assert.equal(isTable('  | a | b |\n  | --- | --- |\n  | 1 | 2 |'), true)
  assert.equal(isTable('    | a | b |\n    | --- | --- |\n    | 1 | 2 |'), false)
  assert.equal(isTable('a | b\n- | -\n1 | 2'), false)
}
{
  // F-09：插列边界落在 colspan 内部 → 统一挪到跨列格之后的最大列尾；表头/表体新格同一视觉列。
  const b1 = '<table>\n<thead><tr><th colspan="2">AB</th><th>C</th></tr></thead>\n<tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody>\n</table>'
  assert.equal(tableInsertColTarget(b1, 0), 2, 'boundary 1 moves past colspan=2 cell')
  assert.equal(tableInsertColTarget(b1, 1), 2)
  assert.equal(tableInsertColTarget(b1, 2), 3)
  const ins = tableInsertColAt(b1, 0)
  assert.ok(ins.includes('<thead><tr><th colspan="2">AB</th><th></th><th>C</th></tr></thead>'), ins)
  assert.ok(ins.includes('<tbody><tr><td>1</td><td>2</td><td></td><td>3</td></tr></tbody>'), ins)
  assert.equal((ins.match(/<th\b/g) ?? []).length, 3, 'AB + new th + C')
  assert.equal((ins.match(/<td\b/g) ?? []).length, 4, '1,2,new,3')
  // 原数据仍按视觉列对齐：1→0、2→1、C→3、3→3；新格在视觉列 2（header 与 body 同列）。
  assert.equal(tableCellStart(ins, 1, 0), ins.indexOf('>1<') + 1)
  assert.equal(tableCellStart(ins, 1, 1), ins.indexOf('>2<') + 1)
  assert.equal(tableCellStart(ins, 0, 3), ins.indexOf('>C<') + 1)
  assert.equal(tableCellStart(ins, 1, 3), ins.indexOf('>3<') + 1)
  const newTh = tableCellStart(ins, 0, 2)
  const newTd = tableCellStart(ins, 1, 2)
  assert.ok(newTh != null && newTd != null, 'new th/td caret positions exist')
  assert.equal(tableCellStart(ins, 0, 1), tableCellStart(ins, 0, 0), 'colspan cell still covers both visual cols')
  // typing 落在新格，不写进旧 C/2/3
  assert.ok(typeAt(ins, newTh, 'H').includes('<thead><tr><th colspan="2">AB</th><th>H</th><th>C</th></tr></thead>'))
  assert.ok(typeAt(ins, newTd, 'D').includes('<tbody><tr><td>1</td><td>2</td><td>D</td><td>3</td></tr></tbody>'))
  // Tab 导航：2 → 新格 → 3；Shift+Tab 反向
  assert.equal(tableNav(ins, ins.indexOf('>2<') + 1, 1), newTd)
  assert.equal(tableNav(ins, newTd, 1), ins.indexOf('>3<') + 1)
  assert.equal(tableNav(ins, newTd, -1), ins.indexOf('>2<') + 1)
  // colgroup / mo-cols 与 boundary=2 一致：旧 180 仍在 col1，新空列在 col2，旧 C 的 0 到 col3。
  const hm = '<table>\n<colgroup><col><col style="width:180px"><col></colgroup>\n<thead><tr><th colspan="2">AB</th><th>C</th></tr></thead>\n<tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody>\n</table>\n<!-- mo-cols: 0,180,0 -->'
  assert.equal(tableInsertColTarget(hm, 0), 2)
  const hi = tableInsertColAt(hm, 0)
  assert.ok(hi.includes('<colgroup><col><col style="width:180px"><col><col></colgroup>'), hi.slice(0, 180))
  assert.deepEqual(tableColWidths(hi), [0, 180, 0, 0])
  assert.ok(hi.includes('<thead><tr><th colspan="2">AB</th><th></th><th>C</th></tr></thead>'))
  assert.ok(hi.includes('<tbody><tr><td>1</td><td>2</td><td></td><td>3</td></tr></tbody>'))
  // 多步调整：row0 跨 0–1，row1 跨 1–3；点 col0：1→2→4（取所有跨列格的最大列尾），新列在视觉列 4。
  const chain = '<table>\n<thead><tr><th colspan="2">A</th><th colspan="2">B</th></tr></thead>\n<tbody><tr><td>x</td><td colspan="3">y</td></tr></tbody>\n</table>'
  assert.equal(tableInsertColTarget(chain, 0), 4)
  const chained = tableInsertColAt(chain, 0)
  assert.ok(chained.includes('<thead><tr><th colspan="2">A</th><th colspan="2">B</th><th></th></tr></thead>'), chained)
  assert.ok(chained.includes('<tbody><tr><td>x</td><td colspan="3">y</td><td></td></tr></tbody>'), chained)
  // rowspan 合并表插列：新列统一在视觉列 1，rowspan 覆盖行仍对齐；caret 落新格。
  const m3 = tableMerge('| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |', 0, 0, 1, 0)
  assert.equal(tableInsertColTarget(m3, 0), 1)
  const m3Ins = tableInsertColAt(m3, 0)
  assert.ok(m3Ins.includes('<th rowspan="2">a</th><th></th><th>b</th><th>c</th>'), m3Ins)
  assert.ok(m3Ins.includes('<tr><td></td><td>2</td><td>3</td></tr>'), m3Ins)
  assert.ok(m3Ins.includes('<tr><td>4</td><td></td><td>5</td><td>6</td></tr>'), m3Ins)
  const m3NewTh = tableCellStart(m3Ins, 0, 1)
  const m3NewTd = tableCellStart(m3Ins, 1, 1)
  assert.ok(m3NewTh != null && m3NewTd != null)
  assert.ok(typeAt(m3Ins, m3NewTh, 'H').includes('<th rowspan="2">a</th><th>H</th><th>b</th><th>c</th>'))
  assert.ok(typeAt(m3Ins, m3NewTd, 'D').includes('<tr><td>D</td><td>2</td><td>3</td></tr>'))
}
{
  // F-10：合并内联保真（与 /tmp/audit2-tables/inline_rust.json + comrak 实测对齐）
  const mergeCell = (cell: string): string => {
    const html = tableMerge(`| ${cell} | Z |\n| --- | --- |\n| q | r |`, 0, 0, 0, 0)
    const m = /<th(?:\s[^>]*)?>([\s\S]*?)<\/th>/.exec(html)
    assert.ok(m, `merged cell not found for ${cell}`)
    return m![1]!
  }
  // 图片 alt：还原 \|、去掉强调/删除线/代码/链接标记；原始 HTML 标签按字面转义；实体保留。
  assert.equal(mergeCell('![a\\|b](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a|b">')
  assert.equal(mergeCell('![*a*](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a">')
  assert.equal(mergeCell('![**a** b](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a b">')
  assert.equal(mergeCell('![`a` b](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a b">')
  assert.equal(mergeCell('![a *b* c](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a b c">')
  assert.equal(mergeCell('![a [b](https://x) c](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a b c">')
  assert.equal(mergeCell('![a <b>x</b> c](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a &lt;b&gt;x&lt;/b&gt; c">')
  assert.equal(mergeCell('![a &amp; b](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a &amp; b">')
  assert.equal(mergeCell('![a ~b~ c](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a b c">')
  assert.equal(mergeCell('![a\\_b](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a_b">')
  assert.equal(mergeCell('![a\\|b *c*](https://e.com/i.png)'), '<img src="https://e.com/i.png" alt="a|b c">')
  const quoteAlt = mergeCell('![a "b" &lt;c&gt;](https://e.com/i.png)')
  assert.ok(quoteAlt.includes('alt="a &quot;b&quot; &lt;c&gt;"'), quoteAlt)
  assert.equal(/alt="[^"]*"[^>]*\sonerror=/.test(quoteAlt), false)
  // 双链别名：\| 还原为 |，目标不再带反斜杠
  assert.equal(mergeCell('[[Note\\|alias]]'), '[[Note|alias]]')
  assert.equal(mergeCell('[[Note]]'), '[[Note]]')
  // 单波浪线 ~del~ 与 ~~ 都渲染 del；3+ 个按 comrak 字面
  assert.equal(mergeCell('~del~ a~b~c'), '<del>del</del> a<del>b</del>c')
  assert.equal(mergeCell('~~del~~'), '<del>del</del>')
  assert.equal(mergeCell('~~~del~~~'), '~~~del~~~')
  assert.equal(mergeCell('~a~~b~'), '<del>a~~b</del>')
  assert.equal(mergeCell('~~a~b~~'), '<del>a~b</del>')
  assert.equal(mergeCell('x ~a b~ y'), 'x <del>a b</del> y')
  assert.equal(mergeCell('x ~ a ~ y'), 'x ~ a ~ y')
  assert.equal(mergeCell('~a~b~c~d~'), '<del>a</del>b<del>c</del>d~')
  assert.equal(mergeCell('a~b~c'), 'a<del>b</del>c')
  // link title 保留（单/双/括号引号、转义引号）；raw <a name> 开闭成对；危险 href 无悬空 </a>
  assert.equal(mergeCell('[a](https://e.com "title")'), '<a href="https://e.com" title="title">a</a>')
  assert.equal(mergeCell("[a](https://e.com 'title')"), '<a href="https://e.com" title="title">a</a>')
  assert.equal(mergeCell('[a](https://e.com (title))'), '<a href="https://e.com" title="title">a</a>')
  assert.equal(mergeCell('[a](https://e.com "ti\\"tle")'), '<a href="https://e.com" title="ti&quot;tle">a</a>')
  assert.equal(mergeCell('<a name="x">y</a>'), '<a name="x">y</a>')
  assert.equal(mergeCell('<a name="x">y</a> z <a name="q">w</a>'), '<a name="x">y</a> z <a name="q">w</a>')
  assert.equal(mergeCell('<a href="javascript:alert(1)">x</a>'), 'x')
  assert.equal(mergeCell('<a href="https://ok" onclick="x">y</a>'), '<a href="https://ok">y</a>')
  // 安全面不削弱：危险 scheme/脚本/事件属性仍被拒或转义；title 内引号不能注入属性。
  const um = tableMerge(
    '| [x](javascript:alert(1)) | <script>alert(1)</script> |\n| --- | --- |\n| ![i](data:text/html;base64,xx) | <img src="cat.png" onerror="x()"> |',
    1,
    0,
    1,
    0,
  )
  assert.equal(um.includes('<script'), false)
  assert.equal(um.includes('onerror'), false)
  assert.equal(/href="javascript:/i.test(um), false)
  assert.equal(um.includes('data:text/html'), false)
  const inj = mergeCell('[a](https://e.com "x\\" onmouseover=\\"alert(1)")')
  assert.ok(inj.includes('title="x&quot; onmouseover=&quot;alert(1)"'), inj)
  assert.equal(inj.includes('" onmouseover="'), false, 'title quotes escaped; no injected attribute')
}
{
  // F-11：mo-cols 只认表尾整行注释（可空行/多行）；只删表尾；addRow 插在表格紧后、空行/注释之前。
  const cellComment = '| a | b |\n| --- | --- |\n| <!-- mo-cols: 111,222 --> | 2 |'
  assert.equal(isTable(cellComment), true)
  assert.deepEqual(tableColWidths(cellComment), [], 'cell comment is not column widths')
  const sizedCell = tableSetColWidth(cellComment, 0, 150)
  assert.ok(sizedCell.includes('| <!-- mo-cols: 111,222 --> | 2 |'), sizedCell)
  assert.ok(!sizedCell.includes('|  | 2 |'), 'cell content must not be deleted')
  assert.deepEqual(tableColWidths(sizedCell), [150, 0])
  assert.equal((sizedCell.match(/<!--\s*mo-cols:/g) ?? []).length, 2, 'cell literal + tail comment')
  // 表前注释不是列宽，也不能被当成表头
  const before = '<!-- mo-cols: 300,0 -->\n| a | b |\n| --- | --- |\n| 1 | 2 |'
  assert.equal(isTable(before), false, 'leading comment is not a table header')
  assert.deepEqual(tableColWidths(before), [])
  // 表 + 空行 + 注释：表尾注释；addRow 新行紧贴表体（空行/注释之前）
  const blank = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n<!-- mo-cols: 100,0 -->'
  assert.equal(isTable(blank), true)
  assert.deepEqual(tableColWidths(blank), [100, 0])
  const added = tableAddRow(blank)
  assert.equal(added, '| a | b |\n| --- | --- |\n| 1 | 2 |\n|  |  |\n\n<!-- mo-cols: 100,0 -->')
  assert.equal(isTable(added), true)
  assert.equal(tableRowCount(added), 3)
  assert.deepEqual(tableColWidths(added), [100, 0])
  const resized = tableSetColWidth(blank, 1, 220)
  assert.deepEqual(tableColWidths(resized), [100, 220])
  assert.equal((resized.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  assert.ok(resized.endsWith('\n<!-- mo-cols: 100,220 -->'), resized)
  // 多行注释（Rust is_mo_cols_comment/merge_table_width_comments 也认）：只读表尾；set/add 保持注释位置。
  const multi = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n<!--\nmo-cols: 100,0\n-->'
  assert.equal(isTable(multi), true)
  assert.deepEqual(tableColWidths(multi), [100, 0])
  const multiSet = tableSetColWidth(multi, 1, 240)
  assert.deepEqual(tableColWidths(multiSet), [100, 240])
  assert.ok(multiSet.endsWith('\n<!-- mo-cols: 100,240 -->'))
  assert.ok(tableAddRow(multi).includes('| 1 | 2 |\n|  |  |\n\n<!--\nmo-cols: 100,0\n-->'), tableAddRow(multi))
  // 注释之后还有正文：不是表尾注释
  const followed = '| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 100,0 -->\n\ntail'
  assert.deepEqual(tableColWidths(followed), [])
  // 重复表尾注释：读最后一条；设置后收成一条（旧行为）
  const dup = '| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 100,0 -->\n<!-- mo-cols: 120,0 -->'
  assert.deepEqual(tableColWidths(dup), [120, 0])
  const dupSet = tableSetColWidth(dup, 0, 180)
  assert.equal((dupSet.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  assert.deepEqual(tableColWidths(dupSet), [180, 0])
  // HTML 表：单元格/表内注释不是列宽且不被删；表尾多行注释可读/可改；addRow 保留注释位置。
  const htmlCell = '<table>\n<thead><tr><th>A</th><th>B</th></tr></thead>\n<tbody><tr><td><!-- mo-cols: 111,222 --></td><td>2</td></tr></tbody>\n</table>'
  assert.deepEqual(tableColWidths(htmlCell), [])
  const htmlSet = tableSetColWidth(htmlCell, 0, 150)
  assert.ok(htmlSet.includes('<td><!-- mo-cols: 111,222 --></td>'), htmlSet)
  assert.deepEqual(tableColWidths(htmlSet), [150, 0])
  const htmlBlank = '<table>\n<thead><tr><th>A</th><th>B</th></tr></thead>\n<tbody><tr><td>1</td><td>2</td></tr></tbody>\n</table>\n\n<!--\nmo-cols: 100,0\n-->'
  assert.deepEqual(tableColWidths(htmlBlank), [100, 0])
  const htmlAdded = tableAddRow(htmlBlank)
  assert.equal((htmlAdded.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  assert.ok(htmlAdded.includes('</table>\n\n<!--\nmo-cols: 100,0\n-->'), htmlAdded)
  assert.ok(htmlAdded.includes('<tr><td></td><td></td></tr>\n</tbody>'), htmlAdded)
  const htmlIns = tableInsertColAt(htmlBlank, 0)
  assert.deepEqual(tableColWidths(htmlIns), [100, 0, 0], 'new col after col0 gets 0; old widths stay')
  assert.equal((htmlIns.match(/<!--\s*mo-cols:/g) ?? []).length, 1)
  assert.ok(htmlIns.endsWith('</table>\n<!-- mo-cols: 100,0,0 -->'), htmlIns)
}
{
  // F-12：手写嵌套 <table> 明确不支持：所有表操作安全 no-op，绝不插进内层表。
  const nested =
    '<table>\n<thead><tr><th>A</th><th>B</th></tr></thead>\n<tbody>\n' +
    '<tr><td><table><tr><td>inner</td></tr></table></td><td>x</td></tr>\n' +
    '<tr><td>y</td><td>z</td></tr>\n</tbody>\n</table>'
  assert.equal(isHtmlTable(nested), false)
  assert.equal(isTable(nested), false)
  assert.equal(tableAddRow(nested), nested, 'addRow must not touch inner table')
  assert.equal(tableInsertColAt(nested, 0), nested)
  assert.equal(tableInsertCol(nested, 0), nested)
  assert.equal(tableDeleteRowAt(nested, 1), nested)
  assert.equal(tableDeleteRow(nested, nested.indexOf('y')), nested)
  assert.equal(tableSetColWidth(nested, 0, 150), nested)
  assert.equal(tableAlign(nested, 'center'), nested)
  assert.equal(tableMerge(nested, 0, 0, 0, 0), nested)
  assert.equal(tableRowCount(nested), 0)
  assert.equal(tableCellStart(nested, 0, 0), null)
  assert.equal(tableCellStartAtIndex(nested, 1, 0), null)
  assert.equal(tableCaretCell(nested, nested.indexOf('x')), null)
  assert.equal(tableNav(nested, nested.indexOf('x'), 1), null)
  assert.equal(tableDataIndex(nested, nested.indexOf('x')), -1)
  assert.equal((nested.match(/<table\b/g) ?? []).length, 2, 'both tables intact')
  // 带字面 `|` 的嵌套表也不能落到 Markdown 分支被改写
  const nestedPipe = '<table><tr><td><table><tr><td>a | b</td></tr></table></td><td>x | y</td></tr></table>'
  assert.equal(isHtmlTable(nestedPipe), false)
  assert.equal(isTable(nestedPipe), false)
  assert.equal(tableAddRow(nestedPipe), nestedPipe)
  assert.equal(tableInsertColAt(nestedPipe, 0), nestedPipe)
  assert.equal(tableDeleteRowAt(nestedPipe, 1), nestedPipe)
  assert.equal(tableSetColWidth(nestedPipe, 0, 100), nestedPipe)
}

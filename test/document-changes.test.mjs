import test from 'node:test'
import assert from 'node:assert/strict'
import { documentLink, parseDocumentLink, mergeRevisions } from '../ui/documentChanges.mjs'
test('并行修订只合并互不重叠的行，保留换行和末尾空行', () => {
  const base = 'a\r\nb\r\nc\r\n'
  assert.equal(mergeRevisions(base, base.replace('c', 'C'), base.replace('a', 'A')), 'A\r\nb\r\nC\r\n')
  assert.equal(mergeRevisions(base, base + 'd', base + 'e'), null)
  assert.equal(mergeRevisions(base, base.replace('b', 'B'), base.replace('b', '2')), null)
  assert.equal(mergeRevisions('a\nb\nc', 'a\nc', 'a\nb\nC'), 'a\nC')
  assert.equal(mergeRevisions(base, base, base + 'a'), null)
})
test('文档引用区分旧链接与固定版本，能往返保留路径里的符号', () => {
  const path = '项目/%60' + String.fromCharCode(96) + '中文：版本 2.md'
  assert.deepEqual(parseDocumentLink(documentLink({ path, version: 7 })), { path, version: 7 })
  assert.deepEqual(parseDocumentLink(documentLink({ path: '旧链接%60' })), { path: '旧链接%60' })
  for (const value of ['资料 v0：x', '资料 v9007199254740992：x', '资料 v3：', '资料：'])
    assert.equal(parseDocumentLink(String.fromCharCode(96) + value + String.fromCharCode(96)), null)
})
import {
  compareLines,
  documentSections,
  insertNote,
  collectText,
  discussionSources,
} from '../ui/documentChanges.mjs'
test('摘录限于当前讨论，跳过私聊、决定、已取消和仅自己可见的文字，按时间排序且不携带附件', () => {
  const root = {
    id: 'a',
    kind: 'post',
    spaceId: 's',
    to: '*',
    from: 'me',
    createdAt: 2,
    body: '结论',
    fileText: '不应出现',
  }
  const reply = { ...root, id: 'b', kind: 'reply', createdAt: 1, body: '依据', from: 'bot' }
  const hidden = [
    { spaceId: 'x' },
    { to: 'me' },
    { kind: 'decision' },
    { delivery: { total: 0 } },
    { from: 'demo' },
    { status: 'cancelled' },
    { body: ' ' },
  ]
  const items = discussionSources(
    [root, reply, reply, ...hidden.map((props, i) => ({ ...root, id: 'hidden' + i, ...props }))],
    's',
    { demo: { sample: true } },
    'me',
  )
  assert.deepEqual(
    items.map((row) => row.id),
    ['b', 'a'],
  )
  assert.equal(collectText(items, new Set(['a', 'b'])), '依据\n\n结论')
  assert.equal(collectText(items, new Set(['b'])), '依据')
  assert.equal('fileText' in items[0], false)
})
test('讨论补充到指定章节，保留原文、嵌套小节与换行，不把示例代码当作标题', () => {
  const doc = '# 报告\r\n## 结论\r\n### 依据\r\n~~~md\r\n## 示例\r\n~~~\r\n\r\n## 结论\r\n后记'
  const sections = documentSections(doc)
  assert.deepEqual(
    sections.map((s) => s.name),
    ['报告', '结论', '依据', '结论'],
  )
  assert.equal(
    insertNote(doc, '决定', sections[1]),
    doc.replace('~~~\r\n\r\n## 结论', '~~~\r\n\r\n决定\r\n\r\n## 结论'),
  )
  assert.equal(insertNote(doc, '补充'), doc + '\r\n\r\n补充')
  assert.equal(insertNote('第一行  \n', '说明'), '第一行  \n\n说明\n')
})
test('版本差异略过未变内容，保留行号和空行，大文档有界比较', () => {
  assert.deepEqual(compareLines('a', 'a'), [])
  assert.deepEqual(compareLines('a\nb\nc', 'a\nB\n\nc'), [
    { kind: 'removed', start: 2, text: 'b' },
    { kind: 'added', start: 2, text: 'B\n' },
  ])
  assert.deepEqual(compareLines('a\nb', 'a\nb\n'), [{ kind: 'added', start: 3, text: '' }])
  const a = '1\n'.repeat(20000),
    b = '2\n'.repeat(20000)
  const changes = compareLines(a, b)
  assert.equal(changes.length, 2)
  assert.equal(changes[0].text, a.trim())
  assert.equal(changes[1].text, b.trim())
})

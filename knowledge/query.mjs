// Shared by the Git reader and the desktop. Never split a quoted filename
// implicitly in the API. The caller chooses all terms or one literal phrase.
export function wordsFor(query, mode) {
  const phrase = query.trim().toLowerCase()
  if (mode === 'exact') return phrase ? [phrase] : []
  if (mode !== 'all') throw new Error('请选择全部关键词或完整短语')
  const words = [...new Set(phrase.split(/\s+/u).filter(Boolean))]
  if (words.length > 6) throw new Error('一次最多搜索 6 个关键词')
  return words
}

export function desktopMode(query) {
  const count = query.trim().split(/\s+/u).length
  return count > 1 && count <= 6 ? 'all' : 'exact'
}

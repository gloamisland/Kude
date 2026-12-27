// Both the browser's file picker and the receiving gateway validate the same
// bytes. Never rely on client-side checks to admit a message from another peer.
export const maxAttachmentBytes = 8192

export function checkAttachmentName(name) {
  if (
    typeof name !== 'string' ||
    !/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]{0,89}\.(?:txt|md|json)$/iu.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(name)
  )
    throw Error('请使用普通文件名和 .txt、.md 或 .json 扩展名')
}

export function checkAttachment(name, content) {
  checkAttachmentName(name)
  if (
    typeof content !== 'string' ||
    !content.length ||
    content.length > maxAttachmentBytes ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content) ||
    !content.isWellFormed()
  )
    throw Error('附件必须是 8 KiB 以内的非空 UTF-8 文本')
  const bytes = new TextEncoder().encode(content).length
  if (bytes > maxAttachmentBytes) throw Error('附件必须是 8 KiB 以内的非空 UTF-8 文本')
  return bytes
}

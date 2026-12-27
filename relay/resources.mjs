// Validation shared by sender, relay and receiver. This module deliberately
// has no Git client, filesystem access or network access.
export const validDirectoryText = (value, multiline) =>
  typeof value === 'string' &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) &&
  (multiline || !/[\r\n\t]/.test(value))

export function requireMetadata(condition, code) {
  if (!condition) {
    const message =
      code === 'invalid_git'
        ? '仅可分享无凭据的 HTTPS 或 Git SSH 仓库地址及有效分支名'
        : '仅可分享仓库内的相对文件路径，单个空间最多 200 项、64 KiB'
    throw Object.assign(new Error(message), { code, status: 400 })
  }
}

const segment = /^[\p{L}\p{N}_~.][\p{L}\p{N}_.~-]*$/u
function repository(remote) {
  if (typeof remote !== 'string' || remote.length > 2048) return false
  // Restrict SSH to the conventional public Git transport identity, never
  // propagate an employee's local account name, password or URL parameters.
  const scp = /^git@([A-Za-z0-9.-]+):(.+)$/u.exec(remote)
  const url = /^(https|ssh):\/\/((?:git@)?[A-Za-z0-9.-]+|\[[:0-9a-fA-F]+\])(?::(\d+))?\/(.+)$/u.exec(remote)
  if (!scp && !url) return false
  if (url?.[1] === 'https' && url[2].includes('@')) return false
  const host = scp ? scp[1] : url[2].replace(/^git@/, '')
  if (!host.startsWith('[') && host.split('.').some((s) => !s || s.startsWith('-') || s.endsWith('-')))
    return false
  if (url) {
    try {
      new URL(remote)
    } catch {
      return false
    }
    if (url[3] && Number(url[3]) < 1) return false
  }
  const path = scp ? scp[2] : url[4]
  return path.split('/').every((s) => segment.test(s) && !s.endsWith('.') && s !== '~')
}

export function sharedGit(value) {
  if (value === null) return null
  const { remote, branch } = value ?? {}
  requireMetadata(
    repository(remote) &&
      typeof branch === 'string' &&
      branch.length <= 240 &&
      /^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(branch) &&
      !branch.includes('..') &&
      !branch.endsWith('.') &&
      !branch.startsWith('team/proposal/') &&
      branch.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.lock')),
    'invalid_git',
  )
  return { remote, branch }
}

export function sharedRefs(value) {
  requireMetadata(Array.isArray(value) && value.length <= 200, 'invalid_refs')
  for (const path of value) {
    requireMetadata(
      typeof path === 'string' &&
        path &&
        path.length <= 1024 &&
        path.isWellFormed() &&
        !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\:*?"<>|]/.test(path) &&
        path
          .split('/')
          .every(
            (s) =>
              s &&
              !/[. ]$/.test(s) &&
              !/^(?:\.git|git~[0-9]+|aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(s),
          ),
      'invalid_refs',
    )
  }
  const refs = [...new Set(value)]
  requireMetadata(Buffer.byteLength(JSON.stringify(refs)) <= 64 * 1024, 'invalid_refs')
  return refs
}

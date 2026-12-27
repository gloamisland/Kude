import React from 'react'
import { GitCommitHorizontal } from 'lucide-react'
import { useApp } from './kit'
import { compareCitation } from '../gateway/citation.mjs'

export function Citation({ body, draft = false }) {
  const { knowledge, go } = useApp()
  const info = compareCitation(body, knowledge)
  if (!info) return null
  const { comparison, commit, stale } = info
  const local = knowledge.head
  return (
    <button
      type="button"
      className={'versionCitation ' + comparison}
      onClick={() => go('library')}
      title={
        '消息引用 ' +
        commit +
        '\n本机 ' +
        (local || '尚未连接') +
        '\n打开项目知识核对。只比较提交号，不验证消息内容。'
      }
    >
      <GitCommitHorizontal size={15} />
      <span>
        {draft ? '将分享' : '引用'} {commit.slice(0, 8)} ·{' '}
        {comparison === 'same'
          ? '与本机提交一致'
          : local
            ? '与本机 ' + local.slice(0, 8) + ' 不同'
            : '本机未连接仓库'}
        {stale ? ' · 上次同步失败' : ''}
      </span>
    </button>
  )
}

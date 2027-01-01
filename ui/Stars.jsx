import React from 'react'
import { Star } from 'lucide-react'
import { useApp, IconButton } from './kit'
export function useStars(personal = false) {
  const { stars, run, relay, busy } = useApp()
  const team = !personal && relay.status !== 'local'
  const paths = stars?.[team ? 'team' : 'local'] || []
  return {
    paths,
    busy,
    toggle: (path) => run('starDocument', { team, path, starred: !paths.includes(path) }),
  }
}
export function StarButton({ path }) {
  const { paths, toggle, busy } = useStars()
  const active = paths.includes(path)
  return (
    <IconButton
      className="starDoc"
      title={active ? '取消收藏' : '收藏到工作台'}
      aria-pressed={active}
      disabled={busy}
      onClick={() => toggle(path)}
    >
      <Star size={15} fill={active ? 'currentColor' : 'none'} />
    </IconButton>
  )
}

import React from 'react'
import { ChevronDown, Layers, LockKeyhole } from 'lucide-react'
import './spacePicker.css'

// Chromium's customizable select keeps native keyboard navigation and a
// top-layer picker, including when the control itself is inside a dialog.
export function SpacePicker({ spaces, value, onChange, filter = false, resetSelection = false }) {
  const current = spaces.find((space) => space.id === value)
  const Icon = current?.memberIds ? LockKeyhole : Layers
  const label = filter ? '筛选协作空间' : '接入空间'
  const hint = filter
    ? '按空间查看参与同一需求的会话'
    : resetSelection
      ? '切换空间后需要重新勾选会话'
      : '同一需求的会话在一个空间里协作'
  return (
    <label className="spacePicker" data-filter={filter} data-scoped={filter && !!value}>
      <Icon size={14} aria-hidden />
      {!filter && <span>接入空间</span>}
      <strong className="ell">{current?.name || '全部空间'}</strong>
      <ChevronDown size={14} aria-hidden />
      <select
        aria-label={label}
        title={label + ' · ' + hint}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <optgroup label={hint}>
          {filter && <option value="">全部空间</option>}
          {spaces.map((space) => (
            <option
              key={space.id}
              value={space.id}
              data-detail={[space.memberIds && '仅限指定成员', space.description].filter(Boolean).join(' · ')}
              title={space.description || space.name}
            >
              {space.name}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  )
}

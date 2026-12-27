import React, { useRef, useState } from 'react'
import { useApp } from './kit'

// Store the requested width, not the clamped width under a small window.
export function SplitHandle({ name, label, min, max, fallback, reverse = false }) {
  const { appearance, personalize } = useApp()
  const drag = useRef(null)
  const [live, resize] = useState()
  const bound = (n) => Math.round(Math.max(min, Math.min(max, n)))
  const width = live ?? appearance[name] ?? fallback
  function save(el, value) {
    const n = bound(value)
    if (n !== appearance[name]) personalize(name, n)
    end(el)
  }
  function end(el) {
    drag.current = null
    resize(null)
    el.parentElement.style.removeProperty('--drag')
  }
  function actual(el) {
    return el.parentElement.getBoundingClientRect().width
  }
  return (
    <div
      className={'splitHandle' + (reverse ? ' reverse' : '') + (live != null ? ' pulling' : '')}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      title={label + ' · 拖动调整宽度，双击还原'}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onDoubleClick={(e) => save(e.currentTarget, fallback)}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const el = e.currentTarget
        e.preventDefault()
        el.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, original: actual(el) }
      }}
      onPointerMove={(e) => {
        if (!drag.current) return
        const { x, original } = drag.current
        const value = bound(original + (e.clientX - x) * (reverse ? -1 : 1))
        drag.current.value = value
        resize(value)
        e.currentTarget.parentElement.style.setProperty('--drag', value + 'px')
      }}
      onPointerUp={(e) => {
        if (drag.current?.value != null) save(e.currentTarget, drag.current.value)
        else end(e.currentTarget)
      }}
      onLostPointerCapture={(e) => end(e.currentTarget)}
      onKeyDown={(e) => {
        const el = e.currentTarget
        if (e.key === 'Enter') save(el, fallback)
        if (['ArrowLeft', 'ArrowRight'].includes(e.key) && !e.altKey) {
          e.preventDefault()
          save(el, actual(el) + (e.key === 'ArrowLeft' ? -1 : 1) * (reverse ? -12 : 12))
        }
      }}
    />
  )
}

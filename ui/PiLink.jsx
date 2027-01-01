import React, { useEffect, useState } from 'react'
import { CopyButton, useApp } from './kit'

export function PiLink({ a, data }) {
  const { run, busy, offline } = useApp()
  const [until, setUntil] = useState(data?.piUntil || 0)
  useEffect(() => {
    if (a.connected) setUntil(0)
    if (!until) return
    const timer = setTimeout(() => setUntil(0), Math.max(0, until - Date.now()))
    return () => clearTimeout(timer)
  }, [until, a.connected, a.participationVersion])
  if (!data?.piExtension) return null
  const path = JSON.stringify(data.piExtension)
  const offer = (cancel) =>
    run('piConnect', { id: a.id, participationVersion: a.participationVersion, cancel }, (r) =>
      setUntil(r.until),
    )
  return (
    <section className="piLink">
      <b>在当前 Pi 会话加载工具 · 实验性</b>
      <p className="hint">
        只注册项目工具，不会主动提醒会话。首次使用请核对本机扩展路径，将它加入 Pi 个人设置的 extensions
        数组，在原会话执行 /reload。
      </p>
      <div className="row">
        <code className="ell grow" title={data.piExtension}>
          {data.piExtension}
        </code>
        <CopyButton text={path} title="复制路径" labelled />
      </div>
      <div className="row wrap">
        {a.connected ? (
          <span>该身份已有连接</span>
        ) : (
          <>
            <button
              className="btn sm"
              type="button"
              disabled={busy || offline || a.paused}
              onClick={() => offer(!!until)}
            >
              {until ? '取消等待' : '允许 Pi 接入'}
            </button>
            <small role="status">
              {until
                ? '请在 5 分钟内用 /workspace 选择此身份，再用 /mcp 确认连接。'
                : '在原会话用 /workspace 选择「' + a.name + '」。'}
            </small>
          </>
        )}
      </div>
    </section>
  )
}

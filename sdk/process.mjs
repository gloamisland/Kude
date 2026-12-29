// Node-based SDK tools and development gateway. Desktop implements the same wire protocol in Rust.
import { execFile } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
export const processLimit = 64 * 1024 * 1024
export function invokeProcess(path, manifest, method, params, signal) {
  if (!isAbsolute(path) || manifest.transport !== 'process') throw Error('进程插件无效')
  const frame =
    JSON.stringify({ method: 'init', protocol: 1, manifest }) +
    '\n' +
    JSON.stringify({ method, key: 1, params }) +
    '\n'
  if (Buffer.byteLength(frame) > 2097152) throw Error('请求过大')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|PATH|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|LANG|XDG_RUNTIME_DIR|XDG_CONFIG_HOME)$/i.test(
        key,
      ),
    ),
  )
  return new Promise((resolve, reject) => {
    const child = execFile(
      path,
      [],
      {
        env,
        windowsHide: true,
        cwd: dirname(path),
        signal,
        timeout: method === 'discover' ? 5500 : 20000,
        maxBuffer: 2097152,
        encoding: 'utf8',
      },
      (error, output) => {
        if (!error) {
          try {
            const response = JSON.parse(output)
            if (response?.key === 1 && response.ok === true && Object.hasOwn(response, 'result'))
              return resolve(response.result)
          } catch {}
        }
        reject(Error('插件执行失败或未返回有效结果'))
      },
    )
    child.stdin?.on('error', () => reject(Error('插件未能接收请求')))
    child.stdin?.end(frame)
  })
}

import type { Delivery } from './index.js'
export interface SessionTools {
  readonly action: Delivery['action']
  readonly handshake: boolean
  contextStamp(): Promise<{ knowledge: string; discussion: string }>
  list(): Promise<
    ReadonlyArray<{ readonly name: string; readonly description: string; readonly inputSchema: object }>
  >
  perform(args?: Record<string, unknown>): Promise<unknown>
  call(name: string, args?: Record<string, unknown>): Promise<unknown>
}
export declare function sessionTools(options: {
  pluginId: string
  host?: string
  sessionId: string
  notice: Delivery
  signal?: AbortSignal
}): SessionTools
export declare function sameBinding(a: SessionTools, b: SessionTools): boolean
export interface SessionContext {
  readonly tools?: SessionTools
  readonly sessionId: string
  /** Merge only into the selected session's tool subprocess environment. */
  readonly toolEnv: Readonly<Record<string, string>>
}
export interface ExposureOptions {
  pluginId: string
  host?: string
  sessionId: string
  sessionEnv?: string
  title?: string
  notificationMode?: 'silentHandshake' | 'channel'
  cwd?: string
  root?: string
  /** Return false or throw if the exact session cannot accept this notice. */
  onNotice(text: string, context: SessionContext): void | boolean | Promise<void | boolean>
}
export interface LiveSession {
  readonly toolEnv: SessionContext['toolEnv']
  close(): Promise<void>
}
export declare function exposeSession(options: ExposureOptions): Promise<LiveSession>

/** Optional local picker metadata, never a delivery target. */
export declare function exposeSessionCatalog(options: {
  pluginId: string
  root?: string
  list(signal: AbortSignal): Promise<
    ReadonlyArray<{
      id: string
      title?: string
      cwd?: string
      updatedAt?: number
    }>
  >
}): Promise<Pick<LiveSession, 'close'>>

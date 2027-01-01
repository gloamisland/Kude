import type { Delivery } from './index.js'
export interface SessionTools {
  readonly action: Delivery['action']
  readonly handshake: boolean
  contextStamp(): Promise<{ knowledge: string; discussion: string; hasChanges?: boolean }>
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

export type LocalMaterial = {
  title: string
  content: string
  folder?: string
  project?: string
  reason?: string
  base?: number
}
export declare const offerTool: { name: 'offer_material'; description: string; inputSchema: object }
export declare function offerMaterial(
  host: string,
  args: LocalMaterial,
  root?: string,
  session?: string,
): Promise<{ savedLocally: true; shared: false; hint: string }>
export declare const materialTool: { name: 'request_material'; description: string; inputSchema: object }
export declare const askOnceTool: { name: 'ask_team_once'; description: string; inputSchema: object }
export declare function requestMaterial(
  host: string,
  session: string,
  args: { query: string; project?: string; purpose?: string; question?: string } | { requestId: string },
  root?: string,
  waitMs?: number,
): Promise<
  | { status: 'pending'; requestId: string; hint: string }
  | {
      scope: 'single_snapshot' | 'project_read'
      document: { project: string; path: string; version: number; content: string }
      hint: string
    }
  | { scope: 'one_public_reply'; reply: string; hint: string }
  | { scope: 'project_search'; matches: { project: string; path: string; version: number }[]; hint: string }
  | { status: 'unavailable'; hint?: string }
>
export declare function materialGuidance(root?: string): Promise<string>

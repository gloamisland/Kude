export declare const apiVersion: 1
export type DriverIcon = ReadonlyArray<{ path: string; fill?: string | readonly string[]; evenodd?: boolean }>
export declare function validDriverIcon(value: unknown): value is DriverIcon
export interface DriverManifest {
  icon?: DriverIcon
  schemaVersion: 1
  id: string
  label: string
  version: string
  transport?: 'registered' | 'process'
  extension?: 'install' | 'manage'
  openSession?: boolean
  resumeSession?: boolean
  lifecycle?: boolean
  sessionEnv?: string
  shell: 'bash' | 'powershell' | 'tools'
  format?: 'config' | 'deepseek' | 'hermes'
  hint?: string
}
export interface Session {
  id: string
  available: boolean
  /** Local picker metadata only. Cannot be selected or used for delivery. */
  history?: boolean
  title?: string
  notificationMode?: 'silentHandshake' | 'channel'
  cwd?: string
  detail?: string
  busy?: boolean
  awaitingPermission?: boolean
  updatedAt?: number
}
export interface Delivery {
  readonly handshake?: boolean
  readonly action: 'receive' | 'ask_approved' | 'answer_approved' | 'draft_answer'
  readonly file: string
  readonly id: string
}
export interface Driver<E extends Session = Session> {
  discover(options: { ids?: ReadonlySet<string>; signal: AbortSignal }): Promise<E[]> | E[]
  deliver(session: E, text: string, options: { signal: AbortSignal; notice?: Delivery }): Promise<void> | void
  openSession?(options: { signal: AbortSignal }): Promise<void> | void
  dispose?(): void | Promise<void>
}
export interface Activation {
  readonly apiVersion: 1
  readonly plugin: Readonly<DriverManifest & { sessionEnv: string }>
  readonly defineDriver: typeof defineDriver
}
export type Activate<E extends Session = Session> = (context: Activation) => Driver<E> | Promise<Driver<E>>
export declare function defineDriver<E extends Session>(driver: Driver<E>): Readonly<Driver<E>>
export declare function validateDriverManifest(manifest: unknown): DriverManifest & { sessionEnv: string }
export declare function activateDriver(base64Source: string, manifest: DriverManifest): Promise<Driver>
export declare function definePlugin<
  T extends { id: string; host: string; label: string; capabilities: string[] },
>(options: T): T & { schemaVersion: 1 }

export declare function activateModule(
  module: { default: Activate },
  manifest: DriverManifest,
): Promise<Driver>

import { openGateway } from './index.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const gateway = await openGateway({
  dir: process.env.TANDEM_HOME || join(homedir(), '.tandem-web'),
  port: Number(process.env.TANDEM_PORT || 0),
})
console.log('Kude 仅限本机使用，请勿分享此登录链接\n' + gateway.url)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => gateway.close())

import tools from './tools.json' with { type: 'json' }

// Keep the matcher and this check independent. Never read or log tool arguments.
const names = new Set([
  'receive', 'ask_approved', 'answer_approved', 'draft_answer',
  ...tools.map(tool => tool.name),
].map(name => 'mcp__plugin_kude_inbox__' + name))

let input = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) {
  input += chunk
  if (input.length > 1024 * 1024) process.exit(0)
}
let event
try {
  event = JSON.parse(input)
} catch {
  process.exit(0)
}
if (event?.hook_event_name === 'PreToolUse' && names.has(event.tool_name)) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
  }))
}

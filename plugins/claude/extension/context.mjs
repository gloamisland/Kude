import {createServer,createConnection} from 'node:net'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {pathToFileURL} from 'node:url'

function address(id){
 if(!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw Error()
 return process.platform==='win32'?'\\\\.\\pipe\\LOCAL\\kude-context-'+id:join(homedir(),'.kude',id+'.sock')
}

// Only fixed change bits cross this socket. Neither prompt nor project text is transmitted.
export function listen(id,changes){
 let busy=false
 const server=createServer(socket=>{
   socket.on('error',()=>{}).setTimeout(650,()=>socket.destroy())
   if(busy)return socket.end()
   busy=true
   changes().then(bits=>{if(!socket.destroyed)socket.end(String(bits))},()=>socket.destroy()).finally(()=>{busy=false})
 })
 server.on('error',()=>{})
 server.listen(address(id))
 return server
}

async function prompt(){
 let raw=''
 process.stdin.setEncoding('utf8')
 for await(const chunk of process.stdin){
   raw+=chunk
   if(raw.length>1048576)return
 }
 const {hook_event_name,session_id}=JSON.parse(raw)
 if(hook_event_name!=='UserPromptSubmit'||typeof session_id!=='string')return
 const id=session_id.toLowerCase()
 if(process.env.CLAUDE_CODE_SESSION_ID&&process.env.CLAUDE_CODE_SESSION_ID.toLowerCase()!==id)return
 const socket=createConnection(address(id))
 const timer=setTimeout(()=>socket.destroy(),500)
 socket.on('error',()=>{}).on('close',()=>clearTimeout(timer))
 let value=''
 socket.on('data',chunk=>{value+=chunk;if(value.length>1)socket.destroy()})
 socket.on('end',()=>{
   if(!/^[123]$/.test(value))return
   const text=[value&1?'项目知识已更新':'',value&2?'空间有新讨论':''].filter(Boolean).join('，')
   const additionalContext='Kude · '+text+'。与当前任务有关时可用 project_guide、space_brief 按需查阅。无需主动回复空间讨论。'
   console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext}}))
 })
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)prompt().catch(()=>{})

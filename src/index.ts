import { lstatSync, readFileSync } from 'node:fs'
import { createApp } from './app.js'
process.umask(0o077)
const secret=(name:string)=>readFileSync('secrets/'+name)
function webHash() {
  try { lstatSync('secrets/web.scrypt') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return secret('web.scrypt').toString('utf8').trim()
}
const hosts=(process.env.PM_HOSTS??'').toLowerCase().split(',').map(s=>s.trim()).filter(Boolean)
const key=secret('vault.key')
const app=createApp({data:'data',backups:'backups',assets:'dist/public',key,hosts,autoBackup:true,
  tokenHash:secret('token.sha256').toString('ascii').trim(),webHash:webHash(),tls:{key:secret('server.key'),cert:secret('server.crt')}})
key.fill(0)
await app.listen({host:'0.0.0.0',port:8787})
console.log('私人记忆库 1.1.0 已启动')
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,async()=>{await app.close()})

import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { createReadStream, readFileSync, readdirSync } from 'node:fs'
import { join, extname } from 'node:path'
import { z } from 'zod'
import { id, version, draft, query, Problem, MAX_FILE } from './contract.js'
import { Store } from './store.js'
import { Uploads, renderImage } from './media.js'
import { registerMcp } from './mcp.js'
import { Snapshots } from './snapshots.js'

export interface Options {
  data:string, backups:string, key:Buffer, tokenHash:string, hosts:string[],
  webHash?:string, assets?:string, tls?:{key:Buffer, cert:Buffer}, autoBackup?:boolean
}
const hash = (value:string)=>createHash('sha256').update(value).digest()
const digestFormat = /^[a-f0-9]{64}$/
function webVerifier(encoded:string) {
  const parts = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(encoded)
  if(!parts) throw new Error('WebUI 密码摘要格式不正确')
  const salt = Buffer.from(parts[1], 'hex'), digest = Buffer.from(parts[2], 'hex')
  return (password:string)=>new Promise<boolean>((resolve,reject)=>{
    scrypt(password, salt, 32, { N:32768, r:8, p:3, maxmem:64*1024*1024 }, (error,derived)=>{
      if(error) return reject(error)
      resolve(timingSafeEqual(digest,derived))
    })
  })
}
const types:Record<string,string>={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.woff2':'font/woff2'}
const record = z.object({id}), rev = z.strictObject({version}), update = z.strictObject({...draft.shape,version})
const login = z.strictObject({token:z.string().min(1).max(256)})
const cookie = '__Host-pmemory_v1'
const ttl=12*3600
function session(req:FastifyRequest) {
  return req.headers.cookie?.split(/;\s*/).find(c=>c.startsWith(cookie+'='))?.slice(cookie.length+1) || ''
}
function setSession(sid:string){return cookie+'='+sid+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='+(sid?ttl:0)}

export function createApp(opts:Options) {
  if (!digestFormat.test(opts.tokenHash) || !opts.hosts.length) throw new Error('请配置访问令牌摘要和允许访问的地址')
  const tokenDigest=Buffer.from(opts.tokenHash,'hex')
  const verifyWeb=opts.webHash === undefined ? undefined : webVerifier(opts.webHash)
  const app=Fastify({logger:false,bodyLimit:38*1024*1024,requestTimeout:120_000, ...(opts.tls?{https:opts.tls}:{})}) as unknown as FastifyInstance
  const store=new Store(opts.data,opts.key)
  const snapshots=new Snapshots(store.db,opts.backups)
  const uploads=new Uploads()
  const sessions=new Map<string,number>(), failures=new Map<string,{time:number,n:number}>()
  const valid=(s:string,digest:Buffer)=>s.length>0 && s.length<257 && timingSafeEqual(digest,hash(s))
  function bad(ip:string){
    const prev=failures.get(ip)
    if(!prev||Date.now()-prev.time>=60000) failures.set(ip,{time:Date.now(),n:1})
    else prev.n++
    throw new Problem(401,'访问凭据不正确')
  }
  const timer=setInterval(()=>{
    for (const [key,time] of sessions) if(time<=Date.now()) sessions.delete(key)
    for (const [ip,prev] of failures) if(Date.now()-prev.time>=60000) failures.delete(ip)
  },60000).unref()
  app.addHook('onClose',async()=>{clearInterval(timer);uploads.close();await snapshots.close();store.close()})
  app.addHook('onReady',async()=>{if(opts.autoBackup)snapshots.start()})
  app.addHook('onRequest',async(req,rep)=>{
    rep.headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':"default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"})
    const path=req.routeOptions.url
    const host=req.headers.host?.toLowerCase(), origin=req.headers.origin
    if (!host || !opts.hosts.includes(host) || (origin!==undefined && origin!== (opts.tls?'https://':'http://')+host)) throw new Problem(403,'访问地址或来源不受信任')
    const bearerRoute = path === '/mcp' || path?.startsWith('/mcp/')
    if(!bearerRoute && !path?.startsWith('/api/')) return
    const prev=failures.get(req.ip)
    if(prev && prev.n>=15 && Date.now()-prev.time<60000) throw new Problem(429,'尝试次数过多，请稍后再试')
    if(bearerRoute) {
      const auth=req.headers.authorization
      if(auth?.startsWith('Bearer ')&&valid(auth.slice(7),tokenDigest))return
      rep.header('WWW-Authenticate','Bearer realm="private-memory"')
      if(auth) bad(req.ip)
      throw new Problem(401,'需要私人库令牌')
    }
    if(req.method==='POST' && !origin) throw new Problem(403,'请从私人库网页操作')
    if(path!=='/api/login' && (sessions.get(session(req))||0)<=Date.now()) throw new Problem(401,'请重新解锁私人库')
  })
  app.setErrorHandler((error:unknown,_req,rep)=>{
    if(error instanceof Problem) return rep.code(error.status).send({error:error.message})
    if(error instanceof z.ZodError) return rep.code(400).send({error:'请检查资料格式、长度和必填项'})
    const code=Number((error as {statusCode?:number}).statusCode)
    if(code>=400&&code<500) return rep.code(code).send({error:code===413?'资料超出大小限制':'请求格式不正确'})
    console.error('request_failed',error instanceof Error?error.name:'InternalError')
    return rep.code(500).send({error:'操作未完成，请检查存储空间及服务状态'})
  })
  app.setNotFoundHandler((_,rep)=>rep.code(404).send({error:'没有这个页面'}))
  app.get('/health',async(_,rep)=>rep.code(204).send())
  app.post('/api/login',{bodyLimit:1024},async(req,rep)=>{
    const password=login.parse(req.body).token
    if(!(verifyWeb ? await verifyWeb(password) : valid(password,tokenDigest))) bad(req.ip)
    failures.delete(req.ip); sessions.delete(session(req))
    const sid=randomBytes(32).toString('hex')
    if(sessions.size>=128) sessions.delete(sessions.keys().next().value!)
    sessions.set(sid,Date.now()+ttl*1000)
    return rep.header('Set-Cookie',setSession(sid)).send({ok:true})
  })
  app.get('/api/session',async()=>({ok:true}))
  app.post('/api/logout',async(req,rep)=>{sessions.delete(session(req));return rep.header('Set-Cookie',setSession('')).send({ok:true})})
  app.post('/api/search',async req=>store.lookup(query.parse(req.body)))
  app.get('/api/entries/:id',async req=>store.get(record.parse(req.params).id))
  app.post('/api/entries',async req=>store.create(draft.parse(req.body)))
  app.post('/api/entries/:id',async req=>{
    const {version,...data}=update.parse(req.body)
    return store.update(record.parse(req.params).id,version,data)
  })
  for(const action of ['trash','restore','purge'] as const) app.post('/api/entries/:id/'+action,async req=>store[action](record.parse(req.params).id,rev.parse(req.body).version)??{ok:true})
  app.post('/api/entries/:id/pin',async req=>{
    const edit=z.strictObject({version,pinned:z.boolean()}).parse(req.body)
    return store.pin(record.parse(req.params).id,edit.version,edit.pinned)
  })
  const revisionParams=z.object({id,revision:z.coerce.number().int().positive()})
  app.get('/api/entries/:id/history',async req=>{
    const {limit,offset}=z.object({limit:z.coerce.number().int().min(1).max(50).optional(),offset:z.coerce.number().int().nonnegative().optional()}).parse(req.query)
    return store.history(record.parse(req.params).id,limit,offset)
  })
  app.get('/api/entries/:id/history/:revision',async req=>{
    const p=revisionParams.parse(req.params)
    return store.revision(p.id,p.revision)
  })
  app.post('/api/entries/:id/history/:revision/restore',async req=>{
    const p=revisionParams.parse(req.params)
    return store.restoreVersion(p.id,rev.parse(req.body).version,p.revision)
  })
  app.addContentTypeParser('application/octet-stream',{parseAs:'buffer',bodyLimit:MAX_FILE},(_req,body,done)=>done(null,body))
  app.post('/mcp/uploads',{bodyLimit:MAX_FILE},async req=>{
    if(!Buffer.isBuffer(req.body))throw new Problem(415,'请以 application/octet-stream 发送原文件')
    return uploads.stage(z.object({name:z.string()}).parse(req.query).name,req.body)
  })
  const fileQuery=z.object({
    version:z.coerce.number().int().positive().optional(),download:z.string().optional(),
    variant:z.enum(['thumbnail','preview','original']).default('original'),
  })
  for(const prefix of ['/api','/mcp']) app.get(prefix+'/entries/:id/files/:fileId',async(req,rep)=>{
    const p=z.object({id,fileId:id}).parse(req.params)
    const options=fileQuery.parse(req.query)
    const file=store.file(p.id,p.fileId,options.version)
    const {mime,bytes}=await renderImage(file,options.variant)
    const download=options.download==='1'||!mime.startsWith('image/')
    const name=options.variant==='original'?file.meta.name:options.variant+'.webp'
    const encoded=encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))
    return rep.type(download?'application/octet-stream':mime)
      .header('Content-Disposition',(download?'attachment':'inline')+"; filename*=UTF-8''"+encoded).send(bytes)
  })
  app.post('/api/backup',async(_,rep)=>{
    const name=await snapshots.take()
    return rep.header('Content-Disposition','attachment; filename="'+name+'"').type('application/octet-stream').send(createReadStream(join(opts.backups,name)))
  })
  registerMcp(app,store,uploads)
  if(opts.assets) for (const file of readdirSync(opts.assets,{recursive:true,encoding:'utf8'})) {
    const type=types[extname(file)]
    if(!type || !/^[a-zA-Z0-9._/-]+$/.test(file))continue
    const data=readFileSync(join(opts.assets,file))
    app.get(file==='index.html'?'/':'/'+file,async(_,rep)=>rep.type(type).send(data))
  }
  return app
}

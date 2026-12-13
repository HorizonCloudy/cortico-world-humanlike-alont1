import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { admin, namespace } from './admin.mjs'

const hash = s => createHash('sha256').update(s).digest('hex')
const fail = (status, message) => { throw Object.assign(Error(message), {status}) }
function text(s, max) {
  if (typeof s !== 'string' || !s.trim() || !s.isWellFormed() || [...s].length > max ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(s)) fail(400,'文本无效或过长')
  return s
}
function bookId(id) {
  if (typeof id !== 'string' || !/^b[1-9]\d{0,14}$/.test(id)) fail(400,'无效书号')
  return Number(id.slice(1))
}
const normalize = s => s.normalize('NFKC').toLowerCase()
const card = r => ({id:'b'+r.n,parent:r.parent ? 'b'+r.parent : null,cover:r.cover,state:r.state})

export function createLibrary(db) {
  db.exec([
    'PRAGMA foreign_keys=ON', 'PRAGMA synchronous=FULL', 'PRAGMA max_page_count=65536',
    'CREATE TABLE IF NOT EXISTS prefs(k TEXT PRIMARY KEY,value TEXT)',
    'CREATE TABLE IF NOT EXISTS authors(subject TEXT PRIMARY KEY,alias TEXT UNIQUE)',
    'CREATE TABLE IF NOT EXISTS books(n INTEGER PRIMARY KEY,owner TEXT,hash TEXT UNIQUE,parent INTEGER REFERENCES books(n),cover TEXT,words TEXT,body TEXT,state TEXT,at INTEGER)',
    'CREATE INDEX IF NOT EXISTS by_owner ON books(owner,n)',
    'CREATE INDEX IF NOT EXISTS by_state ON books(state,n)',
    "CREATE TRIGGER IF NOT EXISTS immutable BEFORE UPDATE OF n,owner,hash,parent,cover,words,body,at ON books BEGIN SELECT RAISE(ABORT,'immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS keep_books BEFORE DELETE ON books BEGIN SELECT RAISE(ABORT,'immutable'); END",
  ].join(';'))
  const sql = s => db.prepare(s)
  function page({cursor=Number.MAX_SAFE_INTEGER,q=''},filter,value) {
    if (!Number.isSafeInteger(cursor) || cursor<1) fail(400,'游标无效')
    const terms = q==='' ? [] : normalize(text(q,100).trim()).split(/\s+/)
    if (terms.length>12) fail(400,'关键词过多')
    const cond = " AND (instr(words,?) OR 'b'||n=? OR 'b'||parent=?)"
    const rows = sql('SELECT n,cover,parent,state FROM books WHERE '+filter+'=? AND n<?'+cond.repeat(terms.length)+' ORDER BY n DESC LIMIT 6')
      .all(value,cursor,...terms.flatMap(t=>[t,t,t]))
    return {items:rows.slice(0,5).map(card),nextCursor:rows.length===6 ? rows[4].n : null}
  }
  function get(id,allowed) {
    const r = sql('SELECT * FROM books WHERE n=?').get(bookId(id))
    if (!r || !allowed(r)) fail(404,'书号不存在或不可见')
    return r
  }
  function read(r) {
    return {...card(r),body:r.body,author:sql('SELECT alias FROM authors WHERE subject=?').get(r.owner).alias}
  }
  function state(r,next) {
    if (next==='public' && r.state!=='pending') fail(409,'只能批准待审稿')
    sql('UPDATE books SET state=? WHERE n=?').run(next,r.n)
    return {id:'b'+r.n,state:next,hidden:next==='hidden'}
  }
  function moderate(op) {
    if (op.action==='queue') return page(op,'state','pending')
    const r = get(op.id,r=>r.state!=='hidden')
    if (op.action==='read') return read(r)
    if (op.action==='approve') return state(r,'public')
    if (op.action==='hide') return state(r,'hidden')
    fail(400,'未知操作')
  }
  function bot(auth,op) {
    const {subject,installationId,deviceId} = auth
    const key = JSON.stringify([subject,installationId,deviceId])
    const stored = sql('SELECT value FROM prefs WHERE k=?').get(key)
    const p = stored ? JSON.parse(stored.value) : {policy:{read:false,publish:false},enabled:true,contributing:true}
    const {action,id} = op
    if (action==='policy' || action==='ownerHide') {
      if (typeof op.adminKey!=='string' || !/^[0-9a-f]{64}$/.test(op.adminKey) || hash(op.adminKey)!==deviceId)
        fail(403,'需要安装面板授权')
    }
    if (action==='policy') {
      const {read,publish} = op
      if (typeof read!=='boolean' || typeof publish!=='boolean' || publish && !read) fail(400,'权限无效')
      p.policy={read,publish}
    }
    if (action==='switch') {
      if (op.enabled===undefined && op.contributing===undefined) fail(400,'未指定开关')
      for (const [k,allowed] of [['enabled',p.policy.read],['contributing',p.policy.publish]]) {
        if (op[k]===undefined) continue
        if (typeof op[k]!=='boolean') fail(400,'开关无效')
        if (op[k] && !allowed) fail(403,'管理员未授权')
        p[k]=op[k]
      }
    }
    if (action==='switch'||action==='policy') sql('INSERT OR REPLACE INTO prefs VALUES(?,?)').run(key,JSON.stringify(p))
    const canRead=p.enabled && p.policy.read, canPublish=canRead && p.contributing && p.policy.publish
    if (['status','policy','switch'].includes(action)) return {...p,canRead,canPublish}
    if (action==='ownerHide') return state(get(id,r=>r.owner===subject),'hidden')
    if (!canRead) fail(403,'访问未开启')
    if (action==='hide') return state(get(id,r=>r.owner===subject),'hidden')
    if (action==='search') return op.mine===true ? page(op,"state!='hidden' AND owner",subject) : page(op,'state','public')
    if (action==='read') return read(get(id,r=>r.state==='public'||r.state==='pending' && r.owner===subject))
    if (action!=='publish') fail(400,'未知操作')
    if (!canPublish) fail(403,'投稿未开启')
    const cover=text(op.cover,100).trim(), body=text(op.body,8000)
    if (/[\r\n\t\u2028\u2029]/.test(cover)) fail(400,'封皮须为单行')
    const parent=op.parent===undefined ? null : bookId(op.parent)
    const digest=hash(JSON.stringify([subject,parent,cover,body]))
    const old=sql('SELECT n,state FROM books WHERE hash=?').get(digest)
    if (old) return {id:'b'+old.n,created:false,state:old.state}
    if (parent) get(op.parent,r=>r.state==='public')
    const now=Date.now()
    if (sql('SELECT count(*) AS n FROM books WHERE owner=? AND at>?').get(subject,now-86400000).n>=50)
      fail(429,'本 Bot 的单日投稿已满')
    sql('INSERT OR IGNORE INTO authors VALUES(?,?)').run(subject,randomUUID())
    const {lastInsertRowid}=sql("INSERT INTO books(owner,hash,parent,cover,words,body,state,at) VALUES(?,?,?,?,?,?,'pending',?)")
      .run(subject,digest,parent,cover,normalize(cover),body,now)
    return {id:'b'+lastInsertRowid,created:true,state:'pending'}
  }
  return {bot,moderate}
}

async function identity(token, secret) {
  if (!secret) fail(503,'FFA 服务尚未开通')
  let auth
  try {
    const res=await fetch('https://8.148.13.225:8443/v1/introspect',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Basic '+Buffer.from(namespace+':'+secret).toString('base64')},
      body:JSON.stringify({token}),signal:AbortSignal.timeout(6000),redirect:'error',
    })
    const reply=await res.json()
    if (!res.ok || reply.ok!==true) throw Error()
    auth=reply.result
  } catch { fail(503,'FFA 身份校验暂不可用') }
  if (auth?.active!==true || auth.issuer!=='https://ffahub.net' || auth.audience!==namespace ||
    auth.principalType!=='bot' || auth.role!=='connector' || !Array.isArray(auth.scope) || !auth.scope.includes('bot:connect') ||
    !auth.subject || !auth.installationId || !auth.deviceId || !(auth.expiresAt>Date.now())) fail(403,'无效的书库 Bot 安装')
  return auth
}

export function service(db,env=process.env) {
  const {bot,moderate}=createLibrary(db)
  const root='/humanlike-books/'
  const server=createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
    const respond=(status,payload)=>res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(payload))
    try {
      if (req.url===root+'health' && req.method==='GET') return respond(200,{ok:true,ffaConfigured:!!env.FFA_SECRET,authorConfigured:!!env.AUTHOR_KEY})
      const isAdmin=req.url===root+'v1/admin'
      if (req.method!=='POST'||(!isAdmin && req.url!==root+'v1/books')) fail(404,'未知接口')
      const chunks=[]
      let size=0
      for await(const b of req) {
        if ((size+=b.length)>65536) fail(413,'请求过大')
        chunks.push(b)
      }
      let op
      try { op=JSON.parse(Buffer.concat(chunks)) } catch { fail(400,'无效 JSON') }
      if (!op || typeof op!=='object' || Array.isArray(op)) fail(400,'无效请求')
      let auth
      if (!isAdmin) {
        const token=/^Bearer ([\w-]{8,2048})$/.exec(req.headers.authorization??'')?.[1]
        if (!token) fail(401,'需要 Bot 配对')
        auth=await identity(token,env.FFA_SECRET)
      }
      db.exec('BEGIN IMMEDIATE')
      let result
      try {
        result=isAdmin ? admin(db,env.AUTHOR_KEY,op,moderate) : bot(auth,op)
        db.exec('COMMIT')
      } catch (err) { if (db.isTransaction) db.exec('ROLLBACK'); throw err }
      respond(200,{ok:true,result})
    } catch (e) { respond(e.status??500,{ok:false,message:e.status ? e.message : '服务错误'}) }
  })
  server.maxConnections=32
  return server
}

if (import.meta.main) {
  const server=service(new DatabaseSync(process.env.BOOK_DB))
  if (process.env.LISTEN_FDS==='1' && +process.env.LISTEN_PID===process.pid) server.listen({fd:3})
  else server.listen(Number(process.env.PORT||18479),'127.0.0.1')
}

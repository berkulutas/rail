import http from 'node:http'
import fs from 'node:fs'
import {randomBytes,timingSafeEqual} from 'node:crypto'
import * as push from 'web-push'
import {plan,refresh} from './provider.js'
import {events} from './alerts.js'

process.umask(0o077)
const origin=process.env.ORIGIN || 'http://127.0.0.1:8794'
const places=JSON.parse(process.env.PLACES)
const coords=id=>{const p=places.find(x=>x.id===id);return p && `${p.lat},${p.lon}`}
const code=process.env.PAIR_CODE
if(!code || code.length<12 || !coords('a') || !coords('b')) throw Error('Configure places and a strong pairing code')
const file=(process.env.DATA_DIR||'data')+'/state.json'
fs.mkdirSync(process.env.DATA_DIR||'data',{recursive:true})
const token=()=>randomBytes(32).toString('hex')
const db=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{keys:push.generateVAPIDKeys(),sessions:[],active:null,subscriptions:{},sent:[]}
function save(){fs.writeFileSync(file+'.tmp',JSON.stringify(db));fs.renameSync(file+'.tmp',file)}
save()
push.setVapidDetails('https://github.com/berkulutas/rail',db.keys.publicKey,db.keys.privateKey)
const routes=new Map(),cache=new Map()
async function search(from,to,time){
  const key=`${from}:${to}:${Math.floor(time/60000)}`
  const now=Date.now()
  for(const [k,v] of cache) if(now-v.at>40000) cache.delete(k)
  for(const [k,v] of routes) if(now-v.at>1800000) routes.delete(k)
  if(!cache.has(key)){
    db.searches=(db.searches||[]).filter(t=>now-t<86400000)
    if(db.searches.length>=600)throw Error('Daily search limit')
    db.searches.push(now);save()
    const request=plan(from,coords(to),time,to).then(list=>{
      const result=list.map(r=>({...r,id:token()}))
      for(const r of result)routes.set(r.id,{route:r,at:now})
      return {routes:result,at:now}
    }).catch(()=>{cache.delete(key);throw Error('Search failed')})
    cache.set(key,{at:now,request})
  }
  return cache.get(key).request
}
async function notify(id,message){
  const sub=db.subscriptions[id]
  if(!sub)return false
  try{await push.sendNotification(sub,JSON.stringify(message),{TTL:90,urgency:'high',timeout:8000});return true}
  catch(e){if([404,410].includes(e.statusCode)&&sub===db.subscriptions[id]){delete db.subscriptions[id];save()}return false}
}
let busy=false
async function tick(){
  const a=db.active
  if(!a||busy)return
  const legs=a.route.legs, current=legs[a.index], now=Date.now()
  if(now>current.arr+45*60000||now>a.started+12*3600000){db.active=null;db.sent=[];save();return}
  busy=true
  try{
    const updated=legs.slice(), indices=[a.index],next=legs.findIndex((l,i)=>i>a.index&&l.trip)
    if(next>=0)indices.push(next)
    let stale=false
    await Promise.all(indices.map(async i=>{
      try{updated[i]=await refresh(legs[i])}catch{stale=true;updated[i]={...legs[i],live:false}}
    }))
    if(db.active!==a)return
    const b={...a,route:{...a.route,legs:updated},stale,checked:Date.now()}
    const notices=events(b,a,b.checked)
    db.active=b;save()
    for(const n of notices){
      if(db.active!==b)break
      await Promise.all(Object.keys(db.subscriptions).map(async id=>{
        const key=id+':'+n.id
        if(!db.sent.includes(key)&&await notify(id,{title:n.title,body:n.body.slice(0,480)})&&db.active===b){db.sent.push(key);save()}
      }))
    }
  }finally{busy=false}
}
const run=()=>tick().catch(()=>console.warn('Tracking update failed'))
setInterval(run,45000);run()
const types={'/':'text/html','/sw.js':'text/javascript','/manifest.webmanifest':'application/manifest+json','/icon-192.png':'image/png','/icon-512.png':'image/png','/apple-touch-icon.png':'image/png'}
let attempts=[]
http.createServer(async(req,res)=>{
  const path=req.url.split('?')[0]
  const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value))}
  const fail=(status,error)=>send(status,{error})
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  try{
    if(path==='/health'){return send(200,{ok:true})}
    if(path==='/source'){res.writeHead(302,{Location:'https://github.com/berkulutas/rail'});return res.end()}
    if(Object.hasOwn(types,path)&&req.method==='GET'){
      const data=fs.readFileSync('public'+(path==='/'?'/index.html':path));res.writeHead(200,{'Content-Type':types[path]});return res.end(data)
    }
    if(req.method!=='POST'||!path.startsWith('/api/'))return fail(404,'Not found')
    if(req.headers.origin!==origin||!req.headers['content-type']?.startsWith('application/json'))return fail(403,'Invalid origin')
    let raw='';req.setEncoding('utf8');for await(const chunk of req){raw+=chunk;if(raw.length>12000)return fail(413,'Too large')}
    let body;try{body=JSON.parse(raw)}catch{return fail(400,'Invalid JSON')}
    if(!body||typeof body!=='object')return fail(400,'Invalid request')
    const action=path.slice(5),now=Date.now()
    if(action==='pair'){
      attempts=attempts.filter(x=>now-x<60000);if(attempts.length>=10)return fail(429,'Try again in one minute')
      attempts.push(now)
      const input=Buffer.from(String(body.code||'').trim())
      if(input.length!==Buffer.byteLength(code)||!timingSafeEqual(input,Buffer.from(code)))return fail(401,'Incorrect pairing code')
      const id=token();db.sessions.push(id);if(db.sessions.length>10)delete db.subscriptions[db.sessions.shift()];save()
      res.setHeader('Set-Cookie',`rail=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${origin.startsWith('https:')?'; Secure':''}`);return send(200,{})
    }
    const id=req.headers.cookie?.match(/(?:^|; *)rail=([a-f0-9]{64})(?:;|$)/)?.[1]
    if(!db.sessions.includes(id))return fail(401,'Pair this device')
    const a=db.active
    switch(action){
      case 'state':return send(200,{places,key:db.keys.publicKey,subscribed:!!db.subscriptions[id],active:a})
      case 'plan':{
        const from=coords(body.from);if(!from||!['a','b'].includes(body.to)||body.from===body.to)return fail(400,'Choose another destination')
        return send(200,await search(from,body.to,now))
      }
      case 'board':{
        const r=a&&a.route.id===body.id?a.route:routes.get(body.id)?.route
        const i=body.index,l=r?.legs[i]
        if(!Number.isInteger(i)||!l?.trip||l.cancelled||l.arr<=now)return fail(409,'Refresh departures and choose a running service')
        db.active={route:r,index:i,checked:now,started:now,stale:false};db.sent=[];save();send(200,db.active);run();return
      }
      case 'missed':{
        if(!a)return fail(409,'No active journey')
        const l=a.route.legs[a.index];return send(200,await search(l.dest,a.route.to,Math.max(now,l.arr)))
      }
      case 'stop':db.active=null;db.sent=[];save();return send(200,{})
      case 'subscribe':{
        const sub=body.subscription
        if(!sub?.keys?.auth||!sub.keys.p256dh||!/^https:\/\/(?:[a-z0-9-]+\.)?(?:push\.apple\.com|push\.services\.mozilla\.com|fcm\.googleapis\.com)\/[a-zA-Z0-9_:%./?=&-]+$/.test(sub.endpoint))return fail(400,'Unsupported push service')
        for(const [k,s] of Object.entries(db.subscriptions))if(s.endpoint===sub.endpoint)delete db.subscriptions[k]
        db.subscriptions[id]=sub;save();return send(200,{})
      }
      case 'unsubscribe':delete db.subscriptions[id];save();return send(200,{})
      case 'test':return await notify(id,{title:'Rail',body:'Travel alerts are connected.'})?send(200,{}):fail(502,'Push failed. Re-enable alerts.')
      default:return fail(404,'Not found')
    }
  }catch{return fail(502,'Service unavailable. Try again shortly.')}
}).listen(8794,process.env.HOST||'127.0.0.1')

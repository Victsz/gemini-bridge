const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const source = fs.readFileSync(require('node:path').join(__dirname, 'bridge-core.js'), 'utf8');
function fixture(initial) {
  const data = {}, tabs = new Map(Object.entries(initial).map(([k,v]) => [Number(k), {id:Number(k),url:v,status:'complete'}]));
  const commands = [];
  const chrome = {
    storage: { local: { async get(key) { return { [key]: data[key] }; }, async set(items) { Object.assign(data, structuredClone(items)); } }, session: { async get(keys) { const out = {}; for (const k of keys) if (k in data) out[k] = structuredClone(data[k]); return out; }, async set(items) { Object.assign(data, structuredClone(items)); } } },
    runtime: { getManifest: () => ({version:'2.0.0'}) }, scripting:{executeScript:async()=>{}},
    tabs: {
      async get(id) { if (!tabs.has(id)) throw Error('tab closed'); return {...tabs.get(id)}; },
      async update(id, patch) { Object.assign(tabs.get(id),patch); return {...tabs.get(id)}; },
      async sendMessage(id, msg) {
        if (msg.type === 'PING') return {ok:true,contentVersion:'2.0.0',editorReady:true,hasDraft:false,generating:false,url:tabs.get(id).url};
        if (msg.type === 'RUN') { commands.push({id,msg}); return {ok:true}; }
        if (msg.type === 'LIST') return {ok:true,chats:[]};
        throw Error('unexpected message');
      }
    }
  };
  const ctx = {chrome, URL, Date, setTimeout, console, crypto:{randomUUID}, globalThis:null}; ctx.globalThis = ctx;
  vm.runInNewContext(source,ctx); return {core:ctx.BridgeCore,data,tabs,commands};
}
async function until(fn) { const end=Date.now()+1000; while(Date.now()<end){if(fn())return; await new Promise(r=>setTimeout(r,2));} throw Error('timeout'); }
test('distinct tabs run concurrently; same tab rejects; results remain isolated', async () => {
  const f=fixture({1:'https://gemini.google.com/app/one',2:'https://gemini.google.com/app/two'});
  const [a,b]=await Promise.all([f.core.begin({tabId:1,target:{kind:'current'},text:'first'}),f.core.begin({tabId:2,target:{kind:'current'},text:'second'})]);
  await until(()=>f.commands.length===2);
  await assert.rejects(f.core.begin({tabId:1,target:{kind:'current'},text:'again'}),e=>e.code==='TAB_BUSY');
  assert.equal((await f.core.context(1)).binding.key,'chat:one'); assert.equal((await f.core.context(2)).binding.key,'chat:two');
  await f.core.progress(2,{id:b.taskId,patch:{status:'done',reply:'second answer',url:'https://gemini.google.com/app/two'}});
  await f.core.progress(1,{id:a.taskId,patch:{status:'done',reply:'first answer',url:'https://gemini.google.com/app/one'}});
  assert.equal((await a.result).reply,'first answer'); assert.equal((await b.result).reply,'second answer');
});
test('same chat binding is exclusive even after completion; unbind releases', async () => {
  const f=fixture({1:'https://gemini.google.com/app/one',2:'https://gemini.google.com/u/0/app/one'});
  await f.core.bind(1,'https://gemini.google.com/app/one');
  await assert.rejects(f.core.bind(2,'https://gemini.google.com/u/0/app/one'), e=>e.code==='CHAT_ALREADY_BOUND');
  await f.core.unbind(1); await f.core.bind(2,'https://gemini.google.com/u/0/app/one');
  assert.equal((await f.core.context(2)).binding.tabId,2);
});
test('parallel bind attempts allow only one winner', async () => {
  const f=fixture({1:'https://gemini.google.com/app/one',2:'https://gemini.google.com/app/one'});
  const rs=await Promise.allSettled([f.core.bind(1,'https://gemini.google.com/app/one'),f.core.bind(2,'https://gemini.google.com/app/one')]);
  assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(rs.filter(r=>r.status==='rejected')[0].reason.code,'CHAT_ALREADY_BOUND');
});
test('background focus changes do nothing; explicit navigation marks active task uncertain without releasing binding', async () => {
  const f=fixture({1:'https://gemini.google.com/app/one'});
  const a=await f.core.begin({tabId:1,target:{kind:'current'},text:'hello'}); await until(()=>f.commands.length===1);
  await f.core.navigated(1,'https://gemini.google.com/app/other');
  const result=await a.result; assert.equal(result.status,'uncertain'); assert.equal((await f.core.context(1)).binding.key,'chat:one');
  await f.core.removed(1); assert.equal((await f.core.context(1)).binding,null);
});
test('public sendMessage returns a completed promise result', async () => {
  const f=fixture({1:'https://gemini.google.com/app/one'});
  const result=f.core.sendMessage({tabId:1,target:{kind:'current'},text:'hello'});
  await until(()=>f.commands.length===1);
  await f.core.progress(1,{id:f.commands[0].msg.id,patch:{status:'done',reply:'hello back',url:'https://gemini.google.com/app/one',completion:'stop'}});
  const value=await result;
  assert.equal(value.status,'completed'); assert.equal(value.reply,'hello back'); assert.equal(value.completionEvidence,'stop');
});
test('new chat receives binding when page reports its URL', async () => {
  const f=fixture({1:'https://gemini.google.com/app'});
  const a=await f.core.begin({tabId:1,target:{kind:'new'},text:'hello'}); await until(()=>f.commands.length===1);
  await f.core.bind(1,'https://gemini.google.com/app/fresh',a.taskId);
  await f.core.progress(1,{id:a.taskId,patch:{status:'done',reply:'answer',url:'https://gemini.google.com/app/fresh'}});
  assert.equal((await a.result).status,'done'); assert.equal((await f.core.context(1)).binding.key,'chat:fresh');
});

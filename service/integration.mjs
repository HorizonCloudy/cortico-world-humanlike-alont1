// Run with HUB_DIR pointing at the unmodified FFA Hub checkout (dependencies installed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {createBooks} from '../src/books.ts';
import {service as sandbox} from './server.mjs';
import {signAdmin} from './admin.mjs';
import {DatabaseSync} from 'node:sqlite';

if (!process.env.HUB_DIR) throw Error('Set HUB_DIR to the unmodified Hub checkout');
const moduleUrl = name => pathToFileURL(resolve(process.env.HUB_DIR, 'src', name + '.mjs')).href;
const { createApp } = await import(moduleUrl('server'));
const { Store } = await import(moduleUrl('store'));
const issuer = 'https://ffahub.net';

test('two Worlds pair, share, adapt and lose access under live owner policy', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', alg: 'RS256' };
  const random = () => randomBytes(32).toString('base64url');
  const service = { id: 'humanlike-books', name: '人味经验书库', secret: random() };
  const mails = [];
  const app = await createApp({
    issuer, publicOrigin: 'https://8.148.13.225:8443', development: true, secret: random(), cookieKeys: [random(), random()],
    jwks: { keys: [jwk] }, services: [service], clients: [],
  }, { store: new Store(':memory:'), sendMail: async mail => mails.push(mail) });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  t.after(() => app.close());

  // Preserve the canonical Host so the real Hub emits its canonical verification URI.
  // Only the socket destination changes. Neither requests nor replies are fabricated.
  function local(path, { method, body, headers, signal }) {
    return new Promise((done, fail) => {
      const req = request({
        hostname: '127.0.0.1', port: app.server.address().port, method, path,
        headers: { ...headers, host: path.startsWith('/api/') ? 'ffahub.net' : '8.148.13.225:8443' }, signal,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => done({
          response: new Response(Buffer.concat(chunks), { status: res.statusCode }),
          cookies: res.headers['set-cookie'] ?? [],
        }));
      });
      req.on('error', fail);
      req.end(body);
    });
  }
  const superKey=generateKeyPairSync('ed25519');
  const reviewer=generateKeyPairSync('ed25519');
  const db=new DatabaseSync(':memory:');
  const backend=sandbox(db,{AUTHOR_KEY:superKey.publicKey.export({format:'jwk'}).x, FFA_SECRET:service.secret});
  await new Promise(done=>backend.listen(0,'127.0.0.1',done));
  t.after(()=>{backend.close(); db.close()});
  const http=globalThis.fetch;
  const dest='http://127.0.0.1:'+backend.address().port+'/humanlike-books/v1/';
  const review=async (key,op)=>http(dest+'admin',{method:'POST',body:JSON.stringify(signAdmin(key.privateKey,op))});
  t.mock.method(globalThis,'fetch', async (url,options)=>{
    if (url==='https://8.137.59.209/humanlike-books/v1/books') return http(dest+'books',options);
    assert.ok(url.startsWith('https://8.148.13.225:8443/v1/'));
    return (await local(new URL(url).pathname,options)).response;
  });

  const jar = new Map();
  let csrf;
  async function owner(path, data) {
    const { response, cookies } = await local('/api/' + path, {
      method: data ? 'POST' : 'GET', body: JSON.stringify(data),
      headers: {
        'content-type': 'application/json', origin: issuer,
        cookie: [...jar.values()].join('; '), ...(csrf && { 'x-ffa-csrf': csrf }),
      },
    });
    for (const cookie of cookies) jar.set(cookie.split('=')[0], cookie.split(';')[0]);
    const value = await response.json();
    assert.equal(value.ok, true, path + ' HTTP ' + response.status + ' ' + (value.error ?? ''));
    return value.result;
  }
  const account = { email: 'owner@example.test', purpose: 'register' };
  const password = random();
  const { challengeId } = await owner('auth/code', account);
  await owner('auth/register', { ...account, challengeId, code: mails.at(-1).code, password, nickname: '测试用户' });
  csrf = (await owner('bootstrap')).csrf;

  async function pair(nickname) {
    const { bot } = await owner('bot/create', { nickname, operationPassword: password });
    const secrets = new Map();
    const ctx = { secret: k => secrets.get(k), storeSecret: (k, v) => secrets.set(k, v) };
    const w=createBooks(ctx);
    const {code,url}=await w.invoke('begin');
    await owner('pairing/approve',{pairingId:new URL(url).searchParams.get('pair'),shortCode:code,bot:bot.id,operationPassword:password});
    const {installationId}=await w.invoke('complete');
    return {
      act: async(action,args)=>JSON.parse(await w.tool.handler({action,...args})),
      policy:(read,publish)=>w.invoke('policy',[read,publish,installationId]),
      revoke:()=>owner('installation/revoke',{id:'humanlike-books:'+installationId})
    };
  }
  const a=await pair('甲'), b=await pair('乙');
  await assert.rejects(a.act('search'),/403/);
  await a.policy(true,true);
  await b.policy(true,false);
  const draft={cover:'口风 短句',body:'自编例句'};
  const {id,state}=await a.act('publish',draft);
  assert.equal(state,'pending');
  assert.equal((await a.act('publish',draft)).created,false);
  assert.equal((await a.act('search',{mine:true})).items[0].id,id);
  assert.equal((await b.act('search')).items.length,0);
  await assert.rejects(b.act('read',{id}),/404/);
  await assert.rejects(b.act('publish',draft),/403/);
  assert.equal((await review(reviewer,{action:'approve',id})).status,403);
  const key=reviewer.publicKey.export({format:'jwk'}).x;
  assert.equal((await review(superKey,{action:'grant',key})).status,200);
  assert.equal((await review(reviewer,{action:'approve',id})).status,200);
  assert.equal((await b.act('search',{q:'口风'})).items[0].id,id);
  assert.equal((await b.act('read',{id})).body,draft.body);
  await b.policy(true,true);
  const derivative=await b.act('publish',{...draft,parent:id,cover:'口风 加入停顿'});
  assert.notEqual(derivative.id,id);
  assert.equal((await review(superKey,{action:'revoke',key})).status,200);
  assert.equal((await review(reviewer,{action:'approve',id:derivative.id})).status,403);
  await a.act('hide',{id});
  await assert.rejects(b.act('read',{id}),/404/);
  assert.equal((await b.act('read',{id:derivative.id})).parent,id);
  await b.revoke();
  await assert.rejects(b.act('search'),/403/);
});

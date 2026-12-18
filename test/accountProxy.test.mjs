import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import express from 'express'
import { createAccountProxyHandler } from '../accountProxy.mjs'

async function startProxyServer(options = {}) {
  const app = express()
  app.use('/account', createAccountProxyHandler(options))
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

const validEnv = {
  SUPABASE_URL: 'https://proj.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_real_key',
}

test('rejects missing or invalid Supabase configuration and never leaks secrets', async t => {
  for (const env of [
    {},
    { SUPABASE_URL: 'http://remote.example', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_real_key' },
    { SUPABASE_URL: 'https://user:pass@proj.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_real_key' },
    { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_secret_never_allow' },
  ]) {
    let called = false
    const srv = await startProxyServer({ env, fetch: async () => { called = true; throw new Error('should not fetch') } })
    t.after(() => srv.close())

    const status = await fetch(`${srv.baseUrl}/account/status`)
    assert.equal(status.status, 200)
    assert.deepEqual(await status.json(), { available: false })

    const signup = await fetch(`${srv.baseUrl}/account/auth/v1/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.c', password: 'password123' }),
    })
    assert.equal(signup.status, 503)
    assert.equal(signup.headers.get('cache-control'), 'no-store')
    assert.equal(signup.headers.get('access-control-allow-origin'), '*')
    assert.equal(called, false)
  }
})

test('handles CORS preflight cleanly', async t => {
  const srv = await startProxyServer({ env: validEnv })
  t.after(() => srv.close())

  const preflight = await fetch(`${srv.baseUrl}/account/auth/v1/token`, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
  const methods = preflight.headers.get('access-control-allow-methods') || ''
  assert.match(methods, /GET/)
  assert.match(methods, /POST/)
  assert.match(methods, /PUT/)
  assert.match(methods, /OPTIONS/)
  const headers = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase()
  for (const h of ['authorization', 'apikey', 'content-type', 'prefer', 'range']) {
    assert.ok(headers.includes(h), `missing ${h} in Access-Control-Allow-Headers`)
  }
})

test('forwards allowlisted auth and rest routes while injecting server apikey and blocking secrets', async t => {
  const calls = []
  const srv = await startProxyServer({
    env: validEnv,
    fetch: async (url, init) => {
      calls.push({ url, init })
      if (url.endsWith('/auth/v1/signup')) {
        return new Response(JSON.stringify({ user: { id: 'u1' }, session: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/auth/v1/token?grant_type=password')) {
        return new Response(JSON.stringify({ access_token: 'aaa.bbb.ccc' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/rest/v1/lira_account_items')) {
        return new Response(JSON.stringify([{ item_key: 'profile', revision: 'rev-1' }]), {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
        })
      }
      if (url.endsWith('/rest/v1/rpc/lira_write_account_item')) {
        return new Response(JSON.stringify('rev-2'), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected upstream URL: ${url}`)
    },
  })
  t.after(() => srv.close())

  const statusRes = await fetch(`${srv.baseUrl}/account/status`)
  assert.equal(statusRes.status, 200)
  const statusText = await statusRes.text()
  assert.deepEqual(JSON.parse(statusText), { available: true })
  assert.equal(statusText.includes('proj.supabase.co'), false)
  assert.equal(statusText.includes('sb_publishable_real_key'), false)

  const signupRes = await fetch(`${srv.baseUrl}/account/auth/v1/signup`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: 'sb_publishable_lira_proxy',
      authorization: 'Bearer sb_publishable_lira_proxy',
      cookie: 'secret=1',
    },
    body: JSON.stringify({ email: 'ana@example.com', password: 'password123' }),
  })
  assert.equal(signupRes.status, 200)
  assert.deepEqual(await signupRes.json(), { user: { id: 'u1' }, session: null })
  assert.equal(calls[0].url, 'https://proj.supabase.co/auth/v1/signup')
  assert.equal(calls[0].init.headers.apikey, 'sb_publishable_real_key')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sb_publishable_real_key')
  assert.equal(calls[0].init.headers.cookie, undefined)

  const tokenRes = await fetch(`${srv.baseUrl}/account/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ana@example.com', password: 'password123' }),
  })
  assert.equal(tokenRes.status, 200)
  assert.equal(calls[1].url, 'https://proj.supabase.co/auth/v1/token?grant_type=password')

  const unauthRest = await fetch(`${srv.baseUrl}/account/rest/v1/lira_account_items?select=item_key,revision`, {
    headers: { authorization: 'Bearer sb_publishable_lira_proxy' },
  })
  assert.equal(unauthRest.status, 401)
  assert.equal(calls.length, 2)

  const restRes = await fetch(`${srv.baseUrl}/account/rest/v1/lira_account_items?select=item_key,revision`, {
    headers: {
      authorization: 'Bearer aaa.bbb.ccc',
      apikey: 'sb_publishable_lira_proxy',
      range: '0-99',
      prefer: 'count=exact',
    },
  })
  assert.equal(restRes.status, 200)
  assert.equal(restRes.headers.get('content-range'), '0-0/1')
  assert.deepEqual(await restRes.json(), [{ item_key: 'profile', revision: 'rev-1' }])
  assert.equal(calls[2].init.headers.authorization, 'Bearer aaa.bbb.ccc')
  assert.equal(calls[2].init.headers.apikey, 'sb_publishable_real_key')
  assert.equal(calls[2].init.headers.range, '0-99')
  assert.equal(calls[2].init.headers.prefer, 'count=exact')

  const rpcRes = await fetch(`${srv.baseUrl}/account/rest/v1/rpc/lira_write_account_item`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer aaa.bbb.ccc',
    },
    body: JSON.stringify({ p_owner: 'u1', p_key: 'profile', p_revision: null, p_payload: { name: 'Ana' } }),
  })
  assert.equal(rpcRes.status, 200)
  assert.equal(await rpcRes.json(), 'rev-2')
})

test('blocks non-allowlisted paths, traversal, and disallowed methods without calling upstream', async t => {
  let called = false
  const srv = await startProxyServer({
    env: validEnv,
    fetch: async () => { called = true; return new Response('{}') },
  })
  t.after(() => srv.close())

  for (const path of [
    '/account/rest/v1/other_table',
    '/account/auth/v1/admin/users',
    '/account/storage/v1/object',
    '/account/rest/v1/lira_account_items/../other',
    '/account/rest/v1/%2e%2e/other',
  ]) {
    const res = await fetch(`${srv.baseUrl}${path}`, { headers: { authorization: 'Bearer aaa.bbb.ccc' } })
    assert.equal(res.status, 404, `expected 404 for ${path}`)
  }

  const delRes = await fetch(`${srv.baseUrl}/account/rest/v1/lira_account_items`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer aaa.bbb.ccc' },
  })
  assert.equal(delRes.status, 405)
  assert.equal(delRes.headers.get('allow'), 'GET, OPTIONS')
  assert.equal(called, false)
})

test('handles upstream errors cleanly, enforces rate limits and body limits, and ships in Dockerfile', async t => {
  const errSrv = await startProxyServer({
    env: validEnv,
    fetch: async () => { throw new Error('https://proj.supabase.co failed with sb_publishable_real_key') },
  })
  t.after(() => errSrv.close())

  const errRes = await errSrv.baseUrl && await fetch(`${errSrv.baseUrl}/account/auth/v1/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'a@b.c', password: 'password123' }),
  })
  assert.equal(errRes.status, 502)
  const errText = await errRes.text()
  assert.equal(errText.includes('proj.supabase.co'), false)
  assert.equal(errText.includes('sb_publishable_real_key'), false)

  const rateSrv = await startProxyServer({
    env: validEnv,
    now: () => 10_000,
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  })
  t.after(() => rateSrv.close())

  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${rateSrv.baseUrl}/account/auth/v1/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(r.status, 200)
  }
  const limited = await fetch(`${rateSrv.baseUrl}/account/auth/v1/recover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '60')

  const largeBody = JSON.stringify({ pad: 'a'.repeat(33 * 1024) })
  const bigSrv = await startProxyServer({ env: validEnv, fetch: async () => new Response('{}') })
  t.after(() => bigSrv.close())
  const tooLarge = await fetch(`${bigSrv.baseUrl}/account/auth/v1/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: largeBody,
  })
  assert.equal(tooLarge.status, 413)

  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8')
  assert.match(dockerfile, /accountProxy\.mjs/)
})

test('forwards pokemon market routes with jwt and small body limit, blocks the rest', async t => {
  const calls = []
  const srv = await startProxyServer({
    env: validEnv,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  t.after(() => srv.close())
  const auth = { authorization: 'Bearer aaa.bbb.ccc', 'content-type': 'application/json' }

  // Leitura da vitrine e as quatro RPCs passam com JWT.
  const list = await fetch(
    `${srv.baseUrl}/account/rest/v1/lira_market_listings?select=*&status=eq.active`,
    { headers: auth },
  )
  assert.equal(list.status, 200)
  for (const rpc of ['lira_market_publish', 'lira_market_cancel', 'lira_market_buy', 'lira_market_claim_expired']) {
    const res = await fetch(`${srv.baseUrl}/account/rest/v1/rpc/${rpc}`, {
      method: 'POST',
      headers: auth,
      body: '{}',
    })
    assert.equal(res.status, 200, rpc)
  }
  assert.equal(calls.length, 5)
  assert.ok(calls.every(call => call.init.headers.authorization === 'Bearer aaa.bbb.ccc'))
  assert.ok(calls.every(call => call.init.headers.apikey === 'sb_publishable_real_key'))

  // Sem JWT: 401 e nada chega ao upstream.
  for (const [method, path] of [
    ['GET', '/account/rest/v1/lira_market_listings'],
    ['POST', '/account/rest/v1/rpc/lira_market_buy'],
    ['POST', '/account/rest/v1/rpc/lira_market_publish'],
  ]) {
    const res = await fetch(`${srv.baseUrl}${path}`, { method })
    assert.equal(res.status, 401, `${method} ${path}`)
  }

  // Escrita direta na tabela e RPCs vizinhas continuam bloqueadas.
  for (const [method, path, expected] of [
    ['POST', '/account/rest/v1/lira_market_listings', 405],
    ['PATCH', '/account/rest/v1/lira_market_listings', 405],
    ['DELETE', '/account/rest/v1/lira_market_listings', 405],
    ['GET', '/account/rest/v1/rpc/lira_market_buy', 405],
    ['POST', '/account/rest/v1/rpc/lira_market_delete_all', 404],
    ['POST', '/account/rest/v1/rpc/lira_market_publish_extra', 404],
  ]) {
    const res = await fetch(`${srv.baseUrl}${path}`, { method, headers: auth, body: method === 'GET' ? undefined : '{}' })
    assert.equal(res.status, expected, `${method} ${path}`)
  }
  assert.equal(calls.length, 5)

  // Corpo de RPC de mercado é pequeno: >32KB é 413 sem upstream.
  const tooLarge = await fetch(`${srv.baseUrl}/account/rest/v1/rpc/lira_market_publish`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ pad: 'a'.repeat(33 * 1024) }),
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(calls.length, 5)
})

test('MFA routes are narrowly allowlisted, authenticated, rate limited and non-cacheable', async t => {
  const calls = []
  const srv = await startProxyServer({
    env: validEnv,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  t.after(() => srv.close())
  const factor = '12345678-1234-4123-8123-123456789abc'
  const base = '/account/auth/v1/factors'
  const auth = { authorization: 'Bearer aaa.bbb.ccc', 'content-type': 'application/json' }
  const validRoutes = [
    ['POST', base],
    ['POST', base + '/' + factor + '/challenge'],
    ['POST', base + '/' + factor + '/verify'],
    ['DELETE', base + '/' + factor],
    ['POST', '/account/rest/v1/rpc/lira_account_mfa_allowed'],
  ]
  for (const [method, path] of validRoutes) {
    const unauth = await fetch(srv.baseUrl + path, { method })
    assert.equal(unauth.status, 401)
    const res = await fetch(srv.baseUrl + path, { method, headers: auth, ...(method === 'POST' ? { body: '{}' } : {}) })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  assert.equal(calls.length, validRoutes.length)
  for (const [index, [method, path]] of validRoutes.entries()) {
    assert.equal(calls[index].url, 'https://proj.supabase.co' + path.slice('/account'.length))
    assert.equal(calls[index].init.method, method)
    assert.equal(calls[index].init.headers.authorization, auth.authorization)
    assert.equal(calls[index].init.headers.apikey, validEnv.SUPABASE_PUBLISHABLE_KEY)
  }
  for (const [method, path, status] of [
    ['GET', base, 405],
    ['POST', base + '/' + factor, 405],
    ['DELETE', base + '/' + factor + '/verify', 405],
    ['POST', base + '/not-a-uuid/challenge', 404],
    ['POST', base + '/' + factor + '/unknown', 404],
    ['GET', '/account/rest/v1/rpc/lira_account_mfa_allowed', 405],
  ]) {
    const res = await fetch(srv.baseUrl + path, { method, headers: auth })
    assert.equal(res.status, status, method + ' ' + path)
  }
  assert.equal(calls.length, validRoutes.length)
  const preflight = await fetch(srv.baseUrl + base + '/' + factor, { method: 'OPTIONS' })
  assert.match(preflight.headers.get('access-control-allow-methods'), /DELETE/)
  const oversized = await fetch(srv.baseUrl + base, { method: 'POST', headers: auth, body: 'x'.repeat(33 * 1024) })
  assert.equal(oversized.status, 413)
  assert.equal(calls.length, validRoutes.length)
})

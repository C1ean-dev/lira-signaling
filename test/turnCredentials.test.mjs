import test from 'node:test'
import assert from 'node:assert/strict'
import { createMeteredTurnCredentialsHandler, createTurnCredentialsHandler } from '../turnCredentials.js'

const env = { CLOUDFLARE_TURN_KEY_ID: 'test-key-id', CLOUDFLARE_TURN_API_TOKEN: 'server-only-test-token' }
const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'temporary-user', credential: 'temporary-password' }]
const request = { method: 'GET', ip: 'test-client' }
function response() {
  return { statusCode: 200, headers: {}, setHeader(name, value) { this.headers[name] = value }, end(body) { this.body = body ? JSON.parse(body) : null } }
}

test('generates expiring credentials server-side and returns only client ICE settings', async () => {
  const calls = []
  const handler = createTurnCredentialsHandler({ env, now: () => 1000, fetch: async (...args) => { calls.push(args); return { ok: true, json: async () => ({ iceServers, secret: 'never-return' }) } } })
  const res = response()
  await handler(request, res)
  assert.equal(calls[0][0], 'https://rtc.live.cloudflare.com/v1/turn/keys/test-key-id/credentials/generate-ice-servers')
  assert.equal(calls[0][1].headers.Authorization, 'Bearer server-only-test-token')
  assert.deepEqual(JSON.parse(calls[0][1].body), { ttl: 86400 })
  assert.ok(calls[0][1].signal instanceof AbortSignal)
  assert.deepEqual(res.body, { iceServers, expiresAt: 86401000 })
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.equal(JSON.stringify(res.body).includes(env.CLOUDFLARE_TURN_API_TOKEN), false)
})

test('keeps secrets out of upstream and configuration errors', async () => {
  for (const options of [
    { env: {} },
    { env, fetch: async () => { throw new Error(env.CLOUDFLARE_TURN_API_TOKEN) } },
    { env, fetch: async () => ({ ok: false }) },
    { env, fetch: async () => ({ ok: true, json: async () => ({ iceServers: [{ urls: 'https://bad.example' }] }) }) },
  ]) {
    const res = response()
    await createTurnCredentialsHandler(options)(request, res)
    assert.ok([502, 503].includes(res.statusCode))
    assert.equal(JSON.stringify(res.body).includes(env.CLOUDFLARE_TURN_API_TOKEN), false)
  }
})

test('limits credential issuance per client, permits preflight, and rejects writes', async () => {
  let calls = 0
  let now = 0
  const handler = createTurnCredentialsHandler({ env, now: () => now, fetch: async () => { calls++; return { ok: true, json: async () => ({ iceServers }) } } })
  for (let i = 0; i < 10; i++) await handler(request, response())
  const limited = response()
  await handler(request, limited)
  assert.equal(limited.statusCode, 429)
  assert.equal(calls, 10)
  await handler({ ...request, ip: 'other-client' }, response())
  assert.equal(calls, 11)
  now = 60001
  await handler(request, response())
  assert.equal(calls, 12)
  const preflight = response()
  await handler({ ...request, method: 'OPTIONS' }, preflight)
  assert.equal(preflight.statusCode, 204)
  const write = response()
  await handler({ ...request, method: 'POST' }, write)
  assert.equal(write.statusCode, 405)
  assert.equal(calls, 12)
})

const meteredEnv = { METERED_APP_NAME: 'lira-test', METERED_SECRET_KEY: 'server-only-metered-secret' }
const meteredIceServers = [
  { urls: 'stun:stun.relay.metered.ca:80' },
  { urls: 'turn:global.relay.metered.ca:80', username: 'ephemeral-user-1', credential: 'ephemeral-password-1' },
  { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: 'ephemeral-user-1', credential: 'ephemeral-password-1' },
]

test('mints ephemeral Metered credentials server-side, pre-warms rotation and hides secrets', async () => {
  let time = 1000
  let generation = 0
  const calls = []
  const fetcher = async (url, init) => {
    calls.push([url, init])
    if (url.includes('/api/v1/turn/credential?')) {
      generation++
      return {
        ok: true,
        json: async () => ({
          username: `ephemeral-user-${generation}`,
          password: `ephemeral-password-${generation}`,
          expiryInSeconds: 86400,
          apiKey: `cred-api-key-${generation}`,
        }),
      }
    }
    if (url.includes('/api/v1/turn/credentials?')) {
      const idx = generation
      return {
        ok: true,
        json: async () => [
          { urls: 'stun:stun.relay.metered.ca:80' },
          { urls: 'turn:global.relay.metered.ca:80', username: `ephemeral-user-${idx}`, credential: `ephemeral-password-${idx}` },
          { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: `ephemeral-user-${idx}`, credential: `ephemeral-password-${idx}` },
        ],
      }
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const handler = createMeteredTurnCredentialsHandler({ env: meteredEnv, now: () => time, fetch: fetcher })
  const res1 = response()
  const res2 = response()
  await Promise.all([handler(request, res1), handler({ ...request, ip: 'other-client' }, res2)])
  assert.equal(calls[0][0], 'https://lira-test.metered.live/api/v1/turn/credential?secretKey=server-only-metered-secret')
  assert.deepEqual(JSON.parse(calls[0][1].body), { expiryInSeconds: 86400, label: 'lira-client' })
  assert.equal(calls[1][0], 'https://lira-test.metered.live/api/v1/turn/credentials?apiKey=cred-api-key-1')
  assert.equal(calls.length, 2)
  assert.deepEqual(res1.body, { iceServers: meteredIceServers, expiresAt: 86401000 })
  assert.deepEqual(res2.body, res1.body)
  assert.equal(res1.headers['Cache-Control'], 'no-store')
  assert.equal(JSON.stringify(res1.body).includes(meteredEnv.METERED_SECRET_KEY), false)
  assert.equal(JSON.stringify(res1.body).includes('cred-api-key-1'), false)

  // Advance past 12h half-life: returns active credential while staging next credential in background
  time = 1000 + 13 * 3600 * 1000
  const res3 = response()
  await handler({ ...request, ip: 'client-3' }, res3)
  assert.equal(res3.body.iceServers[1].username, 'ephemeral-user-1')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(calls.length, 4)

  // Before 2-minute propagation delay elapses, still serves active generation 1
  time += 60000
  const res4 = response()
  await handler({ ...request, ip: 'client-4' }, res4)
  assert.equal(res4.body.iceServers[1].username, 'ephemeral-user-1')

  // After 2-minute propagation delay elapses, promotes staged generation 2
  time += 60001
  const res5 = response()
  await handler({ ...request, ip: 'client-5' }, res5)
  assert.equal(res5.body.iceServers[1].username, 'ephemeral-user-2')
})

test('supports METERED_TURN_URLS override and apiKey-only mode without leaking secrets', async () => {
  const overrideHandler = createMeteredTurnCredentialsHandler({
    env: {
      ...meteredEnv,
      METERED_TURN_URLS: 'turn:custom.metered.ca:80,turns:custom.metered.ca:443?transport=tcp',
    },
    now: () => 5000,
    fetch: async () => ({
      ok: true,
      json: async () => ({ username: 'u', password: 'p', expiryInSeconds: 3600 }),
    }),
  })
  const resOverride = response()
  await overrideHandler(request, resOverride)
  assert.deepEqual(resOverride.body, {
    iceServers: [{
      urls: ['turn:custom.metered.ca:80', 'turns:custom.metered.ca:443?transport=tcp'],
      username: 'u',
      credential: 'p',
    }],
    expiresAt: 3605000,
  })

  const apiKeyHandler = createMeteredTurnCredentialsHandler({
    env: { METERED_APP_NAME: 'lira-test', METERED_API_KEY: 'server-only-api-key' },
    now: () => 2000,
    fetch: async url => {
      assert.equal(url, 'https://lira-test.metered.live/api/v1/turn/credentials?apiKey=server-only-api-key')
      return { ok: true, json: async () => meteredIceServers }
    },
  })
  const resApiKey = response()
  await apiKeyHandler(request, resApiKey)
  assert.deepEqual(resApiKey.body, { iceServers: meteredIceServers, expiresAt: 86402000 })

  for (const options of [
    { env: {} },
    { env: { METERED_APP_NAME: 'bad.host/evil', METERED_SECRET_KEY: 'x' } },
    { env: meteredEnv, fetch: async () => { throw new Error(meteredEnv.METERED_SECRET_KEY) } },
    { env: meteredEnv, fetch: async () => ({ ok: false }) },
    { env: meteredEnv, fetch: async () => ({ ok: true, json: async () => ({ username: '', password: '' }) }) },
  ]) {
    const errRes = response()
    await createMeteredTurnCredentialsHandler(options)(request, errRes)
    assert.ok([502, 503].includes(errRes.statusCode))
    assert.equal(JSON.stringify(errRes.body).includes(meteredEnv.METERED_SECRET_KEY), false)
  }
})

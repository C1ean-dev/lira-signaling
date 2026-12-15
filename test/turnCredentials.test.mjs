import test from 'node:test'
import assert from 'node:assert/strict'
import { createMeteredTurnCredentialsHandler, createTurnCredentialsHandler } from '../turnCredentials.js'

const silentLogger = { warn() {} }
const env = { CLOUDFLARE_TURN_KEY_ID: 'test-key-id', CLOUDFLARE_TURN_API_TOKEN: 'server-only-test-token' }
const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'temporary-user', credential: 'temporary-password' }]
const request = { method: 'GET', ip: 'test-client' }
function response() {
  return { statusCode: 200, headers: {}, setHeader(name, value) { this.headers[name] = value }, end(body) { this.body = body ? JSON.parse(body) : null } }
}

test('generates expiring credentials server-side and returns only client ICE settings', async () => {
  const calls = []
  const handler = createTurnCredentialsHandler({ env, logger: silentLogger, now: () => 1000, fetch: async (...args) => { calls.push(args); return { ok: true, json: async () => ({ iceServers, secret: 'never-return' }) } } })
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
    await createTurnCredentialsHandler({ logger: silentLogger, ...options })(request, res)
    assert.ok([502, 503].includes(res.statusCode))
    assert.equal(JSON.stringify(res.body).includes(env.CLOUDFLARE_TURN_API_TOKEN), false)
  }
})

test('limits credential issuance per client, permits preflight, and rejects writes', async () => {
  let calls = 0
  let now = 0
  const handler = createTurnCredentialsHandler({ env, logger: silentLogger, now: () => now, fetch: async () => { calls++; return { ok: true, json: async () => ({ iceServers }) } } })
  for (let i = 0; i < 10; i++) await handler(request, response())
  const limited = response()
  await handler(request, limited)
  assert.equal(limited.statusCode, 429)
  // One shared credential is minted and reused across clients.
  assert.equal(calls, 1)
  await handler({ ...request, ip: 'other-client' }, response())
  assert.equal(calls, 1)
  now = 60001
  await handler(request, response())
  assert.equal(calls, 1)
  const preflight = response()
  await handler({ ...request, method: 'OPTIONS' }, preflight)
  assert.equal(preflight.statusCode, 204)
  const write = response()
  await handler({ ...request, method: 'POST' }, write)
  assert.equal(write.statusCode, 405)
  assert.equal(calls, 1)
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
    if (url.includes('/api/v1/turn/current_usage?')) {
      return { ok: true, json: async () => ({ quotaInGB: 50, usageInGB: 1, overageInGB: 0 }) }
    }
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

  const handler = createMeteredTurnCredentialsHandler({ env: meteredEnv, logger: silentLogger, now: () => time, fetch: fetcher })
  const res1 = response()
  const res2 = response()
  await Promise.all([handler(request, res1), handler({ ...request, ip: 'other-client' }, res2)])
  assert.equal(calls[0][0], 'https://lira-test.metered.live/api/v1/turn/current_usage?secretKey=server-only-metered-secret')
  assert.equal(calls[1][0], 'https://lira-test.metered.live/api/v1/turn/credential?secretKey=server-only-metered-secret')
  assert.deepEqual(JSON.parse(calls[1][1].body), { expiryInSeconds: 86400, label: 'lira-client' })
  assert.equal(calls[2][0], 'https://lira-test.metered.live/api/v1/turn/credentials?apiKey=cred-api-key-1')
  assert.equal(calls.length, 3)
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
  // Usage re-read (cache expired) plus the staged credential mint.
  assert.equal(calls.length, 6)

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
    logger: silentLogger,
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
    logger: silentLogger,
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
    await createMeteredTurnCredentialsHandler({ logger: silentLogger, ...options })(request, errRes)
    assert.ok([502, 503].includes(errRes.statusCode))
    assert.equal(JSON.stringify(errRes.body).includes(meteredEnv.METERED_SECRET_KEY), false)
  }
})

test('Metered cutoff: serves below 90% of the API quota and cuts at 90% without leaking numbers', async () => {
  let usageInGB = 44.9
  let usageCalls = 0
  let mintCalls = 0
  let time = 1000
  const handler = createMeteredTurnCredentialsHandler({
    env: meteredEnv,
    logger: silentLogger,
    now: () => time,
    fetch: async url => {
      if (url.includes('/current_usage?')) {
        usageCalls++
        return { ok: true, json: async () => ({ quotaInGB: 50, usageInGB, overageInGB: 0 }) }
      }
      mintCalls++
      return { ok: true, json: async () => ({ username: 'u', password: 'p', expiryInSeconds: 86400 }) }
    },
  })
  const below = response()
  await handler(request, below)
  assert.equal(below.statusCode, 200)
  assert.equal(usageCalls, 1)

  // Within the 5-minute reading cache the usage API is not re-read, even
  // if usage crosses the cutoff in the meantime.
  usageInGB = 45
  time += 60000
  const cached = response()
  await handler({ ...request, ip: 'client-2' }, cached)
  assert.equal(cached.statusCode, 200)
  assert.equal(usageCalls, 1)

  // After the cache expires the fresh reading (45/50 = 90%) cuts issuance
  // with the generic 503 and no usage numbers in the body.
  time += 5 * 60000
  const cut = response()
  await handler({ ...request, ip: 'client-3' }, cut)
  assert.equal(cut.statusCode, 503)
  assert.deepEqual(cut.body, { error: 'TURN unavailable' })
  assert.equal(usageCalls, 2)
  assert.equal(mintCalls, 1)
})

test('Metered usage API failure fails open with a log, but a known cutoff stays in force', async () => {
  const warnings = []
  let usage = { quotaInGB: 10, usageInGB: 9.5, overageInGB: 0 }
  let failUsage = false
  let time = 1000
  const handler = createMeteredTurnCredentialsHandler({
    env: meteredEnv,
    logger: { warn: (...args) => warnings.push(args) },
    now: () => time,
    fetch: async url => {
      if (url.includes('/current_usage?')) {
        if (failUsage) throw new Error('network down')
        return { ok: true, json: async () => usage }
      }
      return { ok: true, json: async () => ({ username: 'u', password: 'p', expiryInSeconds: 86400 }) }
    },
  })
  const cut = response()
  await handler(request, cut)
  assert.equal(cut.statusCode, 503)

  // Metrics API down after a known over-cutoff reading: still cut.
  failUsage = true
  time += 6 * 60000
  const stillCut = response()
  await handler({ ...request, ip: 'client-2' }, stillCut)
  assert.equal(stillCut.statusCode, 503)
  assert.ok(warnings.length >= 1)
  assert.equal(JSON.stringify(warnings).includes(meteredEnv.METERED_SECRET_KEY), false)

  // Fresh handler whose first usage reading fails: fail open and serve.
  const openHandler = createMeteredTurnCredentialsHandler({
    env: meteredEnv,
    logger: { warn: (...args) => warnings.push(args) },
    now: () => time,
    fetch: async url => {
      if (url.includes('/current_usage?')) return { ok: false, status: 500 }
      return { ok: true, json: async () => ({ username: 'u', password: 'p', expiryInSeconds: 86400 }) }
    },
  })
  const served = response()
  await openHandler(request, served)
  assert.equal(served.statusCode, 200)
})

const cloudflareGuardEnv = {
  ...env,
  CLOUDFLARE_ACCOUNT_ID: 'account-123',
  CLOUDFLARE_ANALYTICS_API_TOKEN: 'analytics-only-token',
}

function cloudflareFetcher({ egressBytes, calls }) {
  return async (url, init) => {
    calls.push([url, init])
    if (url === 'https://api.cloudflare.com/client/v4/graphql') {
      return {
        ok: true,
        json: async () => ({
          data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [{ sum: { egressBytes } }] }] } },
          errors: null,
        }),
      }
    }
    return { ok: true, json: async () => ({ iceServers }) }
  }
}

test('Cloudflare cutoff: GraphQL egress at 90% of the free tier cuts issuance', async () => {
  const calls = []
  const time = Date.UTC(2026, 11, 15, 12, 0, 0)
  const handler = createTurnCredentialsHandler({
    env: cloudflareGuardEnv,
    logger: silentLogger,
    now: () => time,
    fetch: cloudflareFetcher({ egressBytes: 900e9, calls }),
  })
  const res = response()
  await handler(request, res)
  assert.equal(res.statusCode, 503)
  assert.deepEqual(res.body, { error: 'TURN unavailable' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].headers.Authorization, 'Bearer analytics-only-token')
  const body = JSON.parse(calls[0][1].body)
  assert.deepEqual(body.variables, {
    accountId: 'account-123',
    keyId: 'test-key-id',
    dateFrom: '2026-12-01',
    dateTo: '2026-12-15',
  })
  assert.match(body.query, /callsTurnUsageAdaptiveGroups/)
  assert.match(body.query, /egressBytes/)
})

test('Cloudflare below cutoff serves, caches the reading and shares one credential', async () => {
  const calls = []
  let time = Date.UTC(2026, 11, 15, 12, 0, 0)
  const handler = createTurnCredentialsHandler({
    env: { ...cloudflareGuardEnv, TURN_CLOUDFLARE_FREE_EGRESS_GB: '100' },
    logger: silentLogger,
    now: () => time,
    fetch: cloudflareFetcher({ egressBytes: 89e9, calls }),
  })
  const res1 = response()
  const res2 = response()
  await handler(request, res1)
  time += 60000
  await handler({ ...request, ip: 'other-client' }, res2)
  assert.equal(res1.statusCode, 200)
  assert.deepEqual(res2.body, res1.body)
  // One analytics read (cached) and one credential mint for both clients.
  assert.equal(calls.length, 2)
})

test('Cloudflare without analytics env keeps previous behavior and warns once', async () => {
  const warnings = []
  const calls = []
  const handler = createTurnCredentialsHandler({
    env,
    logger: { warn: (...args) => warnings.push(args) },
    now: () => 1000,
    fetch: cloudflareFetcher({ egressBytes: 9999e9, calls }),
  })
  const res1 = response()
  const res2 = response()
  await handler(request, res1)
  await handler({ ...request, ip: 'other-client' }, res2)
  assert.equal(res1.statusCode, 200)
  assert.equal(res2.statusCode, 200)
  assert.equal(calls.some(([url]) => url.includes('graphql')), false)
  assert.equal(warnings.length, 1)
})

test('invalid cutoff ratio falls back to the 0.9 default', async () => {
  for (const ratio of ['0', '1.5', 'abc', '-0.5']) {
    const calls = []
    const handler = createTurnCredentialsHandler({
      env: { ...cloudflareGuardEnv, TURN_USAGE_CUTOFF_RATIO: ratio },
      logger: silentLogger,
      now: () => Date.UTC(2026, 11, 15),
      fetch: cloudflareFetcher({ egressBytes: 950e9, calls }),
    })
    const res = response()
    await handler(request, res)
    assert.equal(res.statusCode, 503, `ratio ${ratio} should fall back to 0.9 and cut at 95%`)
  }
  // A valid custom ratio is honored: 95% usage serves with a 0.99 cutoff.
  const calls = []
  const handler = createTurnCredentialsHandler({
    env: { ...cloudflareGuardEnv, TURN_USAGE_CUTOFF_RATIO: '0.99' },
    logger: silentLogger,
    now: () => Date.UTC(2026, 11, 15),
    fetch: cloudflareFetcher({ egressBytes: 950e9, calls }),
  })
  const res = response()
  await handler(request, res)
  assert.equal(res.statusCode, 200)
})

test('Cloudflare analytics failure fails open with a log and no secret leakage', async () => {
  const warnings = []
  const handler = createTurnCredentialsHandler({
    env: cloudflareGuardEnv,
    logger: { warn: (...args) => warnings.push(args) },
    now: () => Date.UTC(2026, 11, 15),
    fetch: async url => {
      if (url.includes('graphql')) return { ok: false, status: 403 }
      return { ok: true, json: async () => ({ iceServers }) }
    },
  })
  const res = response()
  await handler(request, res)
  assert.equal(res.statusCode, 200)
  assert.ok(warnings.length >= 1)
  assert.equal(JSON.stringify(warnings).includes('analytics-only-token'), false)
  assert.equal(JSON.stringify(res.body).includes('analytics-only-token'), false)
})

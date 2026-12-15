const TTL_SECONDS = 86400
const WINDOW_MS = 60000
const PROPAGATION_MS = 120000
const ROTATE_BEFORE_EXPIRY_MS = 12 * 3600 * 1000
const MIN_REMAINING_MS = 60000
// Global free-tier usage guard: stop issuing new credentials once the
// provider reports usage at or above this fraction of the free quota.
// Credentials already issued stay valid until their 24h TTL (there is no
// mass revocation), which is why the cutoff defaults to 90%, not 100%.
const DEFAULT_CUTOFF_RATIO = 0.9
const DEFAULT_USAGE_CACHE_MS = 5 * 60000
const USAGE_ERROR_RETRY_MS = 60000
// Cloudflare Realtime includes 1,000 GB/month of egress free, shared
// between SFU and TURN; only TURN egress for this key is measured here.
const DEFAULT_CLOUDFLARE_FREE_EGRESS_GB = 1000
const BYTES_PER_GB = 1e9

function parseCutoffRatio(value) {
  const ratio = Number(value)
  return Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_CUTOFF_RATIO
}

function parseUsageCacheMs(value) {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 30 && seconds <= 3600
    ? seconds * 1000
    : DEFAULT_USAGE_CACHE_MS
}

function parsePositiveNumber(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

class TurnQuotaExceededError extends Error {
  constructor(provider) {
    super('TURN quota exceeded')
    this.turnQuotaExceeded = true
    this.provider = provider
  }
}

// Reads provider usage through `readUsage()` -> { usage, quota } | null
// (null = guard not configured, serve as before). Readings are cached;
// a failed reading fails open with a structured log, except that a last
// known reading at/above the cutoff keeps the cutoff in force, so a
// broken metrics API cannot silently reopen issuance past the limit.
function createUsageGuard({ provider, env, now, logger, readUsage }) {
  const cutoffRatio = parseCutoffRatio(env.TURN_USAGE_CUTOFF_RATIO)
  const cacheMs = parseUsageCacheMs(env.TURN_USAGE_CACHE_SECONDS)
  let cached = null // { usage, quota, readAt }
  let lastErrorAt = -Infinity
  let pending = null
  let unconfigured = false

  async function refresh(time) {
    const reading = await readUsage(time)
    if (!reading) {
      unconfigured = true
      return null
    }
    const { usage, quota } = reading
    if (!Number.isFinite(usage) || usage < 0 || !Number.isFinite(quota) || quota <= 0) {
      throw Object.assign(new Error('Invalid usage reading'), { usageGuardCode: 'invalid-reading' })
    }
    cached = { usage, quota, readAt: time }
    return cached
  }

  return async function assertWithinQuota(time) {
    if (unconfigured) return
    if (cached && time - cached.readAt < cacheMs) {
      if (cached.usage >= cutoffRatio * cached.quota) throw new TurnQuotaExceededError(provider)
      return
    }
    if (!pending && time - lastErrorAt >= USAGE_ERROR_RETRY_MS) {
      pending = refresh(time)
        .catch(error => {
          lastErrorAt = time
          logger.warn('[TURN usage guard] usage check failed; failing open', {
            provider,
            // Never log the raw error message: upstream errors can embed
            // request URLs carrying secret keys.
            error: error?.usageGuardCode || error?.name || 'Error',
            lastKnownUsageRatio: cached ? cached.usage / cached.quota : null,
          })
          return cached
        })
        .finally(() => { pending = null })
    }
    const reading = pending ? await pending : cached
    if (!reading) {
      if (unconfigured) {
        logger.warn('[TURN usage guard] usage guard not configured; issuing without global quota cutoff', { provider })
      }
      return
    }
    if (reading.usage >= cutoffRatio * reading.quota) throw new TurnQuotaExceededError(provider)
  }
}
const DEFAULT_METERED_TURN_URLS = [
  'turn:global.relay.metered.ca:80',
  'turn:global.relay.metered.ca:80?transport=tcp',
  'turn:global.relay.metered.ca:443',
  'turns:global.relay.metered.ca:443?transport=tcp',
]

function isValidIceUrl(url) {
  return typeof url === 'string' && /^(?:stun|turn)s?:[^\s/?#]+(?:\?transport=(?:udp|tcp))?$/.test(url)
}

function validateIceServers(rawServers) {
  if (!Array.isArray(rawServers) || !rawServers.length) throw new Error('Invalid ICE servers')
  const iceServers = rawServers.map(server => {
    const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls
    if (!Array.isArray(urls) || !urls.length || !urls.every(isValidIceUrl)) throw new Error('Invalid ICE URLs')
    if (urls.some(url => /^turns?:/.test(url)) && (typeof server.username !== 'string' || !server.username.trim() || typeof server.credential !== 'string' || !server.credential.trim())) {
      throw new Error('Invalid ICE credentials')
    }
    return { urls: server.urls, ...(server.username ? { username: server.username, credential: server.credential } : {}) }
  })
  if (!iceServers.some(server => (Array.isArray(server.urls) ? server.urls : [server.urls]).some(url => /^turns?:/.test(url)))) {
    throw new Error('Missing relay')
  }
  return iceServers
}

function parseConfiguredTurnUrls(value) {
  if (typeof value !== 'string' || !value.trim()) return []
  const urls = value.split(',').map(url => url.trim()).filter(Boolean)
  if (!urls.length || !urls.every(url => /^turns?:/.test(url) && isValidIceUrl(url))) return []
  return urls
}

function createRateLimitedGetHandler({ isConfigured, fetchResponse, now = Date.now }) {
  const clients = new Map()
  return async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return }
    const fail = (status, error) => { res.statusCode = status; res.end(JSON.stringify({ error })) }
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET, OPTIONS'); fail(405, 'Method not allowed'); return }
    if (!isConfigured()) { fail(503, 'TURN unavailable'); return }
    const time = now()
    for (const [ip, bucket] of clients) if (bucket.until <= time) clients.delete(ip)
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    let bucket = clients.get(ip)
    if (!bucket) {
      if (clients.size >= 10000) { fail(429, 'Try again later'); return }
      bucket = { count: 0, until: time + WINDOW_MS }
      clients.set(ip, bucket)
    }
    if (++bucket.count > 10) { res.setHeader('Retry-After', '60'); fail(429, 'Try again later'); return }
    try {
      const payload = await fetchResponse(time)
      res.end(JSON.stringify(payload))
    } catch (error) {
      // Quota cutoff answers like an unconfigured provider: no usage
      // numbers or provider details leak to unauthenticated clients.
      if (error?.turnQuotaExceeded) fail(503, 'TURN unavailable')
      else fail(502, 'TURN credentials temporarily unavailable')
    }
  }
}

function cloudflareCycleStart(time, env) {
  const day = Math.min(28, Math.max(1, Math.trunc(parsePositiveNumber(env.TURN_CLOUDFLARE_CYCLE_START_DAY, 1))))
  const date = new Date(time)
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), day)
  return time >= start ? start : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, day)
}

export function createTurnCredentialsHandler({ env = process.env, fetch: fetcher = globalThis.fetch, now = Date.now, logger = console } = {}) {
  let active = null
  let activePromise = null

  const getConfig = () => {
    const key = env.CLOUDFLARE_TURN_KEY_ID
    const token = env.CLOUDFLARE_TURN_API_TOKEN
    return key && token && /^[a-zA-Z0-9_-]+$/.test(key) ? { key, token } : null
  }

  // TURN usage is only available through the GraphQL Analytics API and
  // needs an account-scoped token with analytics read; the TURN API token
  // cannot read it. Without both extra env vars the guard stays off.
  const assertWithinQuota = createUsageGuard({
    provider: 'cloudflare',
    env,
    now,
    logger,
    readUsage: async time => {
      const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim()
      const analyticsToken = env.CLOUDFLARE_ANALYTICS_API_TOKEN?.trim()
      const config = getConfig()
      if (!accountId || !analyticsToken || !config) return null
      const dateFrom = new Date(cloudflareCycleStart(time, env)).toISOString().slice(0, 10)
      const dateTo = new Date(time).toISOString().slice(0, 10)
      const response = await fetcher('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers: { Authorization: `Bearer ${analyticsToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: `query TurnEgressUsage($accountId: String!, $keyId: String!, $dateFrom: Date!, $dateTo: Date!) {
            viewer {
              accounts(filter: { accountTag: $accountId }) {
                callsTurnUsageAdaptiveGroups(
                  limit: 1000
                  filter: { keyId: $keyId, date_geq: $dateFrom, date_leq: $dateTo }
                ) {
                  sum { egressBytes }
                }
              }
            }
          }`,
          variables: { accountId, keyId: config.key, dateFrom, dateTo },
        }),
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) throw Object.assign(new Error('Cloudflare analytics request failed'), { usageGuardCode: `http-${response.status}` })
      const data = await response.json()
      if (Array.isArray(data?.errors) && data.errors.length) throw Object.assign(new Error('Cloudflare analytics GraphQL error'), { usageGuardCode: 'graphql-error' })
      const groups = data?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups
      if (!Array.isArray(groups)) throw Object.assign(new Error('Invalid Cloudflare analytics response'), { usageGuardCode: 'invalid-response' })
      const egressBytes = groups.reduce((total, group) => total + (Number(group?.sum?.egressBytes) || 0), 0)
      const freeGb = parsePositiveNumber(env.TURN_CLOUDFLARE_FREE_EGRESS_GB, DEFAULT_CLOUDFLARE_FREE_EGRESS_GB)
      return { usage: egressBytes / BYTES_PER_GB, quota: freeGb }
    },
  })

  async function mintCredential(time) {
    const { key, token } = getConfig()
    const response = await fetcher(`https://rtc.live.cloudflare.com/v1/turn/keys/${key}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw new Error('Upstream unavailable')
    const data = await response.json()
    return { iceServers: validateIceServers(data.iceServers), expiresAt: time + TTL_SECONDS * 1000 }
  }

  // Share one credential across clients and rotate it in the background
  // before expiry, like the Metered handler, instead of minting a fresh
  // credential (and an upstream API call) on every request.
  async function loadCredential(time) {
    if (active && active.expiresAt > time + MIN_REMAINING_MS) {
      if (active.expiresAt - time <= ROTATE_BEFORE_EXPIRY_MS && !activePromise) {
        activePromise = mintCredential(time)
          .then(entry => { active = entry; return entry })
          .catch(() => active)
          .finally(() => { activePromise = null })
      }
      return active
    }
    if (!activePromise) {
      activePromise = mintCredential(time)
        .then(entry => { active = entry; return entry })
        .finally(() => { activePromise = null })
    }
    return activePromise
  }

  const handler = createRateLimitedGetHandler({
    now,
    isConfigured: () => Boolean(getConfig()),
    fetchResponse: async time => {
      await assertWithinQuota(time)
      return loadCredential(time)
    },
  })

  handler.warmUp = async () => {
    if (!getConfig() || active || activePromise) return
    try {
      const time = now()
      await assertWithinQuota(time)
      await loadCredential(time)
    } catch {}
  }

  return handler
}

export function createMeteredTurnCredentialsHandler({ env = process.env, fetch: fetcher = globalThis.fetch, now = Date.now, logger = console } = {}) {
  let active = null
  let staged = null
  let activePromise = null
  let stagingPromise = null

  const getConfig = () => {
    const appName = env.METERED_APP_NAME?.trim()
    const secretKey = env.METERED_SECRET_KEY?.trim()
    const apiKey = env.METERED_API_KEY?.trim()
    if (!appName || !/^[a-zA-Z0-9-]+$/.test(appName) || (!secretKey && !apiKey)) return null
    return {
      appName,
      secretKey: secretKey || null,
      apiKey: apiKey || null,
      configuredUrls: parseConfiguredTurnUrls(env.METERED_TURN_URLS),
    }
  }

  // The real quota comes from Metered's current_usage endpoint (the
  // published free-plan numbers diverge); it needs the secret key, so
  // apiKey-only mode cannot be guarded and keeps serving as before.
  const assertWithinQuota = createUsageGuard({
    provider: 'metered',
    env,
    now,
    logger,
    readUsage: async () => {
      const config = getConfig()
      if (!config?.secretKey) return null
      const response = await fetcher(
        `https://${config.appName}.metered.live/api/v1/turn/current_usage?secretKey=${encodeURIComponent(config.secretKey)}`,
        { signal: AbortSignal.timeout(4000) },
      )
      if (!response.ok) throw Object.assign(new Error('Metered usage request failed'), { usageGuardCode: `http-${response.status}` })
      const data = await response.json()
      return { usage: Number(data?.usageInGB), quota: Number(data?.quotaInGB) }
    },
  })

  async function fetchIceServersByApiKey(appName, apiKey) {
    const response = await fetcher(
      `https://${appName}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(4000) },
    )
    if (!response.ok) throw new Error('Upstream unavailable')
    return validateIceServers(await response.json())
  }

  async function mintEphemeral(config, time) {
    const response = await fetcher(
      `https://${config.appName}.metered.live/api/v1/turn/credential?secretKey=${encodeURIComponent(config.secretKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiryInSeconds: TTL_SECONDS, label: 'lira-client' }),
        signal: AbortSignal.timeout(4000),
      },
    )
    if (!response.ok) throw new Error('Upstream unavailable')
    const created = await response.json()
    if (typeof created?.username !== 'string' || !created.username.trim()
      || typeof created?.password !== 'string' || !created.password.trim()) {
      throw new Error('Invalid Metered credential')
    }
    let iceServers
    if (config.configuredUrls.length) {
      iceServers = validateIceServers([{
        urls: config.configuredUrls,
        username: created.username,
        credential: created.password,
      }])
    } else if (typeof created.apiKey === 'string' && created.apiKey.trim()) {
      iceServers = await fetchIceServersByApiKey(config.appName, created.apiKey.trim())
    } else {
      iceServers = validateIceServers([{
        urls: DEFAULT_METERED_TURN_URLS,
        username: created.username,
        credential: created.password,
      }])
    }
    const ttlSeconds = Number.isFinite(created.expiryInSeconds) && created.expiryInSeconds > 120
      ? created.expiryInSeconds
      : TTL_SECONDS
    return { iceServers, createdAt: time, expiresAt: time + ttlSeconds * 1000 }
  }

  const handler = createRateLimitedGetHandler({
    now,
    isConfigured: () => Boolean(getConfig()),
    fetchResponse: async time => {
      await assertWithinQuota(time)
      const config = getConfig()
      if (!config.secretKey) {
        const iceServers = await fetchIceServersByApiKey(config.appName, config.apiKey)
        return { iceServers, expiresAt: time + TTL_SECONDS * 1000 }
      }
      if (staged && time - staged.createdAt >= PROPAGATION_MS && staged.expiresAt > time + MIN_REMAINING_MS) {
        active = staged
        staged = null
      }
      if (active && active.expiresAt > time + MIN_REMAINING_MS) {
        if (active.expiresAt - time <= ROTATE_BEFORE_EXPIRY_MS && !staged && !stagingPromise) {
          stagingPromise = mintEphemeral(config, time)
            .then(entry => { staged = entry })
            .catch(() => {})
            .finally(() => { stagingPromise = null })
        }
        return { iceServers: active.iceServers, expiresAt: active.expiresAt }
      }
      if (staged && staged.expiresAt > time + MIN_REMAINING_MS) {
        active = staged
        staged = null
        return { iceServers: active.iceServers, expiresAt: active.expiresAt }
      }
      if (!activePromise) {
        activePromise = mintEphemeral(config, time)
          .then(entry => { active = entry; return entry })
          .finally(() => { activePromise = null })
      }
      const entry = await activePromise
      return { iceServers: entry.iceServers, expiresAt: entry.expiresAt }
    },
  })

  handler.warmUp = async () => {
    const config = getConfig()
    if (!config?.secretKey || active || activePromise) return
    const time = now()
    try { await assertWithinQuota(time) } catch { return }
    activePromise = mintEphemeral(config, time)
      .then(entry => { active = entry; return entry })
      .finally(() => { activePromise = null })
    try { await activePromise } catch {}
  }

  return handler
}

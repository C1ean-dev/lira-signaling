const TTL_SECONDS = 86400
const WINDOW_MS = 60000
const PROPAGATION_MS = 120000
const ROTATE_BEFORE_EXPIRY_MS = 12 * 3600 * 1000
const MIN_REMAINING_MS = 60000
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
    } catch {
      fail(502, 'TURN credentials temporarily unavailable')
    }
  }
}

export function createTurnCredentialsHandler({ env = process.env, fetch: fetcher = globalThis.fetch, now = Date.now } = {}) {
  const getConfig = () => {
    const key = env.CLOUDFLARE_TURN_KEY_ID
    const token = env.CLOUDFLARE_TURN_API_TOKEN
    return key && token && /^[a-zA-Z0-9_-]+$/.test(key) ? { key, token } : null
  }
  return createRateLimitedGetHandler({
    now,
    isConfigured: () => Boolean(getConfig()),
    fetchResponse: async time => {
      const { key, token } = getConfig()
      const response = await fetcher(`https://rtc.live.cloudflare.com/v1/turn/keys/${key}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) throw new Error('Upstream unavailable')
      const data = await response.json()
      const iceServers = validateIceServers(data.iceServers)
      return { iceServers, expiresAt: time + TTL_SECONDS * 1000 }
    },
  })
}

export function createMeteredTurnCredentialsHandler({ env = process.env, fetch: fetcher = globalThis.fetch, now = Date.now } = {}) {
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
    activePromise = mintEphemeral(config, time)
      .then(entry => { active = entry; return entry })
      .finally(() => { activePromise = null })
    try { await activePromise } catch {}
  }

  return handler
}

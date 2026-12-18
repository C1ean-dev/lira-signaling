const WINDOW_MS = 60_000
const AUTH_LIMIT_PER_MIN = 30
const REST_LIMIT_PER_MIN = 240
const MAX_RATE_ENTRIES = 10_000
const UPSTREAM_TIMEOUT_MS = 15_000
const AUTH_BODY_LIMIT = 32 * 1024
const RPC_BODY_LIMIT = 10 * 1024 * 1024
// RPCs do mercado de cartas só carregam id/preço/nome: corpo pequeno.
const MARKET_RPC_BODY_LIMIT = 32 * 1024

const ROUTES = new Map([
  ['/auth/v1/signup', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: false }],
  ['/auth/v1/token', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: false }],
  ['/auth/v1/recover', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: false }],
  ['/auth/v1/verify', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: false }],
  ['/auth/v1/user', { methods: ['GET', 'PUT'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: true }],
  ['/auth/v1/factors', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: true }],
  ['/auth/v1/logout', { methods: ['POST'], bucket: 'auth', maxBodyBytes: AUTH_BODY_LIMIT, requireJwt: true }],
  ['/rest/v1/rpc/lira_account_mfa_allowed', { methods: ['POST'], bucket: 'rest', maxBodyBytes: MARKET_RPC_BODY_LIMIT, requireJwt: true }],
  ['/rest/v1/lira_account_items', { methods: ['GET'], bucket: 'rest', maxBodyBytes: 0, requireJwt: true }],
  ['/rest/v1/rpc/lira_write_account_item', { methods: ['POST'], bucket: 'rest', maxBodyBytes: RPC_BODY_LIMIT, requireJwt: true }],
  // Mercado de cartas Pokémon: leitura da vitrine e RPCs de
  // publicar/cancelar/comprar/devolver expirados. Escrita direta na
  // tabela continua bloqueada (só GET); quem escreve é a RPC no banco.
  ['/rest/v1/lira_market_listings', { methods: ['GET'], bucket: 'rest', maxBodyBytes: 0, requireJwt: true }],
  ['/rest/v1/rpc/lira_market_publish', { methods: ['POST'], bucket: 'rest', maxBodyBytes: MARKET_RPC_BODY_LIMIT, requireJwt: true }],
  ['/rest/v1/rpc/lira_market_cancel', { methods: ['POST'], bucket: 'rest', maxBodyBytes: MARKET_RPC_BODY_LIMIT, requireJwt: true }],
  ['/rest/v1/rpc/lira_market_buy', { methods: ['POST'], bucket: 'rest', maxBodyBytes: MARKET_RPC_BODY_LIMIT, requireJwt: true }],
  ['/rest/v1/rpc/lira_market_claim_expired', { methods: ['POST'], bucket: 'rest', maxBodyBytes: MARKET_RPC_BODY_LIMIT, requireJwt: true }],
])

// Only exact Supabase factor UUID routes are allowed; never proxy arbitrary Auth paths.
const FACTOR_PATH = /^\/auth\/v1\/factors\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/(challenge|verify))?$/i

function findRoute(pathname) {
  const fixed = ROUTES.get(pathname)
  if (fixed) return fixed
  const factor = FACTOR_PATH.exec(pathname)
  if (!factor) return undefined
  return { methods: factor[1] ? ['POST'] : ['DELETE'], bucket: 'auth', maxBodyBytes: factor[1] ? AUTH_BODY_LIMIT : 0, requireJwt: true }
}

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'prefer',
  'range',
  'range-unit',
  'x-client-info',
  'x-supabase-api-version',
]

function parseConfig(env) {
  const rawUrl = env.SUPABASE_URL?.trim()
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim()
  if (!rawUrl || !publishableKey || !publishableKey.startsWith('sb_publishable_')) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username || parsed.password) return null
    const isLocalHttp = parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !isLocalHttp) return null
    return { url: parsed.origin, publishableKey }
  } catch {
    return null
  }
}

function parseRawRequestTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const queryIdx = rawUrl.indexOf('?')
  const rawPath = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl
  const search = queryIdx >= 0 ? rawUrl.slice(queryIdx) : ''
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return null
  if (rawPath.includes('..') || rawPath.includes('\\') || /%(?:2e|2f|5c)/i.test(rawPath)) {
    return null
  }
  const normalizedPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
  return { pathname: normalizedPath || '/', search }
}

function setCorsHeaders(res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'authorization, apikey, content-type, accept, prefer, range, range-unit, accept-profile, content-profile, x-client-info, x-supabase-api-version',
  )
  res.setHeader('Access-Control-Expose-Headers', 'content-range, content-type, x-total-count')
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

function readBody(req, maxBytes) {
  const declaredLength = Number(req.headers?.['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return Promise.reject({ status: 413 })
  }
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', chunk => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        req.destroy()
        reject({ status: 413 })
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(chunks.length ? Buffer.concat(chunks) : undefined)
    })
    req.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export function createAccountProxyHandler({ env = process.env, fetch: fetcher = globalThis.fetch, now = Date.now } = {}) {
  const clients = new Map()
  const getConfig = () => parseConfig(env)

  return async (req, res) => {
    setCorsHeaders(res)
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }

    const target = parseRawRequestTarget(req.url)
    if (!target) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }

    if (target.pathname === '/status') {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET, OPTIONS')
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      sendJson(res, 200, { available: Boolean(getConfig()) })
      return
    }

    const route = findRoute(target.pathname)
    if (!route) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    if (!route.methods.includes(req.method)) {
      res.setHeader('Allow', [...route.methods, 'OPTIONS'].join(', '))
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    const config = getConfig()
    if (!config) {
      sendJson(res, 503, { error: 'Account sync unavailable' })
      return
    }

    const time = now()
    for (const [key, bucket] of clients) {
      if (bucket.until <= time) clients.delete(key)
    }
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    const rateKey = `${route.bucket}:${ip}`
    let bucket = clients.get(rateKey)
    if (!bucket) {
      if (clients.size >= MAX_RATE_ENTRIES) {
        res.setHeader('Retry-After', '60')
        sendJson(res, 429, { error: 'Try again later' })
        return
      }
      bucket = { count: 0, until: time + WINDOW_MS }
      clients.set(rateKey, bucket)
    }
    const limit = route.bucket === 'auth' ? AUTH_LIMIT_PER_MIN : REST_LIMIT_PER_MIN
    if (++bucket.count > limit) {
      res.setHeader('Retry-After', '60')
      sendJson(res, 429, { error: 'Try again later' })
      return
    }

    const rawAuth = typeof req.headers?.authorization === 'string' ? req.headers.authorization.trim() : ''
    const jwtMatch = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(rawAuth)
    if (route.requireJwt && !jwtMatch) {
      sendJson(res, 401, { error: 'Authentication required' })
      return
    }

    let body
    if (req.method === 'POST' || req.method === 'PUT') {
      try {
        body = await readBody(req, route.maxBodyBytes)
      } catch (err) {
        if (err && typeof err === 'object' && err.status === 413) {
          sendJson(res, 413, { error: 'Payload too large' })
          return
        }
        sendJson(res, 400, { error: 'Invalid request body' })
        return
      }
    }

    const upstreamHeaders = {
      apikey: config.publishableKey,
      authorization: jwtMatch ? `Bearer ${jwtMatch[1]}` : `Bearer ${config.publishableKey}`,
    }
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers?.[name]
      if (typeof value === 'string' && value.trim()) upstreamHeaders[name] = value
    }
    for (const profileHeader of ['accept-profile', 'content-profile']) {
      if (req.headers?.[profileHeader] === 'public') upstreamHeaders[profileHeader] = 'public'
    }

    const upstreamUrl = new URL(`${target.pathname}${target.search}`, config.url)
    try {
      const upstream = await fetcher(upstreamUrl.href, {
        method: req.method,
        headers: upstreamHeaders,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      const responseBytes = Buffer.from(await upstream.arrayBuffer())
      res.statusCode = upstream.status
      const contentType = upstream.headers?.get?.('content-type')
      if (contentType) res.setHeader('Content-Type', contentType)
      const contentRange = upstream.headers?.get?.('content-range')
      if (contentRange) res.setHeader('Content-Range', contentRange)
      res.end(responseBytes)
    } catch {
      sendJson(res, 502, { error: 'Account sync temporarily unavailable' })
    }
  }
}

import express from 'express'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

export const PUBLISHED_ROOMS_PATH = '/published-rooms'

const DEFAULT_ROOMS_DIR = '.lira-rooms'
const MAX_BODY_BYTES = 10 * 1024 * 1024
const MAX_ROOMS = 256
const AUTH_WINDOW_MS = 5 * 60 * 1000
const SESSION_TTL_MS = 25_000
const TAKEOVER_STALE_MS = 5_000
const RATE_WINDOW_MS = 60_000
const WRITE_LIMIT_PER_MIN = 180
const READ_LIMIT_PER_MIN = 360
const MAX_RATE_ENTRIES = 10_000
const ROOM_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,63}$/
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')

function setCorsHeaders(res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'content-type, accept')
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return null
  const upper = raw.trim().toUpperCase()
  return ROOM_CODE_RE.test(upper) ? upper : null
}

function sanitizeString(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : fallback
}

function sanitizeChannels(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const entry of raw.slice(0, 100)) {
    if (!entry || typeof entry !== 'object') continue
    const id = sanitizeString(entry.id, 128)
    const name = sanitizeString(entry.name, 128)
    if (!id || !name) continue
    const description = sanitizeString(entry.description, 256)
    const botId = sanitizeString(entry.botId, 64)
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(botId ? { botId } : {}),
    })
  }
  return out
}

function hashMapData(mapData) {
  return createHash('sha256').update(JSON.stringify(mapData)).digest('hex')
}

function extractMapCounts(mapData) {
  const zonesCount = Array.isArray(mapData?.zones) ? mapData.zones.length : 0
  const furnitureCount = Array.isArray(mapData?.furniture) ? mapData.furniture.length : 0
  return { zonesCount, furnitureCount }
}

function verifyP256Auth(auth, canonicalPayload, now) {
  if (!auth || typeof auth !== 'object') return null
  const { publicKey, timestamp, signature } = auth
  if (typeof publicKey !== 'string' || typeof signature !== 'string') return null
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > AUTH_WINDOW_MS) return null
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(publicKey) || !/^[A-Za-z0-9_-]{80,100}$/.test(signature)) return null
  try {
    const rawPub = Buffer.from(publicKey, 'base64url')
    if (rawPub.length !== 65 || rawPub[0] !== 0x04) return null
    const sigBytes = Buffer.from(signature, 'base64url')
    if (sigBytes.length !== 64) return null
    const spki = Buffer.concat([P256_SPKI_PREFIX, rawPub])
    const keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    const data = Buffer.from(JSON.stringify(canonicalPayload), 'utf8')
    const valid = verify('sha256', data, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sigBytes)
    if (!valid) return null
    const fingerprint = createHash('sha256').update(rawPub).digest('hex')
    return { publicKey, fingerprint, timestamp }
  } catch {
    return null
  }
}

export function createPublishedRoomsHandler({
  env = process.env,
  now = Date.now,
  maxRooms = MAX_ROOMS,
  sessionTtlMs = SESSION_TTL_MS,
} = {}) {
  const storageDir = (env.LIRA_PUBLISHED_ROOMS_DIR || DEFAULT_ROOMS_DIR).trim() || DEFAULT_ROOMS_DIR
  const indexPath = join(storageDir, 'index.json')
  const mapsDir = join(storageDir, 'maps')

  /** @type {Map<string, any>} */
  const rooms = new Map()
  /** @type {Map<string, any>} */
  const sessions = new Map()
  const rateBuckets = new Map()

  const ensureDirs = () => {
    mkdirSync(mapsDir, { recursive: true })
  }

  const loadFromDisk = () => {
    try {
      const text = readFileSync(indexPath, 'utf8')
      const parsed = JSON.parse(text)
      if (!parsed || parsed.version !== 1 || !parsed.rooms || typeof parsed.rooms !== 'object') return
      for (const [rawCode, record] of Object.entries(parsed.rooms)) {
        const code = normalizeCode(rawCode)
        if (!code || !record || typeof record !== 'object') continue
        if (typeof record.ownerKeyFp !== 'string' || typeof record.name !== 'string') continue
        rooms.set(code, { ...record, code })
      }
    } catch {
      // Fresh directory or unavailable cache starts empty.
    }
  }

  const saveIndex = () => {
    ensureDirs()
    const doc = { version: 1, rooms: Object.fromEntries(rooms.entries()) }
    const tmp = `${indexPath}.tmp`
    writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 })
    renameSync(tmp, indexPath)
  }

  const mapFilePath = (code) => join(mapsDir, `${code}.json.gz`)

  const saveMapFile = (code, mapData) => {
    ensureDirs()
    const path = mapFilePath(code)
    const tmp = `${path}.tmp`
    writeFileSync(tmp, gzipSync(Buffer.from(JSON.stringify(mapData), 'utf8')), { mode: 0o600 })
    renameSync(tmp, path)
  }

  const readMapFile = (code) => {
    const gz = readFileSync(mapFilePath(code))
    return JSON.parse(gunzipSync(gz).toString('utf8'))
  }

  const deleteMapFile = (code) => {
    try {
      unlinkSync(mapFilePath(code))
    } catch {}
  }

  const pruneSessions = (currentTime) => {
    for (const [code, session] of sessions) {
      if (currentTime - session.lastHeartbeat > sessionTtlMs) {
        sessions.delete(code)
      }
    }
  }

  const toPublicSummary = (record, currentTime) => {
    pruneSessions(currentTime)
    const session = sessions.get(record.code)
    return {
      id: record.id || `room-${record.code}`,
      code: record.code,
      name: record.name,
      description: record.description || '',
      color: record.color || '#4c6ef5',
      maxPlayers: record.maxPlayers || 25,
      zonesCount: record.zonesCount ?? 0,
      furnitureCount: record.furnitureCount ?? 0,
      ...(Array.isArray(record.channels) ? { channels: record.channels } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      mapUpdatedAt: record.mapUpdatedAt,
      revision: record.revision,
      ownerKeyFp: record.ownerKeyFp,
      ownerName: record.ownerName || 'Anfitrião',
      ownerColor: record.ownerColor || record.color || '#4c6ef5',
      isServerPublished: true,
      hostId: session ? session.hostId : '',
      hostName: session ? session.hostName : (record.ownerName || 'Anfitrião'),
      hostColor: session ? session.hostColor : (record.ownerColor || record.color || '#4c6ef5'),
      hostKeyFp: session ? session.hostKeyFp : record.ownerKeyFp,
      playerCount: session ? session.playerCount : 0,
      lastHeartbeat: session ? session.lastHeartbeat : record.updatedAt,
    }
  }

  const checkRateLimit = (req, res, isWrite, currentTime) => {
    for (const [key, bucket] of rateBuckets) {
      if (bucket.until <= currentTime) rateBuckets.delete(key)
    }
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    const key = `${isWrite ? 'w' : 'r'}:${ip}`
    let bucket = rateBuckets.get(key)
    if (!bucket) {
      if (rateBuckets.size >= MAX_RATE_ENTRIES) {
        res.setHeader('Retry-After', '60')
        sendJson(res, 429, { error: 'Too many requests' })
        return false
      }
      bucket = { count: 0, until: currentTime + RATE_WINDOW_MS }
      rateBuckets.set(key, bucket)
    }
    const limit = isWrite ? WRITE_LIMIT_PER_MIN : READ_LIMIT_PER_MIN
    if (++bucket.count > limit) {
      res.setHeader('Retry-After', '60')
      sendJson(res, 429, { error: 'Too many requests' })
      return false
    }
    return true
  }

  loadFromDisk()

  const router = express.Router()

  router.use((req, res, next) => {
    setCorsHeaders(res)
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD'
    if (!checkRateLimit(req, res, isWrite, now())) return
    next()
  })

  router.use(express.json({ limit: MAX_BODY_BYTES }))
  router.use((err, _req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      sendJson(res, 413, { error: 'Payload too large' })
      return
    }
    if (err instanceof SyntaxError) {
      sendJson(res, 400, { error: 'Invalid JSON payload' })
      return
    }
    next(err)
  })

  // GET /published-rooms
  router.get('/', (_req, res) => {
    const currentTime = now()
    pruneSessions(currentTime)
    const list = Array.from(rooms.values(), (record) => toPublicSummary(record, currentTime))
      .sort((a, b) => b.playerCount - a.playerCount || b.updatedAt - a.updatedAt)
    sendJson(res, 200, { rooms: list })
  })

  // GET /published-rooms/:code
  router.get('/:code', (req, res) => {
    const code = normalizeCode(req.params.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })
    const record = rooms.get(code)
    if (!record) return sendJson(res, 404, { error: 'Published room not found' })
    try {
      const mapData = readMapFile(code)
      sendJson(res, 200, { room: toPublicSummary(record, now()), mapData })
    } catch {
      sendJson(res, 500, { error: 'Failed to read saved map' })
    }
  })

  // POST /published-rooms — publish a new room or update existing room owned by the caller
  router.post('/', (req, res) => {
    const currentTime = now()
    const body = req.body
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'Invalid request body' })

    const code = normalizeCode(body.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })

    const name = sanitizeString(body.name, 160)
    if (!name) return sendJson(res, 400, { error: 'Room name is required' })

    const description = sanitizeString(body.description, 512, '')
    const color = sanitizeString(body.color, 64, '#4c6ef5')
    const maxPlayers = Number.isInteger(body.maxPlayers) && body.maxPlayers >= 1 && body.maxPlayers <= 1000
      ? body.maxPlayers
      : 25

    if (!body.mapData || typeof body.mapData !== 'object' || Array.isArray(body.mapData)) {
      return sendJson(res, 400, { error: 'Valid mapData object is required' })
    }

    const mapHash = hashMapData(body.mapData)
    const verified = verifyP256Auth(
      body.auth,
      ['lira:published-room:v1', 'publish', code, body.auth?.timestamp, mapHash, name, description, color, maxPlayers],
      currentTime,
    )
    if (!verified) return sendJson(res, 401, { error: 'Invalid signature' })

    const existing = rooms.get(code)
    if (existing && existing.ownerKeyFp !== verified.fingerprint) {
      return sendJson(res, 409, { error: 'Room code is already published by another owner' })
    }
    if (!existing && rooms.size >= maxRooms) {
      return sendJson(res, 507, { error: 'Published rooms capacity reached' })
    }

    const ownerName = sanitizeString(body.ownerName, 160, existing?.ownerName || 'Anfitrião')
    const ownerColor = sanitizeString(body.ownerColor, 64, existing?.ownerColor || color)
    const channels = sanitizeChannels(body.channels)
    const { zonesCount, furnitureCount } = extractMapCounts(body.mapData)

    const nextRecord = {
      id: `room-${code}`,
      code,
      name,
      description,
      color,
      maxPlayers,
      zonesCount,
      furnitureCount,
      ...(channels !== undefined ? { channels } : existing?.channels ? { channels: existing.channels } : {}),
      ownerPublicKey: verified.publicKey,
      ownerKeyFp: verified.fingerprint,
      ownerName,
      ownerColor,
      createdAt: existing ? existing.createdAt : currentTime,
      updatedAt: currentTime,
      mapUpdatedAt: currentTime,
      revision: existing ? existing.revision + 1 : 1,
    }

    try {
      saveMapFile(code, body.mapData)
      rooms.set(code, nextRecord)
      saveIndex()
    } catch {
      return sendJson(res, 500, { error: 'Failed to persist published room' })
    }

    // If caller is already hosting this room live, register active session immediately.
    if (body.activeHost && typeof body.activeHost === 'object') {
      const hostId = sanitizeString(body.activeHost.hostId, 256)
      if (hostId) {
        const playerCount = Number.isInteger(body.activeHost.playerCount) && body.activeHost.playerCount >= 1
          ? Math.min(body.activeHost.playerCount, maxPlayers)
          : 1
        sessions.set(code, {
          hostId,
          hostName: sanitizeString(body.activeHost.hostName, 160, ownerName),
          hostColor: sanitizeString(body.activeHost.hostColor, 64, ownerColor),
          hostPublicKey: verified.publicKey,
          hostKeyFp: verified.fingerprint,
          playerCount,
          lastHeartbeat: currentTime,
        })
      }
    }

    sendJson(res, existing ? 200 : 201, { room: toPublicSummary(nextRecord, currentTime) })
  })

  // POST /published-rooms/:code/session — atomic enter / claim / heartbeat
  router.post('/:code/session', (req, res) => {
    const currentTime = now()
    const code = normalizeCode(req.params.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })
    const record = rooms.get(code)
    if (!record) return sendJson(res, 404, { error: 'Published room not found' })

    const body = req.body
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'Invalid request body' })

    const hostId = sanitizeString(body.hostId, 256)
    const hostName = sanitizeString(body.hostName, 160)
    const hostColor = sanitizeString(body.hostColor, 64, record.ownerColor || record.color)
    const playerCount = Number.isInteger(body.playerCount) && body.playerCount >= 1 && body.playerCount <= 1000
      ? body.playerCount
      : 1

    if (!hostId || !hostName) return sendJson(res, 400, { error: 'hostId and hostName are required' })

    const verified = verifyP256Auth(
      body.auth,
      ['lira:published-room:v1', 'session-claim', code, body.auth?.timestamp, hostId, hostName, playerCount],
      currentTime,
    )
    if (!verified) return sendJson(res, 401, { error: 'Invalid signature' })

    pruneSessions(currentTime)
    const existingSession = sessions.get(code)
    const includeMap = body.includeMap !== false

    const canTakeover = Boolean(
      body.takeover &&
      existingSession &&
      (
        verified.fingerprint === record.ownerKeyFp ||
        (body.previousHostId === existingSession.hostId && currentTime - existingSession.lastHeartbeat >= TAKEOVER_STALE_MS)
      ),
    )

    if (!existingSession || (existingSession.hostKeyFp === verified.fingerprint && existingSession.hostId === hostId) || canTakeover) {
      sessions.set(code, {
        hostId,
        hostName,
        hostColor,
        hostPublicKey: verified.publicKey,
        hostKeyFp: verified.fingerprint,
        playerCount: Math.min(playerCount, record.maxPlayers),
        lastHeartbeat: currentTime,
      })

      let mapData
      if (includeMap) {
        try {
          mapData = readMapFile(code)
        } catch {
          return sendJson(res, 500, { error: 'Failed to read saved map' })
        }
      }

      return sendJson(res, 200, {
        role: 'host',
        hostId,
        hostKeyFp: verified.fingerprint,
        room: toPublicSummary(record, currentTime),
        ...(includeMap ? { mapData } : {}),
      })
    }

    let mapData
    if (includeMap) {
      try {
        mapData = readMapFile(code)
      } catch {
        mapData = undefined
      }
    }

    return sendJson(res, 200, {
      role: 'guest',
      hostId: existingSession.hostId,
      hostKeyFp: existingSession.hostKeyFp,
      hostName: existingSession.hostName,
      room: toPublicSummary(record, currentTime),
      ...(includeMap && mapData !== undefined ? { mapData } : {}),
    })
  })

  // DELETE /published-rooms/:code/session — release active host session cleanly
  router.delete('/:code/session', (req, res) => {
    const currentTime = now()
    const code = normalizeCode(req.params.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })
    const record = rooms.get(code)
    if (!record) return sendJson(res, 404, { error: 'Published room not found' })

    const body = req.body
    const hostId = sanitizeString(body?.hostId, 256)
    if (!hostId) return sendJson(res, 400, { error: 'hostId is required' })

    const verified = verifyP256Auth(
      body?.auth,
      ['lira:published-room:v1', 'session-release', code, body?.auth?.timestamp, hostId],
      currentTime,
    )
    if (!verified) return sendJson(res, 401, { error: 'Invalid signature' })

    const existingSession = sessions.get(code)
    if (existingSession && existingSession.hostKeyFp === verified.fingerprint && existingSession.hostId === hostId) {
      sessions.delete(code)
    }

    sendJson(res, 200, { ok: true, room: toPublicSummary(record, currentTime) })
  })

  // PUT /published-rooms/:code/map — persist map updates from owner or active host
  router.put('/:code/map', (req, res) => {
    const currentTime = now()
    const code = normalizeCode(req.params.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })
    const record = rooms.get(code)
    if (!record) return sendJson(res, 404, { error: 'Published room not found' })

    const body = req.body
    if (!body || typeof body !== 'object' || !body.mapData || typeof body.mapData !== 'object' || Array.isArray(body.mapData)) {
      return sendJson(res, 400, { error: 'Valid mapData object is required' })
    }

    const expectedRevision = Number.isInteger(body.expectedRevision) ? body.expectedRevision : null
    const mapHash = hashMapData(body.mapData)
    const verified = verifyP256Auth(
      body.auth,
      ['lira:published-room:v1', 'update-map', code, body.auth?.timestamp, mapHash, expectedRevision],
      currentTime,
    )
    if (!verified) return sendJson(res, 401, { error: 'Invalid signature' })

    pruneSessions(currentTime)
    const activeSession = sessions.get(code)
    const isOwner = verified.fingerprint === record.ownerKeyFp
    const isActiveHost = Boolean(activeSession && activeSession.hostKeyFp === verified.fingerprint)
    if (!isOwner && !isActiveHost) {
      return sendJson(res, 403, { error: 'Only the room owner or active host can save map updates' })
    }

    if (expectedRevision !== null && expectedRevision !== record.revision) {
      return sendJson(res, 409, { error: 'Revision mismatch', currentRevision: record.revision })
    }

    const { zonesCount, furnitureCount } = extractMapCounts(body.mapData)
    const channels = sanitizeChannels(body.channels)
    const nextRecord = {
      ...record,
      name: sanitizeString(body.name, 160, record.name),
      description: typeof body.description === 'string' ? sanitizeString(body.description, 512, '') : record.description,
      color: sanitizeString(body.color, 64, record.color),
      zonesCount,
      furnitureCount,
      ...(channels !== undefined ? { channels } : {}),
      updatedAt: currentTime,
      mapUpdatedAt: currentTime,
      revision: record.revision + 1,
    }

    try {
      saveMapFile(code, body.mapData)
      rooms.set(code, nextRecord)
      saveIndex()
    } catch {
      return sendJson(res, 500, { error: 'Failed to save map update' })
    }

    sendJson(res, 200, { room: toPublicSummary(nextRecord, currentTime) })
  })

  // DELETE /published-rooms/:code — unpublish (owner only)
  router.delete('/:code', (req, res) => {
    const currentTime = now()
    const code = normalizeCode(req.params.code)
    if (!code) return sendJson(res, 400, { error: 'Invalid room code' })
    const record = rooms.get(code)
    if (!record) return sendJson(res, 404, { error: 'Published room not found' })

    const body = req.body
    const verified = verifyP256Auth(
      body?.auth,
      ['lira:published-room:v1', 'unpublish', code, body?.auth?.timestamp],
      currentTime,
    )
    if (!verified) return sendJson(res, 401, { error: 'Invalid signature' })
    if (verified.fingerprint !== record.ownerKeyFp) {
      return sendJson(res, 403, { error: 'Only the room owner can unpublish this room' })
    }

    rooms.delete(code)
    sessions.delete(code)
    deleteMapFile(code)
    try {
      saveIndex()
    } catch {
      return sendJson(res, 500, { error: 'Failed to update published rooms index' })
    }

    sendJson(res, 200, { ok: true, code })
  })

  return router
}

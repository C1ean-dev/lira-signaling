const MAX_MESSAGE_BYTES = 16 * 1024
const ROOM_TTL_MS = 20000

// The client signs its room announcement (type, timestamp and the room
// metadata below) and guests derive the host key fingerprint from that
// signature. The relay must therefore forward the signed fields exactly as
// received: rewriting the timestamp or lastHeartbeat, dropping the
// signature, or dropping a signed field such as isOfficial makes the
// announcement unverifiable and the room impossible to join from the Hub.
// Freshness is tracked separately with the server's own receipt time.
function metadata(input, now) {
  if (!input || typeof input !== 'object') return null
  const result = {}
  const required = { id: 128, code: 128, name: 160, hostId: 256, hostName: 160, color: 64 }
  for (const [key, limit] of Object.entries(required)) {
    const value = input[key]
    if (typeof value !== 'string' || !value.trim() || value.length > limit) return null
    result[key] = value
  }
  const optional = { description: 512, hostColor: 64, announcementId: 128 }
  for (const [key, limit] of Object.entries(optional)) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length > limit) return null
    result[key] = value
  }
  for (const key of ['playerCount', 'maxPlayers']) {
    if (!Number.isInteger(input[key]) || input[key] < 0 || input[key] > 10000) return null
    result[key] = input[key]
  }
  if (result.maxPlayers < 1 || result.playerCount > result.maxPlayers) return null
  if (input.zonesCount !== undefined) {
    if (!Number.isInteger(input.zonesCount) || input.zonesCount < 0 || input.zonesCount > 10000) return null
    result.zonesCount = input.zonesCount
  }
  if (input.isOfficial !== undefined) {
    if (typeof input.isOfficial !== 'boolean') return null
    result.isOfficial = input.isOfficial
  }
  for (const key of ['createdAt', 'lastHeartbeat']) {
    const value = input[key]
    if (value === undefined) {
      result[key] = now
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return null
    } else {
      result[key] = value
    }
  }
  return result
}

function signature(input) {
  if (input === undefined) return undefined
  if (!input || typeof input !== 'object') return null
  const { publicKey, value, avatarHash } = input
  if (typeof publicKey !== 'string' || !publicKey || publicKey.length > 512) return null
  if (typeof value !== 'string' || !value || value.length > 512) return null
  if (avatarHash !== undefined && (typeof avatarHash !== 'string' || !avatarHash || avatarHash.length > 128)) return null
  return { publicKey, value, ...(avatarHash !== undefined ? { avatarHash } : {}) }
}

export function createPublicRoomsHub(wss, { now = Date.now, pruneIntervalMs = 5000 } = {}) {
  const rooms = new Map()
  const clients = new Set()
  const send = (socket, message) => {
    if (socket.readyState !== 1) return
    try { socket.send(JSON.stringify(message)) } catch {}
  }
  const broadcast = message => clients.forEach(socket => send(socket, message))
  const remove = code => {
    rooms.delete(code)
    broadcast({ type: 'UNREGISTER_ROOM', roomId: code, timestamp: now() })
  }
  const prune = () => {
    for (const [code, entry] of rooms) if (now() - entry.receivedAt > ROOM_TTL_MS) remove(code)
  }
  wss.on('connection', socket => {
    clients.add(socket)
    send(socket, { type: 'READY', protocolVersion: 1 })
    socket.on('error', () => {})
    socket.on('message', data => {
      try {
        if (Buffer.byteLength(data) > MAX_MESSAGE_BYTES) return
        const message = JSON.parse(String(data))
        if (!message || typeof message !== 'object') return
        prune()
        if (message.type === 'QUERY_ROOMS') {
          // Replay the announcement exactly as the host signed it; the
          // heartbeat cadence keeps its timestamp inside the client's
          // freshness window.
          for (const { announcement } of rooms.values()) send(socket, announcement)
        } else if (message.type === 'ANNOUNCE_ROOM' || message.type === 'HEARTBEAT') {
          const room = metadata(message.roomInfo, now())
          if (!room) return
          const sig = signature(message.signature)
          if (sig === null) return
          if (sig && (typeof message.timestamp !== 'number' || !Number.isFinite(message.timestamp))) return
          const existing = rooms.get(room.code)
          if (existing && existing.owner !== socket) return
          // Each host connection advertises at most one room.
          for (const [code, entry] of rooms) if (entry.owner === socket && code !== room.code) remove(code)
          const announcement = {
            type: message.type,
            roomInfo: room,
            timestamp: sig ? message.timestamp : now(),
            ...(sig ? { signature: sig } : {}),
          }
          rooms.set(room.code, { owner: socket, room, announcement, receivedAt: now() })
          broadcast(announcement)
        } else if (message.type === 'UNREGISTER_ROOM') {
          if (rooms.get(message.roomId)?.owner !== socket) return
          const sig = signature(message.signature)
          if (sig === null) return
          rooms.delete(message.roomId)
          broadcast({
            type: 'UNREGISTER_ROOM',
            roomId: message.roomId,
            timestamp: sig && Number.isFinite(message.timestamp) ? message.timestamp : now(),
            ...(sig ? { signature: sig } : {}),
          })
        }
      } catch {}
    })
    socket.on('close', () => {
      clients.delete(socket)
      for (const [code, entry] of rooms) if (entry.owner === socket) remove(code)
    })
  })
  const timer = pruneIntervalMs > 0 ? setInterval(prune, pruneIntervalMs) : null
  timer?.unref()
  return { prune, close() { if (timer) clearInterval(timer); rooms.clear(); clients.clear() } }
}

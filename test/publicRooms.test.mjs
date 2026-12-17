import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createPublicRoomsHub, roomShortCode } from '../publicRooms.js'

class Socket extends EventEmitter {
  readyState = 1
  messages = []
  send(data) { this.messages.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.emit('close') }
  receive(data) { this.emit('message', typeof data === 'string' ? data : JSON.stringify(data)) }
}

const room = { id: 'room-TEST', code: 'TEST', name: 'Sala pública', hostId: 'peer-1', hostName: 'Ana', playerCount: 1, maxPlayers: 12, color: '#fff' }
function fixture(t) {
  let now = 100000
  const wss = new EventEmitter()
  const hub = createPublicRoomsHub(wss, { now: () => now, pruneIntervalMs: 0 })
  t.after(() => hub.close())
  const connect = () => { const socket = new Socket(); wss.emit('connection', socket); return socket }
  return { hub, connect, advance: ms => { now += ms } }
}

test('new clients receive protocol readiness and can query hosted rooms', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  assert.equal(viewer.messages[0].type, 'READY')
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  assert.equal(viewer.messages.at(-1).roomInfo.name, room.name)
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.equal(viewer.messages.length, 1)
  assert.equal(viewer.messages[0].roomInfo.code, 'TEST')
})

test('keeps only whitelisted small metadata and expires by server receipt time', t => {
  const { connect, advance, hub } = fixture(t)
  const host = connect()
  const viewer = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: { ...room, hostAvatar: { customSkinUrl: 'x'.repeat(10000) }, unexpected: 'ignored', lastHeartbeat: Number.MAX_SAFE_INTEGER } })
  const metadata = viewer.messages.at(-1).roomInfo
  assert.equal(metadata.hostAvatar, undefined)
  assert.equal(metadata.unexpected, undefined)
  // Signed fields are forwarded verbatim; a forged far-future heartbeat
  // cannot keep the room alive past the server-side TTL.
  assert.equal(metadata.lastHeartbeat, Number.MAX_SAFE_INTEGER)
  advance(20001)
  hub.prune()
  assert.equal(viewer.messages.at(-1).type, 'UNREGISTER_ROOM')
})

test('heartbeats keep rooms alive and update participant counts', t => {
  const { connect, advance, hub } = fixture(t)
  const host = connect()
  const viewer = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  advance(15000)
  host.receive({ type: 'HEARTBEAT', roomInfo: { ...room, playerCount: 4 } })
  advance(10000)
  hub.prune()
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.equal(viewer.messages[0].roomInfo.playerCount, 4)
})

test('accepts empty optional descriptions and recovers a room after an expired heartbeat', t => {
  const { connect, advance, hub } = fixture(t)
  const host = connect()
  const viewer = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: { ...room, description: '' } })
  assert.equal(viewer.messages.at(-1).roomInfo.code, 'TEST')
  advance(21000)
  hub.prune()
  host.receive({ type: 'HEARTBEAT', roomInfo: { ...room, description: '' } })
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.equal(viewer.messages[0].roomInfo.code, 'TEST')
})

test('another connection cannot replace, refresh or remove an owned room', t => {
  const { connect } = fixture(t)
  const host = connect()
  const other = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  other.receive({ type: 'ANNOUNCE_ROOM', roomInfo: { ...room, name: 'forged' } })
  other.receive({ type: 'HEARTBEAT', roomInfo: { ...room, playerCount: 999 } })
  other.receive({ type: 'UNREGISTER_ROOM', roomId: 'TEST' })
  other.messages.length = 0
  other.receive({ type: 'QUERY_ROOMS' })
  assert.equal(other.messages.length, 1)
  assert.equal(other.messages[0].roomInfo.name, room.name)
  assert.equal(other.messages[0].roomInfo.playerCount, 1)
})

test('removes rooms on explicit removal and on connection close', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  host.receive({ type: 'UNREGISTER_ROOM', roomId: 'TEST' })
  assert.equal(viewer.messages.at(-1).roomId, 'TEST')
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  host.close()
  assert.equal(viewer.messages.at(-1).type, 'UNREGISTER_ROOM')
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.deepEqual(viewer.messages, [])
})

test('handles invalid JSON and invalid room metadata without breaking future messages', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  for (const message of ['{bad', 'null', { type: 'ANNOUNCE_ROOM', roomInfo: {} }, { type: 'ANNOUNCE_ROOM', roomInfo: { ...room, name: 'x'.repeat(2000) } }]) host.receive(message)
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.deepEqual(viewer.messages, [])
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room })
  assert.equal(viewer.messages.at(-1).roomInfo.code, 'TEST')
})

const signedRoom = {
  ...room, description: '', hostColor: '#123456', zonesCount: 2, isOfficial: false,
  announcementId: 'ann-1', createdAt: 99000, lastHeartbeat: 100500,
}
const fakeSignature = { publicKey: 'pubkey', value: 'sigvalue', avatarHash: 'a'.repeat(64) }

test('forwards signed announcements verbatim in broadcast and query replay', t => {
  const { connect, advance } = fixture(t)
  const host = connect()
  const viewer = connect()
  const announcement = { type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, timestamp: 100500, signature: fakeSignature }
  host.receive(announcement)
  assert.deepEqual(viewer.messages.at(-1), announcement)
  advance(4000)
  const heartbeat = { type: 'HEARTBEAT', roomInfo: { ...signedRoom, playerCount: 3, lastHeartbeat: 104500 }, timestamp: 104500, signature: fakeSignature }
  host.receive(heartbeat)
  assert.deepEqual(viewer.messages.at(-1), heartbeat)
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.deepEqual(viewer.messages, [heartbeat])
})

test('relayed announcement still verifies against the host signature', async t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const b64url = bytes => Buffer.from(bytes).toString('base64url')
  const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  // Same signed bytes the Lira client builds in publicRoomMetadata.ts.
  const signedBytes = event => new TextEncoder().encode(JSON.stringify([
    'lira:room-announcement:v1', event.type, event.timestamp, event.roomId ?? null,
    event.roomInfo ? {
      id: event.roomInfo.id, code: event.roomInfo.code, name: event.roomInfo.name,
      description: event.roomInfo.description, hostId: event.roomInfo.hostId,
      hostName: event.roomInfo.hostName, hostColor: event.roomInfo.hostColor,
      playerCount: event.roomInfo.playerCount, maxPlayers: event.roomInfo.maxPlayers,
      color: event.roomInfo.color, createdAt: event.roomInfo.createdAt,
      lastHeartbeat: event.roomInfo.lastHeartbeat, zonesCount: event.roomInfo.zonesCount,
      isOfficial: event.roomInfo.isOfficial, announcementId: event.roomInfo.announcementId,
    } : null,
    event.signature?.avatarHash ?? null,
  ]))
  const announcement = { type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, timestamp: 100500 }
  const value = b64url(new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
    signedBytes({ ...announcement, signature: fakeSignature }))))
  host.receive({ ...announcement, signature: { publicKey, value, avatarHash: fakeSignature.avatarHash } })
  const relayed = viewer.messages.at(-1)
  assert.equal(relayed.signature.publicKey, publicKey)
  const imported = await crypto.subtle.importKey(
    'raw', Buffer.from(relayed.signature.publicKey, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])
  assert.equal(await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, imported,
    Buffer.from(relayed.signature.value, 'base64url'), signedBytes(relayed)), true)
})

test('rejects malformed signatures instead of listing an unjoinable room', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  for (const signature of [{}, { publicKey: 'x' }, { publicKey: 'x', value: 42 }, 'sig', { publicKey: 'x'.repeat(600), value: 'y' }]) {
    host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, timestamp: 100500, signature })
  }
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, signature: fakeSignature })
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.deepEqual(viewer.messages, [])
})

test('forwards the signed unregister from the room owner', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, timestamp: 100500, signature: fakeSignature })
  const unregister = { type: 'UNREGISTER_ROOM', roomId: 'TEST', timestamp: 101000, signature: fakeSignature }
  host.receive(unregister)
  assert.deepEqual(viewer.messages.at(-1), unregister)
  viewer.messages.length = 0
  viewer.receive({ type: 'QUERY_ROOMS' })
  assert.deepEqual(viewer.messages, [])
})

test('short code follows the shared contract formula', () => {
  // First 10 chars of base64url(SHA-256("lira:room-short-link:v1:" + CODE)).
  assert.equal(roomShortCode('TEST'), 'ZJIgUqGI-W')
  assert.equal(roomShortCode('ROOM-C3093A74-0C45-44F5-813F-55ACCF41BACA'), 'YG1dJdSvQA')
  assert.equal(roomShortCode('test'), roomShortCode('TEST'))
})

test('resolves the short code of an active signed room only', t => {
  const { hub, connect, advance } = fixture(t)
  const host = connect()
  assert.equal(hub.resolveShortCode('ZJIgUqGI-W'), null)
  // Unsigned announcements are listed in the Hub but not joinable, so the
  // short link must not resolve them either.
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room, timestamp: 100000 })
  assert.equal(hub.resolveShortCode('ZJIgUqGI-W'), null)
  host.receive({ type: 'HEARTBEAT', roomInfo: signedRoom, timestamp: 100500, signature: fakeSignature })
  assert.deepEqual(hub.resolveShortCode('ZJIgUqGI-W'), { code: 'TEST' })
  advance(20001)
  assert.equal(hub.resolveShortCode('ZJIgUqGI-W'), null, 'expired rooms do not resolve')
})

test('closed rooms and malformed short codes do not resolve', t => {
  const { hub, connect } = fixture(t)
  const host = connect()
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: signedRoom, timestamp: 100500, signature: fakeSignature })
  assert.deepEqual(hub.resolveShortCode(roomShortCode('TEST')), { code: 'TEST' })
  host.receive({ type: 'UNREGISTER_ROOM', roomId: 'TEST', timestamp: 101000, signature: fakeSignature })
  assert.equal(hub.resolveShortCode('ZJIgUqGI-W'), null)
  for (const bad of ['', 'curto', 'ZJIgUqGI-WX', 'ZJIgUqGI*W', null, undefined, 42]) {
    assert.equal(hub.resolveShortCode(bad), null)
  }
})

test('forwards a bounded space picture and its separate signature in live discovery', t => {
  const { connect } = fixture(t)
  const host = connect()
  const viewer = connect()
  const picture = 'data:image/webp;base64,' + 'a'.repeat(20000)
  const signature = { publicKey: 'publicKey', value: 'value', pictureValue: 'a'.repeat(86) }
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: { ...room, picture }, timestamp: 100000, signature })
  assert.equal(viewer.messages.at(-1).roomInfo.picture, picture)
  assert.equal(viewer.messages.at(-1).signature.pictureValue, signature.pictureValue)
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: { ...room, picture: 'data:image/svg+xml;base64,YWJj' }, timestamp: 100000, signature })
  assert.equal(viewer.messages.at(-1).roomInfo.picture, picture)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { once } from 'node:events'
import express from 'express'
import { createPublicRoomsHub, createRoomShortLinkHandler } from '../publicRooms.js'

class Socket extends EventEmitter {
  readyState = 1
  messages = []
  send(data) { this.messages.push(JSON.parse(data)) }
  receive(data) { this.emit('message', JSON.stringify(data)) }
}

const room = { id: 'room-TEST', code: 'TEST', name: 'Sala pública', hostId: 'peer-1', hostName: 'Ana', playerCount: 1, maxPlayers: 12, color: '#fff' }
const signature = { publicKey: 'pubkey', value: 'sigvalue' }
// Contract vector: short code of room TEST.
const SHORT = 'ZJIgUqGI-W'

async function fixture(t, hub) {
  const app = express()
  app.get('/r/:shortCode', createRoomShortLinkHandler(hub))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}

test('short link redirects to the join page and answers JSON for the app', async t => {
  let now = 100000
  const wss = new EventEmitter()
  const hub = createPublicRoomsHub(wss, { now: () => now, pruneIntervalMs: 0 })
  t.after(() => hub.close())
  const origin = await fixture(t, hub)
  const host = new Socket()
  wss.emit('connection', host)

  const missing = await fetch(`${origin}/r/${SHORT}`, { redirect: 'manual' })
  assert.equal(missing.status, 302)
  assert.equal(missing.headers.get('location'), '/join#expired=1')
  assert.equal(missing.headers.get('cache-control'), 'no-store')
  const missingJson = await fetch(`${origin}/r/${SHORT}?format=json`)
  assert.equal(missingJson.status, 404)
  assert.match((await missingJson.json()).error, /não encontrado ou expirado/)

  // Unsigned room: still not resolvable.
  host.receive({ type: 'ANNOUNCE_ROOM', roomInfo: room, timestamp: now })
  assert.equal((await fetch(`${origin}/r/${SHORT}?format=json`)).status, 404)

  host.receive({ type: 'HEARTBEAT', roomInfo: room, timestamp: now, signature })
  const redirect = await fetch(`${origin}/r/${SHORT}`, { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), '/join#invite=TEST')
  assert.equal(redirect.headers.get('cache-control'), 'no-store')
  const json = await fetch(`${origin}/r/${SHORT}?format=json`)
  assert.equal(json.status, 200)
  assert.equal(json.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await json.json(), { code: 'TEST' })

  now += 20001
  assert.equal((await fetch(`${origin}/r/${SHORT}?format=json`)).status, 404, 'expired room does not resolve')
  const expired = await fetch(`${origin}/r/${SHORT}`, { redirect: 'manual' })
  assert.equal(expired.headers.get('location'), '/join#expired=1')
})

test('malformed short codes are 404 and prefix collisions are 409', async t => {
  const origin = await fixture(t, { resolveShortCode: () => 'collision' })
  for (const bad of ['curto', 'ZJIgUqGI-WX', 'abc*def123']) {
    const response = await fetch(`${origin}/r/${encodeURIComponent(bad)}?format=json`)
    assert.equal(response.status, 404, bad)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  const collision = await fetch(`${origin}/r/${SHORT}?format=json`)
  assert.equal(collision.status, 409)
  assert.match((await collision.json()).error, /ambíguo/)
  assert.equal((await fetch(`${origin}/r/${SHORT}`, { redirect: 'manual' })).status, 409)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

test('serves room discovery and existing PeerJS signaling on the same port', { timeout: 20000 }, async t => {
  const publishedRoomsDir = mkdtempSync(join(tmpdir(), 'lira-server-rooms-'))
  t.after(() => rmSync(publishedRoomsDir, { recursive: true, force: true }))
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url),
    env: {
      ...process.env,
      LIRA_UPDATE_CACHE_DISABLED: '1',
      LIRA_PUBLISHED_ROOMS_DIR: publishedRoomsDir,
      CLOUDFLARE_TURN_KEY_ID: '',
      CLOUDFLARE_TURN_API_TOKEN: '',
      METERED_APP_NAME: '',
      METERED_SECRET_KEY: '',
      METERED_API_KEY: '',
      SUPABASE_URL: '',
      SUPABASE_PUBLISHABLE_KEY: '',
      SUPABASE_SECRET_KEY: '',
      SUPABASE_SERVICE_ROLE_KEY: '',
      PORT: '0',
    },
    windowsHide: true,
  })
  const sockets = []
  t.after(async () => {
    sockets.forEach(socket => socket.terminate())
    if (child.exitCode === null) { child.kill(); await once(child, 'exit') }
  })
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const port = await new Promise((resolve, reject) => {
    let output = ''
    child.stdout.on('data', data => {
      output += data
      const match = /ativo na porta (\d+)/.exec(output)
      if (match) resolve(Number(match[1]))
    })
    child.once('exit', code => reject(new Error(`Server exited (${code}): ${stderr}`)))
    child.once('error', reject)
  })
  const open = async path => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    sockets.push(socket)
    const first = once(socket, 'message')
    await once(socket, 'open')
    return { socket, first: JSON.parse(String((await first)[0])) }
  }
  const discovery = await open('/rooms')
  assert.equal(discovery.first.type, 'READY')
  const peer = await open('/peerjs?key=peerjs&id=test-peer&token=test-token')
  assert.equal(peer.first.type, 'OPEN')
  const http = await fetch(`http://127.0.0.1:${port}/`)
  assert.equal(http.status, 200)
  const joinPage = await fetch(`http://127.0.0.1:${port}/join`)
  assert.equal(joinPage.status, 200, 'the separate invitation endpoint must coexist with PeerJS and discovery')
  assert.match(await joinPage.text(), /Abrir no Lira/)
  const health = await fetch(`http://127.0.0.1:${port}/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true })
  const catalog = await fetch(`http://127.0.0.1:${port}/p2p/catalog/v1`)
  assert.equal(catalog.status, 200, 'the deployed server must expose the native catalog, not return 404')
  assert.equal((await catalog.json()).version, 1)
  const privateData = await fetch(`http://127.0.0.1:${port}/p2p/catalog/v1`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, nodes: [], sources: [], roomSecret: 'must-not-be-published' }),
  })
  assert.equal(privateData.status, 400)
  const turn = await fetch(`http://127.0.0.1:${port}/turn/credentials`)
  assert.equal(turn.status, 503)
  assert.equal(turn.headers.get('cache-control'), 'no-store')
  const preflight = await fetch(`http://127.0.0.1:${port}/turn/credentials`, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  const meteredTurn = await fetch(`http://127.0.0.1:${port}/turn/metered-credentials`)
  assert.equal(meteredTurn.status, 503)
  assert.equal(meteredTurn.headers.get('cache-control'), 'no-store')
  const meteredPreflight = await fetch(`http://127.0.0.1:${port}/turn/metered-credentials`, { method: 'OPTIONS' })
  assert.equal(meteredPreflight.status, 204)
  const accountStatus = await fetch(`http://127.0.0.1:${port}/account/status`)
  assert.equal(accountStatus.status, 200)
  assert.deepEqual(await accountStatus.json(), { available: false })
  const accountPreflight = await fetch(`http://127.0.0.1:${port}/account/auth/v1/token`, { method: 'OPTIONS' })
  assert.equal(accountPreflight.status, 204)
  const accountToken = await fetch(`http://127.0.0.1:${port}/account/auth/v1/token`, { method: 'POST' })
  assert.equal(accountToken.status, 503)
  assert.equal(accountToken.headers.get('cache-control'), 'no-store')
  const publishedRooms = await fetch(`http://127.0.0.1:${port}/published-rooms`)
  assert.equal(publishedRooms.status, 200)
  assert.deepEqual(await publishedRooms.json(), { rooms: [] })
  const publishedPreflight = await fetch(`http://127.0.0.1:${port}/published-rooms`, { method: 'OPTIONS' })
  assert.equal(publishedPreflight.status, 204)
  const response = once(discovery.socket, 'message')
  discovery.socket.send(JSON.stringify({ type: 'ANNOUNCE_ROOM', roomInfo: {
    id: 'test', code: 'TEST', name: 'Public room', hostId: 'test-peer', hostName: 'Ana', playerCount: 1, maxPlayers: 12, color: '#fff',
  } }))
  assert.equal(JSON.parse(String((await response)[0])).type, 'ANNOUNCE_ROOM')
  // Short public-room links resolve only signed announcements and must not
  // be captured by the PeerJS mount at '/'.
  const shortMissing = await fetch(`http://127.0.0.1:${port}/r/ZJIgUqGI-W?format=json`)
  assert.equal(shortMissing.status, 404, 'unsigned room must not resolve')
  const heartbeat = once(discovery.socket, 'message')
  discovery.socket.send(JSON.stringify({ type: 'HEARTBEAT', timestamp: Date.now(),
    signature: { publicKey: 'pubkey', value: 'sigvalue' },
    roomInfo: { id: 'test', code: 'TEST', name: 'Public room', hostId: 'test-peer', hostName: 'Ana', playerCount: 1, maxPlayers: 12, color: '#fff' } }))
  assert.equal(JSON.parse(String((await heartbeat)[0])).type, 'HEARTBEAT')
  const shortJson = await fetch(`http://127.0.0.1:${port}/r/ZJIgUqGI-W?format=json`)
  assert.equal(shortJson.status, 200)
  assert.equal(shortJson.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await shortJson.json(), { code: 'TEST' })
  const shortRedirect = await fetch(`http://127.0.0.1:${port}/r/ZJIgUqGI-W`, { redirect: 'manual' })
  assert.equal(shortRedirect.status, 302)
  assert.equal(shortRedirect.headers.get('location'), '/join#invite=TEST')
  const shortExpired = await fetch(`http://127.0.0.1:${port}/r/AAAAAAAAAA`, { redirect: 'manual' })
  assert.equal(shortExpired.status, 302)
  assert.equal(shortExpired.headers.get('location'), '/join#expired=1')
})

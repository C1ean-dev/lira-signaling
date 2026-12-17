import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webcrypto, createHash } from 'node:crypto'
import express from 'express'
import { createPublishedRoomsHandler, PUBLISHED_ROOMS_PATH } from '../publishedRooms.mjs'

const { subtle } = webcrypto

function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

async function createIdentity() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const raw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
  const publicKey = toBase64Url(raw)
  const fingerprint = createHash('sha256').update(raw).digest('hex')
  const sign = async (payload) => {
    const data = new TextEncoder().encode(JSON.stringify(payload))
    const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data))
    return toBase64Url(sig)
  }
  return { publicKey, fingerprint, sign }
}

function hashMap(mapData) {
  return createHash('sha256').update(JSON.stringify(mapData)).digest('hex')
}

const sampleMap = {
  id: 'map-vila',
  name: 'Vila Friends',
  width: 40,
  height: 30,
  spawnPoint: { x: 10, y: 12 },
  furniture: [{ id: 'f1', defId: 'desk', x: 5, y: 5 }],
  zones: [{ id: 'z1', name: 'Sala 1', color: '#4c6ef5', x: 2, y: 2, width: 6, height: 6 }],
}

async function startFixture(t, { dir, now } = {}) {
  const storageDir = dir ?? mkdtempSync(join(tmpdir(), 'lira-published-rooms-'))
  if (!dir) t.after(() => rmSync(storageDir, { recursive: true, force: true }))
  let clock = 1_700_000_000_000
  const getNow = now ?? (() => clock)
  const app = express()
  const handler = createPublishedRoomsHandler({
    env: { LIRA_PUBLISHED_ROOMS_DIR: storageDir },
    now: getNow,
  })
  app.use(PUBLISHED_ROOMS_PATH, handler)
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}${PUBLISHED_ROOMS_PATH}`
  return {
    baseUrl,
    storageDir,
    advance: (ms) => { clock += ms },
    now: getNow,
  }
}

async function signPublish(identity, { code, name, description = '', color = '#4c6ef5', maxPlayers = 25, mapData, timestamp, picture }) {
  const mapHash = hashMap(mapData)
  const signature = await identity.sign([
    'lira:published-room:v1', 'publish', code, timestamp, mapHash, name, description, color, maxPlayers, ...(picture !== undefined ? [picture] : []),
  ])
  return { publicKey: identity.publicKey, timestamp, signature }
}

async function signMapUpdate(identity, { code, mapData, expectedRevision = null, timestamp, picture }) {
  const mapHash = hashMap(mapData)
  const signature = await identity.sign([
    'lira:published-room:v1', 'update-map', code, timestamp, mapHash, expectedRevision, ...(picture !== undefined ? [picture] : []),
  ])
  return { publicKey: identity.publicKey, timestamp, signature }
}

async function signSessionClaim(identity, { code, hostId, hostName, playerCount, timestamp }) {
  const signature = await identity.sign([
    'lira:published-room:v1', 'session-claim', code, timestamp, hostId, hostName, playerCount,
  ])
  return { publicKey: identity.publicKey, timestamp, signature }
}

async function signSessionRelease(identity, { code, hostId, timestamp }) {
  const signature = await identity.sign([
    'lira:published-room:v1', 'session-release', code, timestamp, hostId,
  ])
  return { publicKey: identity.publicKey, timestamp, signature }
}

async function signUnpublish(identity, { code, timestamp }) {
  const signature = await identity.sign([
    'lira:published-room:v1', 'unpublish', code, timestamp,
  ])
  return { publicKey: identity.publicKey, timestamp, signature }
}

test('publishes a room to disk, lists it with 0 online, and persists across server restarts', async t => {
  const storageDir = mkdtempSync(join(tmpdir(), 'lira-published-persist-'))
  t.after(() => rmSync(storageDir, { recursive: true, force: true }))
  let clock = 1_700_000_000_000
  const owner = await createIdentity()

  const first = await startFixture(t, { dir: storageDir, now: () => clock })
  const publishRes = await fetch(first.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'VILA-2026',
      name: 'Vila Friends',
      description: 'Espaço compartilhado',
      color: '#4c6ef5',
      maxPlayers: 25,
      ownerName: 'Ana',
      ownerColor: '#20c997',
      mapData: sampleMap,
      auth: await signPublish(owner, {
        code: 'VILA-2026',
        name: 'Vila Friends',
        description: 'Espaço compartilhado',
        color: '#4c6ef5',
        maxPlayers: 25,
        mapData: sampleMap,
        timestamp: clock,
      }),
    }),
  })
  assert.equal(publishRes.status, 201)
  assert.equal(publishRes.headers.get('cache-control'), 'no-store')
  assert.equal(publishRes.headers.get('access-control-allow-origin'), '*')
  const created = await publishRes.json()
  assert.equal(created.room.code, 'VILA-2026')
  assert.equal(created.room.playerCount, 0)
  assert.equal(created.room.isServerPublished, true)
  assert.equal(created.room.ownerKeyFp, owner.fingerprint)
  assert.equal(created.room.revision, 1)
  assert.equal(existsSync(join(storageDir, 'index.json')), true)
  assert.equal(existsSync(join(storageDir, 'maps', 'VILA-2026.json.gz')), true)

  // Restart a fresh handler pointing to the same disk directory.
  const second = await startFixture(t, { dir: storageDir, now: () => clock })
  const listRes = await fetch(second.baseUrl)
  assert.equal(listRes.status, 200)
  const listed = await listRes.json()
  assert.equal(listed.rooms.length, 1)
  assert.equal(listed.rooms[0].code, 'VILA-2026')
  assert.equal(listed.rooms[0].playerCount, 0)
  assert.equal(listed.rooms[0].mapData, undefined)

  const detailRes = await fetch(`${second.baseUrl}/VILA-2026`)
  assert.equal(detailRes.status, 200)
  const detail = await detailRes.json()
  assert.deepEqual(detail.mapData, sampleMap)
  assert.equal(detail.room.zonesCount, 1)
  assert.equal(detail.room.furnitureCount, 1)
})

test('rejects invalid signatures, path traversal codes, and conflicting code ownership', async t => {
  const fx = await startFixture(t)
  const owner = await createIdentity()
  const intruder = await createIdentity()

  const badCodeRes = await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: '../etc',
      name: 'Bad',
      mapData: sampleMap,
      auth: await signPublish(owner, { code: '../etc', name: 'Bad', mapData: sampleMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(badCodeRes.status, 400)

  const badSigRes = await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'ROOM-1',
      name: 'Sala 1',
      mapData: sampleMap,
      auth: {
        ...(await signPublish(owner, { code: 'ROOM-1', name: 'Tampered', mapData: sampleMap, timestamp: fx.now() })),
      },
    }),
  })
  assert.equal(badSigRes.status, 401)

  const okRes = await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'ROOM-1',
      name: 'Sala 1',
      mapData: sampleMap,
      ownerName: 'Ana',
      auth: await signPublish(owner, { code: 'ROOM-1', name: 'Sala 1', mapData: sampleMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(okRes.status, 201)

  const conflictRes = await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'ROOM-1',
      name: 'Hijacked',
      mapData: sampleMap,
      ownerName: 'Eve',
      auth: await signPublish(intruder, { code: 'ROOM-1', name: 'Hijacked', mapData: sampleMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(conflictRes.status, 409)
})

test('coordinates first-entrant host claim, guest join, heartbeat, release, and TTL expiry', async t => {
  const fx = await startFixture(t)
  const owner = await createIdentity()
  const alice = await createIdentity()
  const bob = await createIdentity()

  await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'SHARED-1',
      name: 'Escritório',
      ownerName: 'Owner',
      mapData: sampleMap,
      auth: await signPublish(owner, { code: 'SHARED-1', name: 'Escritório', mapData: sampleMap, timestamp: fx.now() }),
    }),
  })

  // Alice enters empty room -> becomes host and receives saved map.
  const aliceClaim = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-aaaa',
      hostName: 'Alice',
      hostColor: '#ff0000',
      playerCount: 1,
      auth: await signSessionClaim(alice, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-aaaa', hostName: 'Alice', playerCount: 1, timestamp: fx.now(),
      }),
    }),
  })
  assert.equal(aliceClaim.status, 200)
  const aliceBody = await aliceClaim.json()
  assert.equal(aliceBody.role, 'host')
  assert.deepEqual(aliceBody.mapData, sampleMap)
  assert.equal(aliceBody.room.playerCount, 1)
  assert.equal(aliceBody.room.hostId, 'lira-SHARED-1-host-aaaa')
  assert.equal(aliceBody.room.hostKeyFp, alice.fingerprint)

  // Bob enters while Alice is active -> receives guest role pointing to Alice.
  const bobClaim = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-bbbb',
      hostName: 'Bob',
      hostColor: '#00ff00',
      playerCount: 1,
      auth: await signSessionClaim(bob, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-bbbb', hostName: 'Bob', playerCount: 1, timestamp: fx.now(),
      }),
    }),
  })
  assert.equal(bobClaim.status, 200)
  const bobBody = await bobClaim.json()
  assert.equal(bobBody.role, 'guest')
  assert.equal(bobBody.hostId, 'lira-SHARED-1-host-aaaa')
  assert.equal(bobBody.hostKeyFp, alice.fingerprint)

  // Alice heartbeats with playerCount 2.
  fx.advance(10_000)
  const hb = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-aaaa',
      hostName: 'Alice',
      hostColor: '#ff0000',
      playerCount: 2,
      includeMap: false,
      auth: await signSessionClaim(alice, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-aaaa', hostName: 'Alice', playerCount: 2, timestamp: fx.now(),
      }),
    }),
  })
  assert.equal(hb.status, 200)
  const hbBody = await hb.json()
  assert.equal(hbBody.role, 'host')
  assert.equal(hbBody.mapData, undefined)
  assert.equal(hbBody.room.playerCount, 2)

  // Alice leaves and releases session -> room drops immediately to 0 online.
  const release = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-aaaa',
      auth: await signSessionRelease(alice, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-aaaa', timestamp: fx.now(),
      }),
    }),
  })
  assert.equal(release.status, 200)
  const listAfterRelease = await (await fetch(fx.baseUrl)).json()
  assert.equal(listAfterRelease.rooms[0].playerCount, 0)
  assert.equal(listAfterRelease.rooms[0].hostId, '')

  // Now Bob claims and becomes host.
  const bobHost = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-bbbb',
      hostName: 'Bob',
      playerCount: 1,
      auth: await signSessionClaim(bob, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-bbbb', hostName: 'Bob', playerCount: 1, timestamp: fx.now(),
      }),
    }),
  })
  assert.equal((await bobHost.json()).role, 'host')

  // After TTL expires without heartbeat, Alice can claim host again.
  fx.advance(30_000)
  const aliceAgain = await fetch(`${fx.baseUrl}/SHARED-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-SHARED-1-host-cccc',
      hostName: 'Alice',
      playerCount: 1,
      auth: await signSessionClaim(alice, {
        code: 'SHARED-1', hostId: 'lira-SHARED-1-host-cccc', hostName: 'Alice', playerCount: 1, timestamp: fx.now(),
      }),
    }),
  })
  assert.equal((await aliceAgain.json()).role, 'host')
})

test('allows owner or active host to persist map edits, rejects outsiders, and restricts unpublish to owner', async t => {
  const fx = await startFixture(t)
  const owner = await createIdentity()
  const activeHost = await createIdentity()
  const outsider = await createIdentity()

  await fetch(fx.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'EDIT-1',
      name: 'Mapa Vivo',
      ownerName: 'Owner',
      mapData: sampleMap,
      auth: await signPublish(owner, { code: 'EDIT-1', name: 'Mapa Vivo', mapData: sampleMap, timestamp: fx.now() }),
    }),
  })

  // Active host claims the room.
  await fetch(`${fx.baseUrl}/EDIT-1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hostId: 'lira-EDIT-1-host-1111',
      hostName: 'Host2',
      playerCount: 1,
      auth: await signSessionClaim(activeHost, {
        code: 'EDIT-1', hostId: 'lira-EDIT-1-host-1111', hostName: 'Host2', playerCount: 1, timestamp: fx.now(),
      }),
    }),
  })

  // Outsider cannot update map.
  const outsiderMap = { ...sampleMap, furniture: [...sampleMap.furniture, { id: 'f2', defId: 'chair', x: 6, y: 6 }] }
  const outsiderRes = await fetch(`${fx.baseUrl}/EDIT-1/map`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapData: outsiderMap,
      auth: await signMapUpdate(outsider, { code: 'EDIT-1', mapData: outsiderMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(outsiderRes.status, 403)

  // Active host CAN persist map edits.
  const hostRes = await fetch(`${fx.baseUrl}/EDIT-1/map`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapData: outsiderMap,
      auth: await signMapUpdate(activeHost, { code: 'EDIT-1', mapData: outsiderMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(hostRes.status, 200)
  const hostUpdated = await hostRes.json()
  assert.equal(hostUpdated.room.revision, 2)
  assert.equal(hostUpdated.room.furnitureCount, 2)

  // Owner CAN also persist map edits even when someone else is hosting.
  const ownerMap = { ...outsiderMap, furniture: [...outsiderMap.furniture, { id: 'f3', defId: 'lamp', x: 7, y: 7 }] }
  const ownerRes = await fetch(`${fx.baseUrl}/EDIT-1/map`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapData: ownerMap,
      auth: await signMapUpdate(owner, { code: 'EDIT-1', mapData: ownerMap, timestamp: fx.now() }),
    }),
  })
  assert.equal(ownerRes.status, 200)
  assert.equal((await ownerRes.json()).room.revision, 3)

  // Active host CANNOT unpublish owner's room.
  const hostDeleteRes = await fetch(`${fx.baseUrl}/EDIT-1`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      auth: await signUnpublish(activeHost, { code: 'EDIT-1', timestamp: fx.now() }),
    }),
  })
  assert.equal(hostDeleteRes.status, 403)

  // Owner CAN unpublish -> removed from disk & list.
  const ownerDeleteRes = await fetch(`${fx.baseUrl}/EDIT-1`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      auth: await signUnpublish(owner, { code: 'EDIT-1', timestamp: fx.now() }),
    }),
  })
  assert.equal(ownerDeleteRes.status, 200)
  assert.equal((await fetch(`${fx.baseUrl}/EDIT-1`)).status, 404)
  assert.equal((await (await fetch(fx.baseUrl)).json()).rooms.length, 0)
})

test('handles CORS preflight cleanly', async t => {
  const fx = await startFixture(t)
  const preflight = await fetch(fx.baseUrl, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /DELETE/)
})

function createMockSupabaseFetch() {
  const rows = new Map()
  const requests = []

  const fetcher = async (inputUrl, init = {}) => {
    const url = new URL(String(inputUrl))
    const method = (init.method || 'GET').toUpperCase()
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
    )
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, pathname: url.pathname, search: url.search, headers, body })

    const codeFilter = url.searchParams.get('code')
    const revFilter = url.searchParams.get('revision')
    const selectParam = url.searchParams.get('select') || '*'
    const eqCode = codeFilter?.startsWith('eq.') ? codeFilter.slice(3) : null
    const eqRev = revFilter?.startsWith('eq.') ? Number(revFilter.slice(3)) : null

    const project = (row) => {
      if (selectParam === '*') return { ...row }
      const cols = selectParam.split(',').map((c) => c.trim()).filter(Boolean)
      const out = {}
      for (const col of cols) {
        if (col in row) out[col] = row[col]
      }
      return out
    }

    if (method === 'GET') {
      const matched = eqCode
        ? (rows.has(eqCode) ? [rows.get(eqCode)] : [])
        : Array.from(rows.values()).sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
      return new Response(JSON.stringify(matched.map(project)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (method === 'POST') {
      rows.set(body.code, { ...body })
      return new Response('', { status: 201 })
    }

    if (method === 'PATCH') {
      const current = eqCode ? rows.get(eqCode) : null
      if (!current || (eqRev !== null && Number(current.revision) !== eqRev)) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const next = { ...current, ...body }
      rows.set(eqCode, next)
      return new Response(JSON.stringify([project(next)]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (method === 'DELETE') {
      if (eqCode) rows.delete(eqCode)
      return new Response(null, { status: 204 })
    }

    return new Response('Method Not Allowed', { status: 405 })
  }

  return { fetcher, rows, requests }
}

async function startSupabaseFixture(t, { secretKey = 'sb_secret_test_key_123', mockSupabase, now, cacheTtlMs = 2000 } = {}) {
  const mock = mockSupabase ?? createMockSupabaseFetch()
  let clock = 1_700_000_000_000
  const getNow = now ?? (() => clock)
  const app = express()
  const handler = createPublishedRoomsHandler({
    env: {
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SECRET_KEY: secretKey,
    },
    now: getNow,
    fetch: mock.fetcher,
    cacheTtlMs,
  })
  assert.equal(handler.storageBackend, 'supabase')
  app.use(PUBLISHED_ROOMS_PATH, handler)
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}${PUBLISHED_ROOMS_PATH}`
  return {
    baseUrl,
    mock,
    advance: (ms) => { clock += ms },
    now: getNow,
  }
}

test('persists published rooms in Supabase across restarts using apikey only for sb_secret_ keys', async t => {
  const mock = createMockSupabaseFetch()
  let clock = 1_700_000_000_000
  const owner = await createIdentity()

  const first = await startSupabaseFixture(t, { mockSupabase: mock, now: () => clock })
  const publishRes = await fetch(first.baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'SUPA-01',
      name: 'Sala Supabase',
      description: 'Persistida no banco',
      color: '#4c6ef5',
      maxPlayers: 25,
      ownerName: 'Ana',
      mapData: sampleMap,
      auth: await signPublish(owner, {
        code: 'SUPA-01',
        name: 'Sala Supabase',
        description: 'Persistida no banco',
        color: '#4c6ef5',
        maxPlayers: 25,
        mapData: sampleMap,
        timestamp: clock,
      }),
    }),
  })
  assert.equal(publishRes.status, 201)
  const created = await publishRes.json()
  assert.equal(created.room.code, 'SUPA-01')
  assert.equal(created.room.revision, 1)
  assert.equal(mock.rows.has('SUPA-01'), true)
  assert.equal(typeof mock.rows.get('SUPA-01').map_data_gzip, 'string')

  // Verify sb_secret_ key is sent in apikey header and NEVER in Authorization Bearer.
  assert.ok(mock.requests.length > 0)
  for (const req of mock.requests) {
    assert.equal(req.headers.apikey, 'sb_secret_test_key_123')
    assert.equal(req.headers.authorization, undefined)
  }

  // Fresh handler simulating container redeploy reads the persisted room from Supabase.
  const second = await startSupabaseFixture(t, { mockSupabase: mock, now: () => clock })
  const listRes = await fetch(second.baseUrl)
  assert.equal(listRes.status, 200)
  const listed = await listRes.json()
  assert.equal(listed.rooms.length, 1)
  assert.equal(listed.rooms[0].code, 'SUPA-01')
  assert.equal(listed.rooms[0].mapData, undefined)

  // Metadata list query must not request map_data_gzip.
  const listReq = mock.requests.find(r => r.method === 'GET' && !r.search.includes('code=eq.'))
  assert.ok(listReq)
  assert.equal(listReq.search.includes('map_data_gzip'), false)

  // Detail endpoint returns decompressed mapData.
  const detailRes = await fetch(`${second.baseUrl}/SUPA-01`)
  assert.equal(detailRes.status, 200)
  const detail = await detailRes.json()
  assert.deepEqual(detail.mapData, sampleMap)

  // Update map with expectedRevision=1 succeeds -> revision=2; stale revision=1 fails with 409.
  const nextMap = { ...sampleMap, furniture: [...sampleMap.furniture, { id: 'f2', defId: 'chair', x: 7, y: 7 }] }
  const updateRes = await fetch(`${second.baseUrl}/SUPA-01/map`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapData: nextMap,
      expectedRevision: 1,
      auth: await signMapUpdate(owner, { code: 'SUPA-01', mapData: nextMap, expectedRevision: 1, timestamp: clock }),
    }),
  })
  assert.equal(updateRes.status, 200)
  assert.equal((await updateRes.json()).room.revision, 2)

  const staleRes = await fetch(`${second.baseUrl}/SUPA-01/map`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapData: sampleMap,
      expectedRevision: 1,
      auth: await signMapUpdate(owner, { code: 'SUPA-01', mapData: sampleMap, expectedRevision: 1, timestamp: clock }),
    }),
  })
  assert.equal(staleRes.status, 409)

  // Owner unpublishes -> deleted from Supabase and list cache invalidated immediately.
  const delRes = await fetch(`${second.baseUrl}/SUPA-01`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      auth: await signUnpublish(owner, { code: 'SUPA-01', timestamp: clock }),
    }),
  })
  assert.equal(delRes.status, 200)
  assert.equal(mock.rows.has('SUPA-01'), false)
  const listAfter = await (await fetch(second.baseUrl)).json()
  assert.equal(listAfter.rooms.length, 0)
})

test('sends Authorization Bearer for legacy JWT service_role keys and ignores publishable keys', async t => {
  const legacyKey = 'eyJhbGciOiJIUzI1NiJ9.payload.sig'
  const fx = await startSupabaseFixture(t, { secretKey: legacyKey })
  await fetch(fx.baseUrl)
  assert.equal(fx.mock.requests[0].headers.apikey, legacyKey)
  assert.equal(fx.mock.requests[0].headers.authorization, `Bearer ${legacyKey}`)

  // Publishable key must NOT activate the Supabase backend (falls back to disk).
  const dir = mkdtempSync(join(tmpdir(), 'lira-pub-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fallbackHandler = createPublishedRoomsHandler({
    env: {
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_publishable_should_not_be_used',
      LIRA_PUBLISHED_ROOMS_DIR: dir,
    },
  })
  assert.equal(fallbackHandler.storageBackend, 'disk')
})

test('publishes, persists, updates and removes room photos through signed requests', async t => {
  const mock = createMockSupabaseFetch()
  const first = await startSupabaseFixture(t, { mockSupabase: mock })
  const owner = await createIdentity()
  const code = 'PHOTO-01'
  const picture = 'data:image/png;base64,YWJj'
  const replacement = 'data:image/webp;base64,ZGVm'
  const post = async (photo, signedPhoto = photo) => fetch(first.baseUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Foto', mapData: sampleMap, picture: photo,
      auth: await signPublish(owner, { code, name: 'Foto', mapData: sampleMap, timestamp: first.now(), picture: signedPhoto }) }),
  })
  assert.equal((await post('data:image/svg+xml;base64,YWJj')).status, 400)
  assert.equal((await post(replacement, picture)).status, 401)
  assert.equal((await post(picture)).status, 201)
  assert.equal(mock.rows.get(code).picture, picture)
  const second = await startSupabaseFixture(t, { mockSupabase: mock })
  assert.equal((await (await fetch(second.baseUrl)).json()).rooms[0].picture, picture)
  const update = async (photo, signedPhoto = photo) => fetch(second.baseUrl + '/' + code + '/map', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mapData: sampleMap, ...(photo !== undefined ? { picture: photo } : {}),
      auth: await signMapUpdate(owner, { code, mapData: sampleMap, timestamp: second.now(), picture: signedPhoto }) }),
  })
  assert.equal((await update(replacement, picture)).status, 401)
  assert.equal((await update(replacement)).status, 200)
  assert.equal((await update(undefined)).status, 200) // old clients preserve the photo
  assert.equal((await (await fetch(second.baseUrl)).json()).rooms[0].picture, replacement)
  assert.equal((await update(null)).status, 200)
  assert.equal((await (await fetch(second.baseUrl)).json()).rooms[0].picture, null)
})

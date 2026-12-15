import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import express from 'express'
import { createLiraUpdates, UPDATE_INTERVAL_MS } from '../liraUpdates.mjs'

const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`
function release(version = 1) {
  const binary = Buffer.from(`MZ-Lira-installer-${version}`)
  const apk = Buffer.from(`APK-Lira-${version}`)
  return { tag_name: `v1.0.${version}`, name: 'Lira', body: 'Melhorias', draft: false, prerelease: false,
    assets: [{ id: version * 10, name: `Lira.Setup.1.0.${version}.exe`, state: 'uploaded', size: binary.length, digest: digest(binary) },
      { id: version * 10 + 1, name: `Lira-v1.0.${version}.apk`, state: 'uploaded', size: apk.length, digest: digest(apk) }], binary, apk }
}
async function fixture(t, publishToken = 'publisher-secret') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lira-cache-test-'))
  const calls = []; const warnings = []
  let clock = 1794400000000; let latest = release(); let offline = false; let metadataGate
  const fetcher = async url => {
    calls.push(url)
    if (offline) throw new Error('private upstream response must not leak')
    if (url.endsWith('/releases/latest')) { if (metadataGate) await metadataGate; return Response.json(latest) }
    throw new Error(`unexpected binary download: ${url}`)
  }
  const make = () => createLiraUpdates({ directory, fetch: fetcher, now: () => clock, env: { GITHUB_RELEASES_TOKEN: 'test-secret', LIRA_UPDATE_PUBLISH_TOKEN: publishToken }, warn: line => warnings.push(line) })
  let cache = make()
  const app = express()
  app.use('/updates/lira', (req, res, next) => cache.router(req, res, next))
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}/updates/lira`
  t.after(async () => {
    cache.close(); await new Promise(resolve => server.close(resolve))
    assert.equal(path.dirname(directory), os.tmpdir())
    assert.ok(path.basename(directory).startsWith('lira-cache-test-'))
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { calls, warnings, directory, origin, get cache() { return cache }, get latest() { return latest },
    advance: () => { clock += UPDATE_INTERVAL_MS }, setRelease: value => { latest = value },
    offline: () => { offline = true }, online: () => { offline = false },
    blockMetadata: () => { let finish; metadataGate = new Promise(resolve => { finish = resolve }); return () => { finish(); metadataGate = null } },
    restart: () => { cache.close(); cache = make() } }
}

const publish = (origin, tag = 'v1.0.2', token = 'publisher-secret') => fetch(origin + '/refresh', {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ tag_name: tag }),
})

test('authenticated publication refreshes metadata immediately without downloading binaries and is idempotent', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  f.setRelease(release(2))
  const response = await publish(f.origin)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'ready', tag_name: 'v1.0.2' })
  assert.equal((await (await fetch(f.origin + '/latest')).json()).tag_name, 'v1.0.2')
  const redirect = await fetch(f.origin + '/assets/21', { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.2/Lira-v1.0.2.apk')
  const count = f.calls.length
  assert.equal((await publish(f.origin)).status, 200)
  assert.equal(f.calls.length, count)
  await f.cache.refresh()
  assert.equal(f.calls.length, count, 'normal checks still respect the daily interval')
})

test('publication requires a configured secret and rejects unauthorized or invalid requests before fetching', async t => {
  const f = await fixture(t)
  for (const token of ['', 'wrong', 'test-secret']) assert.equal((await publish(f.origin, 'v1.0.2', token)).status, 401)
  assert.equal((await publish(f.origin, '../invalid')).status, 400)
  assert.equal(f.calls.length, 0)
  const unconfigured = await fixture(t, '')
  assert.equal((await publish(unconfigured.origin)).status, 503)
  assert.equal(unconfigured.calls.length, 0)
})

test('failed or mismatched publication preserves the previous verified release and can retry immediately', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  assert.equal((await publish(f.origin)).status, 502, 'latest GitHub release must match the requested tag')
  const bad = release(2); bad.assets[1].digest = 'md5:bad'
  f.setRelease(bad)
  const failed = await publish(f.origin)
  assert.equal(failed.status, 502)
  assert.equal((await failed.text()).includes('secret'), false)
  assert.equal((await (await fetch(f.origin + '/latest')).json()).tag_name, 'v1.0.1')
  f.setRelease(release(2))
  assert.equal((await publish(f.origin)).status, 200)
})

test('caches release metadata only and redirects asset requests to official GitHub releases without proxying bytes', async t => {
  const f = await fixture(t)
  await fs.writeFile(path.join(f.directory, `10-${'a'.repeat(64)}.bin`), 'legacy-binary')
  await Promise.all(Array.from({ length: 10 }, () => f.cache.refresh()))
  assert.equal(f.calls.filter(url => url.endsWith('/latest')).length, 1)
  assert.equal(f.calls.length, 1, 'no binary assets are downloaded by the server')
  assert.equal((await fs.readdir(f.directory)).some(file => file.endsWith('.bin')), false, 'legacy cached binaries are cleaned up')
  const info = await (await fetch(f.origin + '/latest')).json()
  assert.equal(info.tag_name, 'v1.0.1')
  assert.equal(info.assets[0].browser_download_url, 'https://p01--lira--tj9yvq5j5cgs.code.run/updates/lira/assets/10')
  assert.equal(info.assets[0].digest, f.latest.assets[0].digest)
  assert.equal(JSON.stringify(info).includes('test-secret'), false)
  assert.equal(JSON.stringify(info).includes(f.directory), false)
  f.offline()
  for (let i = 0; i < 3; i++) {
    assert.equal((await fetch(f.origin + '/latest')).status, 200)
    const asset = await fetch(f.origin + '/assets/10', { redirect: 'manual' })
    assert.equal(asset.status, 302)
    assert.equal(asset.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.1/Lira.Setup.1.0.1.exe')
    assert.equal(asset.headers.get('cache-control'), 'no-store')
    assert.equal(asset.headers.get('referrer-policy'), 'no-referrer')
  }
  const head = await fetch(f.origin + '/assets/10', { method: 'HEAD', redirect: 'manual' })
  assert.equal(head.status, 302)
  assert.equal(head.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.1/Lira.Setup.1.0.1.exe')
  assert.equal((await fetch(f.origin + '/assets/999', { redirect: 'manual' })).status, 404)
  assert.equal((await fetch(f.origin + '/latest', { method: 'OPTIONS' })).status, 204)
})

test('direct asset download after cold start refreshes metadata and redirects immediately', async t => {
  const f = await fixture(t)
  const asset = await fetch(f.origin + '/assets/10', { redirect: 'manual' })
  assert.equal(asset.status, 302)
  assert.equal(asset.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.1/Lira.Setup.1.0.1.exe')
  assert.equal(f.calls.length, 1)
})

test('background checks respect the daily interval while client checks bypass it across failure and restart', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  await f.cache.refresh()
  assert.equal(f.calls.length, 1)
  f.advance(); f.offline()
  await f.cache.refresh()
  assert.equal(f.calls.length, 2)
  assert.equal(f.warnings.length, 1)
  f.restart()
  const info = await (await fetch(f.origin + '/latest')).json()
  assert.equal(info.tag_name, 'v1.0.1')
  assert.equal(info.stale, true)
  assert.equal((await fetch(f.origin + '/assets/10', { redirect: 'manual' })).status, 302)
  await f.cache.refresh()
  assert.equal(f.calls.length, 3, 'client requests bypass the persisted daily check time, while background checks respect it')
})

test('retains redirectable metadata for the latest release and its immediate predecessor only', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  f.advance(); f.setRelease(release(2)); await f.cache.refresh()
  assert.equal((await (await fetch(f.origin + '/latest')).json()).tag_name, 'v1.0.2')
  const prev = await fetch(f.origin + '/assets/10', { redirect: 'manual' })
  assert.equal(prev.status, 302, 'a client holding the previous link can still be redirected')
  assert.equal(prev.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.1/Lira.Setup.1.0.1.exe')
  f.advance(); f.setRelease(release(3)); await f.cache.refresh()
  assert.equal((await fetch(f.origin + '/assets/10', { redirect: 'manual' })).status, 404)
  assert.equal((await fetch(f.origin + '/assets/20', { redirect: 'manual' })).status, 302)
  assert.equal((await fs.readdir(f.directory)).filter(file => file.endsWith('.bin')).length, 0)
})

test('rejects malformed release metadata without replacing the working cache', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  const badApk = release(2); badApk.assets[1].digest = 'invalid-digest'
  f.advance(); f.setRelease(badApk); await f.cache.refresh()
  assert.equal((await (await fetch(f.origin + '/latest')).json()).tag_name, 'v1.0.1')
  assert.equal((await fetch(f.origin + '/assets/20', { redirect: 'manual' })).status, 404)
  const badSize = release(3); badSize.assets[0].size = 0
  f.advance(); f.setRelease(badSize); await f.cache.refresh()
  assert.equal((await (await fetch(f.origin + '/latest')).json()).tag_name, 'v1.0.1')
})

test('does not advertise an update when there is no valid cached release', async t => {
  const f = await fixture(t); f.offline()
  await f.cache.refresh()
  const response = await fetch(f.origin + '/latest')
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('retry-after'), '30')
  const body = await response.json()
  assert.equal(body.error, 'update_cache_unavailable')
  assert.equal(body.status, 'unavailable')
  assert.deepEqual(body.failure, { stage: 'release_metadata', code: 'cache_refresh_failed' })
  assert.equal(JSON.stringify(body).includes('private upstream response'), false)
  assert.equal(f.calls.length, 2, 'a client check retries failed initialization immediately')
})

test('reports only sanitized upstream status and stage when GitHub rejects the initial request', async t => {
  const f = await fixture(t)
  let authorization
  const cache = createLiraUpdates({ env: { GITHUB_REPORT_TOKEN: 'existing-server-credential' }, directory: path.join(f.directory, 'http-failure'), warn: () => {},
    fetch: async (_url, options) => { authorization = options.headers.Authorization; return new Response('sensitive upstream body', { status: 403 }) } })
  await cache.refresh()
  const app = express(); app.use(cache.router)
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => server.close())
  const body = await (await fetch(`http://127.0.0.1:${server.address().port}/latest`)).json()
  assert.deepEqual(body.failure, { stage: 'release_metadata', code: 'GITHUB_HTTP_403' })
  assert.equal(authorization, 'Bearer existing-server-credential')
  assert.equal(JSON.stringify(body).includes('sensitive'), false)
  assert.equal(JSON.stringify(body).includes('existing-server-credential'), false)
})

test('every client check consults GitHub immediately, keeps equal versions and updates only newer releases', async t => {
  const f = await fixture(t)
  const first = await fetch(f.origin + '/latest')
  assert.equal(first.status, 200)
  assert.equal((await first.json()).tag_name, 'v1.0.1')
  assert.equal(f.calls.length, 1)
  for (let i = 0; i < 2; i++) {
    const same = await (await fetch(f.origin + '/latest')).json()
    assert.equal(same.tag_name, 'v1.0.1')
    assert.equal(same.stale, false)
  }
  assert.equal(f.calls.length, 3, 'equal versions only fetch metadata')
  f.setRelease(release(2))
  const newer = await (await fetch(f.origin + '/latest')).json()
  assert.equal(newer.tag_name, 'v1.0.2', 'the request gets the new version without waiting 24 hours')
  assert.equal(f.calls.length, 4)
  const asset = await fetch(f.origin + '/assets/20', { redirect: 'manual' })
  assert.equal(asset.status, 302)
  assert.equal(asset.headers.get('location'), 'https://github.com/C1ean-dev/Lira/releases/download/v1.0.2/Lira.Setup.1.0.2.exe')
  f.setRelease(release(1))
  const older = await (await fetch(f.origin + '/latest')).json()
  assert.equal(older.tag_name, 'v1.0.2', 'an older upstream version never rolls back the cache')
  assert.equal(f.calls.length, 5)
})

test('an equal version preserves its cached metadata even when GitHub replaces asset metadata', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  const replaced = release(1)
  replaced.assets[0].id = 999
  f.setRelease(replaced)
  const info = await (await fetch(f.origin + '/latest')).json()
  assert.equal(info.assets[0].id, 10)
  assert.equal(f.calls.length, 2)
})

test('a failed client refresh marks the cache stale and the next client retries immediately', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  f.offline()
  const failed = await (await fetch(f.origin + '/latest')).json()
  assert.equal(failed.stale, true, 'clients must be able to fall back to GitHub instead of trusting an unverified cache')
  assert.equal(failed.tag_name, 'v1.0.1')
  assert.equal((await fetch(f.origin + '/assets/10', { redirect: 'manual' })).status, 302)
  f.online(); f.setRelease(release(2))
  const retry = await (await fetch(f.origin + '/latest')).json()
  assert.equal(retry.tag_name, 'v1.0.2')
  assert.equal(retry.stale, false)
})

test('concurrent client checks share one refresh and all wait for the newer version', async t => {
  const f = await fixture(t)
  await f.cache.refresh()
  f.setRelease(release(2))
  const unblock = f.blockMetadata()
  const before = f.calls.length
  const responses = Array.from({ length: 10 }, () => fetch(f.origin + '/latest').then(response => response.json()))
  try {
    for (let i = 0; i < 100 && f.calls.length === before; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(f.calls.length, before + 1)
    await new Promise(resolve => setTimeout(resolve, 30))
  } finally { unblock() }
  for (const response of await Promise.all(responses)) assert.equal(response.tag_name, 'v1.0.2')
  assert.equal(f.calls.length, before + 1)
})

test('authenticated publication can complete a partially cached release', async t => {
  const f = await fixture(t)
  const partial = release(1)
  partial.assets = partial.assets.slice(0, 1)
  f.setRelease(partial)
  await f.cache.refresh()
  assert.equal(f.calls.length, 1)
  f.setRelease(release(1))
  const response = await publish(f.origin, 'v1.0.1')
  assert.equal(response.status, 200)
  assert.equal(f.calls.length, 2)
  assert.equal((await (await fetch(f.origin + '/latest')).json()).assets.length, 2)
})

test('Koyeb public domain is used automatically for update asset URLs', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lira-cache-koyeb-'))
  const cache = createLiraUpdates({
    directory,
    env: { KOYEB_PUBLIC_DOMAIN: 'lira-signaling-org.koyeb.app' },
    fetch: async () => Response.json(release(1)),
    warn: () => {},
  })
  const app = express(); app.use(cache.router)
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(async () => {
    cache.close(); await new Promise(resolve => server.close(resolve))
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const info = await (await fetch(`http://127.0.0.1:${server.address().port}/latest`)).json()
  assert.equal(info.assets[0].browser_download_url, 'https://lira-signaling-org.koyeb.app/updates/lira/assets/10')
})

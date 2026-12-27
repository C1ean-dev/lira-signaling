import express from 'express'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { ExpressPeerServer } from 'peer'
import { WebSocketServer } from 'ws'
import { createPublicRoomsHub, createRoomShortLinkHandler, MAX_ROOM_MESSAGE_BYTES } from './publicRooms.js'
import { createMeteredTurnCredentialsHandler, createTurnCredentialsHandler } from './turnCredentials.js'
import { createIssueReporterHandler } from './issueReporter.js'
import { createReportAttachmentHandler } from './reportAttachments.mjs'
import { createNativeUpdates } from './nativeUpdates.mjs'
import { createP2PCatalog, CATALOG_PATH } from './p2pCatalog.mjs'
import { createP2PRelayProxy, startManagedP2PRelay } from './p2pRelay.mjs'
import { createJoinPageRouter } from './joinPage.js'
import { createLiraUpdates } from './liraUpdates.mjs'
import { publicBaseUrl } from './publicHost.mjs'
import { createAccountProxyHandler } from './accountProxy.mjs'
import { createPublishedRoomsHandler, PUBLISHED_ROOMS_PATH } from './publishedRooms.mjs'

const port = process.env.PORT || 9000

const app = express()
// The hosting platform terminates TLS and supplies the client address through one proxy.
app.set('trust proxy', 1)
app.use('/join', createJoinPageRouter())

const cardPage = fileURLToPath(new URL('./join-page/a8c7fefbb3d8364bbb832b4c.html', import.meta.url))
app.get('/a8c7fefbb3d8364bbb832b4c', (_req, res) => {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
  })
  res.sendFile(cardPage)
})

const liraUpdates = createLiraUpdates()
app.use('/updates/lira', liraUpdates.router)
app.all(CATALOG_PATH, express.json({limit:'128kb'}), createP2PCatalog())
app.get('/health', (_req,res)=>res.json({ok:true}))
const meteredTurn = createMeteredTurnCredentialsHandler()
const cloudflareTurn = createTurnCredentialsHandler()
app.all('/turn/credentials', cloudflareTurn)
app.all('/turn/metered-credentials', meteredTurn)
app.use('/account', createAccountProxyHandler())
const publishedRoomsHandler = createPublishedRoomsHandler()
app.use(PUBLISHED_ROOMS_PATH, publishedRoomsHandler)
app.all('/report-issue', express.json({ limit: '10mb' }), createIssueReporterHandler())
app.all('/report-issue/lira-clean', express.json({ limit: '10mb' }), createIssueReporterHandler({
  targetRepository: 'C1ean-dev/lira-clean',
  attachmentBaseUrl: `${publicBaseUrl()}/report-issue/lira-clean/attachments`,
}))
app.get('/report-issue/lira-clean/attachments/:gistId/:index', createReportAttachmentHandler())
const nativeUpdates = createNativeUpdates()
app.get('/updates/lira-clean/latest', nativeUpdates.latest)
app.get('/updates/lira-clean/assets/:assetId', nativeUpdates.asset)
const httpServer = createServer(app)
// The rooms hub is created before the PeerJS mount so the short-link route
// is registered ahead of app.use('/', server) and is never captured by it.
const roomsSocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_ROOM_MESSAGE_BYTES })
const rooms = createPublicRoomsHub(roomsSocketServer)
app.get('/r/:shortCode', createRoomShortLinkHandler(rooms))
const relayUpgrade=createP2PRelayProxy()
let stopRelay=()=>{}
let signalingSocketServer
let signalingPath
const server = ExpressPeerServer(httpServer, {
  path: '/',
  allow_discovery: true,
  proxied: true,
  createWebSocketServer: options => {
    signalingPath = options.path
    signalingSocketServer = new WebSocketServer({ noServer: true })
    return signalingSocketServer
  },
})
app.use('/', server)

httpServer.on('upgrade', (request, socket, head) => {
  let path
  try { path = new URL(request.url, 'http://localhost').pathname } catch { socket.destroy(); return }
  if(path==='/p2p/relay'){relayUpgrade(request,socket,head);return}
  const target = path === '/rooms' ? roomsSocketServer : path === signalingPath ? signalingSocketServer : null
  if (!target) { socket.destroy(); return }
  target.handleUpgrade(request, socket, head, ws => target.emit('connection', ws, request))
})
httpServer.on('close', () => {rooms.close();stopRelay();liraUpdates.close()})
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{stopRelay();httpServer.close(()=>process.exit(0));setTimeout(()=>process.exit(0),5000).unref()})
server.on('error', error => console.error('[P2P Server]', error))
roomsSocketServer.on('error', error => console.error('[Rooms Server]', error))

server.on('connection', (client) => {
  console.log(`[P2P Server] Peer conectado: ${client.getId()}`)
})

server.on('disconnect', (client) => {
  console.log(`[P2P Server] Peer desconectado: ${client.getId()}`)
})

httpServer.listen(Number(port), '0.0.0.0', () => {
  if (process.env.LIRA_UPDATE_CACHE_DISABLED !== '1') {
    void liraUpdates.start().catch(() => console.warn('[Lira Updates] Não foi possível iniciar o cache.'))
    void meteredTurn.warmUp()
    void cloudflareTurn.warmUp()
  }
  stopRelay=startManagedP2PRelay()
  console.log(`Servidor de Sinalizacao Lira ativo na porta ${httpServer.address().port} (published-rooms: ${publishedRoomsHandler.storageBackend})`)
})

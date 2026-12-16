/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({
    settingsManager: {appConfig: {publicKey: 'self-pubkey'}},
    handlersManager: {handle: jest.fn()}
}))

const {Server, WebSocket} = require('ws')
const {Keypair} = require('@stellar/stellar-sdk')
const nodesManager = require('../../src/domain/nodes/nodes-manager')
const Node = require('../../src/domain/nodes/node')
const constants = require('../../src/ws-server/contstants')
const WsServer = require('../../src/ws-server/index')

//the channel keeps a response timer for the handshake it sends; a short one lets the test end quickly
constants.handshakeTimeout = 200

test('a frame above maxPayload closes the socket with 1009', async () => {
    const peer = Keypair.random().publicKey()
    nodesManager.__nodes.clear()
    nodesManager.__nodes.set(peer, new Node(peer))
    const options = new WsServer().__getServerOptions(0)
    const server = new Server(options)
    const wsServer = new WsServer()
    const connected = []
    server.on('connection', (ws, req) => connected.push(wsServer.__onConnect(ws, req)))
    await new Promise(resolve => server.once('listening', resolve))
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, {headers: {pubkey: peer}})
    await new Promise(resolve => client.once('open', resolve))
    const closed = new Promise(resolve => client.once('close', code => resolve(code)))

    client.send(Buffer.alloc(options.maxPayload + 1))

    await expect(closed).resolves.toBe(1009)
    //the channel does not reject its pending handshake request when the socket closes; wait until its (short) timer
    //has fired, so no timer is left running
    await Promise.all(connected)
    for (const ws of server.clients)
        ws.terminate()
    client.terminate()
    await new Promise(resolve => server.close(resolve))
})

/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({
    settingsManager: {appConfig: {publicKey: 'self-pubkey'}},
    handlersManager: {handle: jest.fn()}
}))

const net = require('net')
const {Server} = require('ws')
const {Keypair} = require('@stellar/stellar-sdk')
const nodesManager = require('../../src/domain/nodes/nodes-manager')
const WsServer = require('../../src/ws-server/index')

const frameA = Buffer.from([0x81, 0x01, 0x61])
const frameB = Buffer.from([0x83, 0x00])

describe('a refused socket is closed', () => {
    let wsServer
    let server
    let port
    let uncaught

    beforeEach(async () => {
        nodesManager.__nodes.clear()
        wsServer = new WsServer()
        server = new Server(wsServer.__getServerOptions(0))
        server.on('connection', (ws, req) => wsServer.__onConnect(ws, req))
        await new Promise(resolve => server.once('listening', resolve))
        port = server.address().port
        uncaught = jest.fn()
        process.once('uncaughtException', uncaught)
    })

    afterEach(() => {
        process.removeListener('uncaughtException', uncaught)
        server.close()
    })

    /**
     * @param {Object} headers - extra upgrade headers
     * @param {Buffer} frame - bytes written after the upgrade
     * @returns {Promise<void>} resolves when the server has closed the socket
     */
    async function sendFrame(headers, frame) {
        const socket = net.connect(port, '127.0.0.1')
        const closed = new Promise(resolve => socket.once('close', resolve))
        socket.on('error', () => {})
        await new Promise(resolve => socket.once('connect', resolve))
        const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
        socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' + extra + '\r\n')
        await new Promise(resolve => socket.once('data', resolve))
        socket.write(frame)
        await closed
    }

    const cases = [
        ['without a key', () => ({})],
        ['with another key', () => ({pubkey: Keypair.random().publicKey()})]
    ]
    const frames = [['frame A', frameA], ['frame B', frameB]]
    for (const [name, headers] of cases)
        for (const [frameName, frame] of frames)
            test(`${name}, ${frameName}: the socket is closed cleanly`, async () => {
                await sendFrame(headers(), frame)
                await new Promise(resolve => setImmediate(resolve))
                expect(uncaught).not.toHaveBeenCalled()
            })
})

/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({
    settingsManager: {appConfig: {publicKey: 'self-pubkey', handshakeTimeout: 5000}},
    handlersManager: {handle: jest.fn()}
}))

const {Server} = require('ws')
const {Keypair} = require('@stellar/stellar-sdk')
const constants = require('../../src/ws-server/contstants')
const OutgoingChannel = require('../../src/ws-server/channels/outgoing-channel')
const OrchestratorChannel = require('../../src/ws-server/channels/orchestrator-channel')

let server
let channel
const sockets = []

async function startServer(options = {}, onConnection = () => {}) {
    server = new Server({port: 0, host: '127.0.0.1', ...options})
    server.on('connection', ws => {
        sockets.push(ws)
        onConnection(ws)
    })
    await new Promise(resolve => server.once('listening', resolve))
    return `ws://127.0.0.1:${server.address().port}`
}

afterEach(async () => {
    if (channel) {
        //the channel does not reject pending requests when the socket closes, so clear their timers here
        for (const request of Object.values(channel.__requests))
            clearTimeout(request.responseTimeout)
        channel.close(1000, 'test end', true)
        channel.__ws?.terminate()
        channel.__clearTimeouts()
        clearTimeout(channel.__ws?.closeTimeout)
        channel = null
    }
    for (const ws of sockets.splice(0))
        ws.terminate()
    if (server) {
        await new Promise(resolve => server.close(resolve))
        server = null
    }
})

test('a frame above maxPayload closes the socket with 1009 and the channel reconnects', async () => {
    let serverSeen
    const url = await startServer({}, ws => {
        serverSeen = new Promise(resolve => ws.once('close', code => resolve(code)))
        ws.send(Buffer.alloc(constants.maxPayload + 1))
    })
    const uncaught = jest.fn()
    process.on('uncaughtException', uncaught)
    try {
        channel = new OutgoingChannel(Keypair.random().publicKey(), url)
        const closed = new Promise(resolve => channel.__ws.once('close', resolve))
        const getTimeout = jest.spyOn(channel, '__getTimeout')

        await closed
        //the client sends close code 1009 (too big); the server sees it, the client itself reports 1006
        await expect(serverSeen).resolves.toBe(1009)

        expect(getTimeout).toHaveBeenCalled()
        expect(channel.__reconnectionTimeoutId).toBeTruthy()
        expect(uncaught).not.toHaveBeenCalled()
    } finally {
        process.off('uncaughtException', uncaught)
    }
})

test('no compression is agreed when the server offers it', async () => {
    const url = await startServer({perMessageDeflate: true})
    channel = new OrchestratorChannel(url)
    await new Promise(resolve => channel.__ws.once('open', resolve))

    expect(channel.__ws.extensions).toBe('')
})

test.each([
    ['OutgoingChannel', url => new OutgoingChannel(Keypair.random().publicKey(), url)],
    ['OrchestratorChannel', url => new OrchestratorChannel(url)]
])('%s sockets use the 1 MiB frame cap and no compression', async (name, create) => {
    const url = await startServer()
    channel = create(url)
    await new Promise(resolve => channel.__ws.once('open', resolve))

    expect(channel.__ws._receiver._maxPayload).toBe(1024 * 1024)
    expect(channel.__ws.extensions).toBe('')
})

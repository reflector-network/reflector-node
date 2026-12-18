/*eslint-disable no-undef */
jest.unmock('../../src/logger')
jest.mock('../../src/domain/container', () => ({
    settingsManager: {appConfig: {publicKey: 'self-pubkey'}},
    handlersManager: {handle: jest.fn()}
}))

//the real logger writes through rotating-file-stream; memory sinks keep its log lines while logger.js itself, with its
//redaction, runs as it ships
const mockSinks = []
jest.mock('rotating-file-stream', () => ({
    createStream: () => {
        const sink = {
            chunks: [],
            write(chunk) {
                sink.chunks.push(chunk.toString())
            },
            on() {
                return sink
            }
        }
        mockSinks.push(sink)
        return sink
    }
}))

const {Server, WebSocket} = require('ws')
const {Keypair} = require('@stellar/stellar-sdk')
const logger = require('../../src/logger')
const container = require('../../src/domain/container')
const nodesManager = require('../../src/domain/nodes/nodes-manager')
const Node = require('../../src/domain/nodes/node')
const constants = require('../../src/ws-server/contstants')
const WsServer = require('../../src/ws-server/index')
const HandlersManager = require('../../src/ws-server/handlers/handlers-manager')
const MessageTypes = require('../../src/ws-server/handlers/message-types')
const ChannelTypes = require('../../src/ws-server/channels/channel-types')

constants.handshakeTimeout = 200

//a line of combined.log is written whole; the debug line of a handler error is the one that holds the marker text
const handlingError = 'Error occurred while handling message'
const maxLineLength = 9000

/**
 * @returns {string[]} the lines written to combined.log so far; logger.js opens error.log, combined.log, then metrics.log
 */
function combinedLines() {
    return mockSinks[1].chunks.join('').split('\n').filter(Boolean)
}

/**
 * @param {number} timeout - ms to wait at most
 * @returns {Promise<string>} the first line with the handler error text
 */
async function waitForHandlingLine(timeout) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        const line = combinedLines().find(l => l.includes(handlingError))
        if (line)
            return line
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('the handler error was not logged in time')
}

describe('the error line of a handler has a bounded length', () => {
    beforeEach(() => {
        container.handlersManager = new HandlersManager()
    })

    test('a frame of an unknown type gets one error line of bounded length', async () => {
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

        const frame = JSON.stringify({type: 'x'.repeat(20000)})
        expect(frame.length).toBeLessThan(options.maxPayload)
        client.send(frame)
        const line = await waitForHandlingLine(1000)
        expect(line.length).toBeLessThanOrEqual(maxLineLength)

        await Promise.all(connected)
        for (const ws of server.clients)
            ws.terminate()
        client.terminate()
        await new Promise(resolve => server.close(resolve))
    })

    test('a STATE message with an unknown state gets an error line of bounded length', async () => {
        const channel = {type: ChannelTypes.OUTGOING, isValidated: true, pubkey: Keypair.random().publicKey()}
        const before = combinedLines().length
        let thrown
        try {
            await container.handlersManager.handle(channel, {type: MessageTypes.STATE, data: {state: 'x'.repeat(20000)}})
        } catch (err) {
            thrown = err
            logger.debug({msg: handlingError, err})
        }
        expect(thrown).toBeDefined()
        expect(thrown.message).toBe('Unknown state is not supported')
        const line = combinedLines().slice(before).find(l => l.includes(handlingError))
        expect(line).toBeDefined()
        expect(line.length).toBeLessThanOrEqual(maxLineLength)
    })
})

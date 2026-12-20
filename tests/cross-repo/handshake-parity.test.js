/*eslint-disable no-undef */
//node-orchestrator's own IncomingChannel makes the challenge and its own HandshakeResponseHandler checks the answer;
//this node's channels and handlers make and answer the rest. A node 0.13 stand-in answers as node 0.13 does. Every mix
//of the rollout connects, and a challenge for another connection is refused.
//The sibling checkout is expected at ../node-orchestrator; without it the suite fails unless SKIP_CROSS_REPO=1 is set
const {describeWithOrchestrator, orch} = require('./orchestrator-sibling')

//this node's outgoing channels dial on construction; the stand-in keeps them off the network. It replaces this
//repository's ws only: node-orchestrator's modules load their own
jest.mock('ws', () => {
    const {EventEmitter} = require('events')
    class FakeWebSocket extends EventEmitter {
        constructor(url, options) {
            super()
            this.url = url
            this.options = options
            this.readyState = FakeWebSocket.CONNECTING
            this.ping = jest.fn()
            this.send = jest.fn((_data, cb) => cb && cb())
            this.close = jest.fn()
            this.terminate = jest.fn()
        }
    }
    Object.assign(FakeWebSocket, {CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3})
    FakeWebSocket.WebSocket = FakeWebSocket
    return FakeWebSocket
})
jest.mock('../../src/domain/container', () => ({settingsManager: null}))

const orchestratorModules = [
    'server/ws/incoming-channel.js', 'server/ws/contstants.js', 'server/ws/handlers/handshake-response-handler.js', 'logger.js'
]

describeWithOrchestrator('handshake texts: node-orchestrator and this node sign and check each other\'s challenges', orchestratorModules, () => {
    const {Keypair} = require('@stellar/stellar-sdk')
    const {v4: uuidv4} = require('uuid')
    const WebSocket = require('ws')
    const container = require('../../src/domain/container')
    const ChannelTypes = require('../../src/ws-server/channels/channel-types')
    const IncomingChannel = require('../../src/ws-server/channels/incoming-channel')
    const OutgoingChannel = require('../../src/ws-server/channels/outgoing-channel')
    const OrchestratorChannel = require('../../src/ws-server/channels/orchestrator-channel')
    const HandshakeRequestHandler = require('../../src/ws-server/handlers/handshake-request-handler')
    const HandshakeResponseHandler = require('../../src/ws-server/handlers/handshake-response-handler')

    const nodeKp = Keypair.random() //the updated node, X
    const X = nodeKp.publicKey()
    const oldKp = Keypair.random() //a node on 0.13, P
    const P = oldKp.publicKey()
    const Z = Keypair.random().publicKey() //any other cluster key
    const requests = new HandshakeRequestHandler()
    const responses = new HandshakeResponseHandler()
    const nodeChannels = []
    const orchestratorChannels = []
    let OrchestratorIncomingChannel
    let OrchestratorResponseHandler

    beforeAll(() => {
        jest.doMock(orch('logger.js'), () => ({error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn(), trace: jest.fn()}))
        OrchestratorIncomingChannel = require(orch('server/ws/incoming-channel.js'))
        OrchestratorResponseHandler = require(orch('server/ws/handlers/handshake-response-handler.js'))
    })

    beforeEach(() => {
        jest.useFakeTimers()
        container.settingsManager = {appConfig: {keypair: nodeKp, publicKey: X, handshakeTimeout: 1000}}
    })

    afterEach(() => {
        for (const channel of nodeChannels.splice(0))
            channel.close(1000, 'test', true)
        for (const channel of orchestratorChannels.splice(0))
            channel.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    /**
     * @param {Keypair} kp - signer
     * @param {string} text - signed text
     * @returns {string} hex signature
     */
    function sign(kp, text) {
        return Buffer.from(kp.sign(Buffer.from(text))).toString('hex')
    }

    /**
     * Node 0.13's HandshakeRequestHandler
     * @param {string} text - challenge
     * @returns {{signature: string}}
     */
    function answerAs013(text) {
        if (!text.startsWith('reflector-node'))
            throw new Error('Invalid payload')
        return {signature: sign(oldKp, text)}
    }

    /**
     * @param {string} text - challenge
     * @param {string} pubkey - key the signature must belong to
     * @param {string} signature - hex signature
     * @returns {boolean} the answer as a 0.13 node checks it: over exactly its text
     */
    function checkAs013(text, pubkey, signature) {
        return Keypair.fromPublicKey(pubkey).verify(Buffer.from(text), Buffer.from(signature, 'hex'))
    }

    /**
     * @param {object} data - a HANDSHAKE_RESPONSE's data
     * @returns {object} the data as the other side reads it from the frame
     */
    function overTheWire(data) {
        return JSON.parse(JSON.stringify(data))
    }

    /**
     * @param {string} pubkey - key the connecting node claims
     * @returns {object} node-orchestrator's channel for a node connection, with its challenge
     */
    function orchestratorConnection(pubkey) {
        const ws = {
            readyState: 1,
            ping: jest.fn(),
            send: jest.fn((_data, cb) => cb && cb()),
            close: jest.fn(),
            terminate: jest.fn(),
            addListener: jest.fn(function () {
                return this
            }),
            on: jest.fn(function () {
                return this
            }),
            removeAllListeners: jest.fn()
        }
        const channel = new OrchestratorIncomingChannel(ws, pubkey, true)
        orchestratorChannels.push(channel)
        return channel
    }

    /**
     * @param {string} dialler - key in the connection's pubkey header
     * @returns {IncomingChannel} this node's channel for a connection dialled to it
     */
    function listen(dialler) {
        const ws = new WebSocket()
        ws.readyState = WebSocket.OPEN
        const channel = new IncomingChannel(ws, dialler)
        nodeChannels.push(channel)
        return channel
    }

    /**
     * @param {string} listener - key of the peer this node dials
     * @returns {OutgoingChannel}
     */
    function dial(listener) {
        const channel = new OutgoingChannel(listener, 'ws://peer.test:30347')
        nodeChannels.push(channel)
        return channel
    }

    /**
     * @returns {OrchestratorChannel} this node's connection to its orchestrator
     */
    function dialOrchestrator() {
        const channel = new OrchestratorChannel('wss://orchestrator.test')
        nodeChannels.push(channel)
        return channel
    }

    describe('the orchestrator connection', () => {
        test('the orchestrator\'s challenge names the orchestrator', () => {
            expect(orchestratorConnection(X).authPayload).toMatch(/^reflector-node:orchestrator:[0-9a-f-]{36}$/)
        })

        test('an updated node signs the orchestrator\'s challenge, and the orchestrator validates the node', async () => {
            const connection = orchestratorConnection(X)
            const nodeChannel = dialOrchestrator()
            expect(nodeChannel.type).toBe(ChannelTypes.ORCHESTRATOR)
            const answer = requests.handle(nodeChannel, {data: {payload: connection.authPayload}})

            await new OrchestratorResponseHandler().handle(connection, {data: overTheWire(answer.data)})
            expect(connection.isValidated).toBe(true)
        })

        test('a 0.13 node signs the orchestrator\'s challenge, and the orchestrator validates it', async () => {
            const connection = orchestratorConnection(P)
            await new OrchestratorResponseHandler().handle(connection, {data: overTheWire(answerAs013(connection.authPayload))})
            expect(connection.isValidated).toBe(true)
        })

        test('an updated node signs the old shape of an orchestrator not yet updated, and that orchestrator validates it', async () => {
            const connection = orchestratorConnection(X)
            connection.authPayload = 'reflector-node' + uuidv4() //what the orchestrator sent before this change
            const answer = requests.handle(dialOrchestrator(), {data: {payload: connection.authPayload}})

            await new OrchestratorResponseHandler().handle(connection, {data: overTheWire(answer.data)})
            expect(connection.isValidated).toBe(true)
        })

        test('the orchestrator\'s challenge is refused on every peer connection of a node', () => {
            const challenge = orchestratorConnection(X).authPayload
            for (const channel of [listen(Z), listen(P), dial(P)]) {
                expect(() => requests.handle(channel, {data: {payload: challenge}})).toThrow('Handshake text refused')
                expect(channel.isValidated).toBe(false)
            }
        })

        test('the orchestrator does not validate a signature over the old shape of its own challenge', async () => {
            const connection = orchestratorConnection(X)
            const oldShape = 'reflector-node' + connection.authPayload.slice(-36)
            const answer = requests.handle(listen(Z), {data: {payload: oldShape}})

            await expect(new OrchestratorResponseHandler().handle(connection, {data: overTheWire(answer.data)}))
                .rejects.toThrow('Invalid signature')
            expect(connection.isValidated).toBe(false)
        })
    })

    describe('peer connections with a 0.13 node', () => {
        test('a 0.13 node that dialled answers the updated node\'s challenge, and the updated node validates it', () => {
            const channel = listen(P)
            expect(channel.authPayload.startsWith(`reflector-node:peer:${X}:${P}:`)).toBe(true)
            responses.handle(channel, {data: overTheWire(answerAs013(channel.authPayload))})
            expect(channel.isValidated).toBe(true)
        })

        test('a 0.13 node that listens answers the updated node\'s challenge, and the updated node validates it', () => {
            const channel = dial(P)
            expect(channel.authPayload.startsWith(`reflector-node:peer:${P}:${X}:`)).toBe(true)
            responses.handle(channel, {data: overTheWire(answerAs013(channel.authPayload))})
            expect(channel.isValidated).toBe(true)
        })

        test('the updated node signs the old shape a 0.13 node sends, on both peer directions', () => {
            for (const channel of [listen(P), dial(P)]) {
                const challenge = 'reflector-node' + uuidv4() //node 0.13's challenge
                const answer = requests.handle(channel, {data: {payload: challenge}})
                expect(checkAs013(challenge, X, overTheWire(answer.data).signature)).toBe(true)
            }
        })
    })
})

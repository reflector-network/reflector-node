/*eslint-disable no-undef */
//an outgoing channel dials on construction; this stand-in keeps it off the network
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

const {Keypair} = require('@stellar/stellar-sdk')
const {v4: uuidv4} = require('uuid')
const WebSocket = require('ws')
const container = require('../../src/domain/container')
const ChannelTypes = require('../../src/ws-server/channels/channel-types')
const IncomingChannel = require('../../src/ws-server/channels/incoming-channel')
const OutgoingChannel = require('../../src/ws-server/channels/outgoing-channel')
const HandshakeRequestHandler = require('../../src/ws-server/handlers/handshake-request-handler')
const HandshakeResponseHandler = require('../../src/ws-server/handlers/handshake-response-handler')
const {
    oldShape,
    orchestratorText,
    orchestratorLockText,
    peerText,
    isSignable
} = require('../../src/ws-server/handshake-texts')

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ownKp = Keypair.random()
const X = ownKp.publicKey() //this node
const Y = Keypair.random().publicKey() //a peer
const Z = Keypair.random().publicKey() //another cluster key
const id = uuidv4()
const {ORCHESTRATOR, OUTGOING, INCOMING} = ChannelTypes
const channelTypes = [ORCHESTRATOR, OUTGOING, INCOMING]

/**
 * @param {Keypair} kp - the node's key
 * @returns {{appConfig: object}}
 */
function settingsOf(kp) {
    return {appConfig: {keypair: kp, publicKey: kp.publicKey(), handshakeTimeout: 1000}}
}

/**
 * @returns {WebSocket} an open socket stand-in, as the server hands it to IncomingChannel
 */
function openSocket() {
    const ws = new WebSocket()
    ws.readyState = WebSocket.OPEN
    return ws
}

/**
 * @param {string} text - a challenge
 * @returns {string} its id: the last 36 characters
 */
function idOf(text) {
    return text.slice(-36)
}

describe('handshake texts', () => {
    test('each text has its exact shape', () => {
        expect(oldShape(id)).toBe('reflector-node' + id)
        expect(orchestratorText(id)).toBe(`reflector-node:orchestrator:${id}`)
        expect(orchestratorLockText(id)).toBe(`reflector-orchestrator:${id}`)
        expect(peerText(Y, X, id)).toBe(`reflector-node:peer:${Y}:${X}:${id}`)
    })

    describe('isSignable', () => {
        //[case, channel type, remote key, text, signed]; the own key is X throughout
        const rows = [
            //orchestrator texts are signed only on the orchestrator connection
            ['orchestrator text on an incoming peer connection', INCOMING, Z, orchestratorText(id), false],
            ['orchestrator text on an outgoing peer connection', OUTGOING, Y, orchestratorText(id), false],
            ['orchestrator lock text on an incoming peer connection', INCOMING, Z, orchestratorLockText(id), false],
            ['orchestrator lock text on an outgoing peer connection', OUTGOING, Y, orchestratorLockText(id), false],
            //peer texts are never signed on the orchestrator connection
            ['peer text naming this node as listener on the orchestrator connection', ORCHESTRATOR, null, peerText(X, Y, id), false],
            ['peer text naming this node as dialler on the orchestrator connection', ORCHESTRATOR, null, peerText(Y, X, id), false],
            ['peer:Y:X on an incoming connection from Z', INCOMING, Z, peerText(Y, X, id), false],
            //the same text on a connection to X that names Y: the order of the keys decides
            ['peer:Y:X on an incoming connection from Y', INCOMING, Y, peerText(Y, X, id), false],
            //X listens and Z dialled: the text of this very connection, which only Z accepts
            ['peer:X:Z on an incoming connection from Z', INCOMING, Z, peerText(X, Z, id), true],
            ['peer:X:Y on an incoming connection from Y', INCOMING, Y, peerText(X, Y, id), true],
            ['peer:X:Z on an incoming connection from Y', INCOMING, Y, peerText(X, Z, id), false],
            //this node dialled Y: Y is the listener, this node the dialler
            ['peer:Y:X on an outgoing connection to Y', OUTGOING, Y, peerText(Y, X, id), true],
            ['peer:X:Y on an outgoing connection to Y', OUTGOING, Y, peerText(X, Y, id), false],
            ['peer:Z:X on an outgoing connection to Y', OUTGOING, Y, peerText(Z, X, id), false],
            ['peer:Y:Z on an outgoing connection to Y', OUTGOING, Y, peerText(Y, Z, id), false],
            //the orchestrator connection
            ['orchestrator text on the orchestrator connection', ORCHESTRATOR, null, orchestratorText(id), true],
            ['orchestrator lock text on the orchestrator connection', ORCHESTRATOR, null, orchestratorLockText(id), true]
        ]
        test.each(rows)('%s', (_name, type, remote, text, signed) => {
            expect(isSignable(type, remote, X, text)).toBe(signed)
        })

        //texts that start with reflector-node but have none of the shapes; no connection signs them
        const neverSigned = [
            ['the prefix, other text and an id', 'reflector-node' + 'x' + id],
            ['an unknown kind', `reflector-node:other:${id}`],
            ['the prefix and two ids', 'reflector-node' + id + id],
            ['an upper-case id', oldShape(id.toUpperCase())],
            ['an upper-case id in an orchestrator text', orchestratorText(id.toUpperCase())],
            ['an id that is not version 4', oldShape('3f2504e0-4f89-11d3-9a0c-0305e82c3301')],
            ['an old shape with a line break after it', oldShape(id) + '\n'],
            ['an old shape with a space before it', ' ' + oldShape(id)],
            ['an orchestrator text without its id', 'reflector-node:orchestrator:'],
            ['the prefix alone', 'reflector-node'],
            ['an empty text', ''],
            ['a number', 42],
            ['null', null],
            ['undefined', undefined],
            ['an object', {payload: oldShape(id)}],
            ['an array', [oldShape(id)]],
            ['a buffer', Buffer.from(oldShape(id))]
        ]
        for (const type of channelTypes)
            test.each(neverSigned)(`${ChannelTypes.getName(type)} never signs %s`, (_name, text) => {
                expect(isSignable(type, Y, X, text)).toBe(false)
            })

        test.each(channelTypes)('the old shape is signed on every connection (%s)', type => {
            expect(isSignable(type, type === ORCHESTRATOR ? null : Y, X, oldShape(id))).toBe(true)
        })

        test.each([undefined, null, 0, 99, 'outgoing', 'incoming'])('a channel of type %p signs nothing', type => {
            for (const text of [oldShape(id), orchestratorText(id), orchestratorLockText(id), peerText(X, Y, id), peerText(Y, X, id)])
                expect(isSignable(type, Y, X, text)).toBe(false)
        })
    })
})

describe('the node\'s challenges', () => {
    const channels = []

    beforeEach(() => {
        jest.useFakeTimers()
        container.settingsManager = settingsOf(ownKp)
    })

    afterEach(() => {
        for (const channel of channels.splice(0))
            channel.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    /**
     * @param {Keypair} kp - the listening node's key
     * @param {string} dialler - key in the connection's pubkey header
     * @returns {IncomingChannel}
     */
    function listen(kp, dialler) {
        container.settingsManager = settingsOf(kp)
        const channel = new IncomingChannel(openSocket(), dialler)
        channels.push(channel)
        return channel
    }

    /**
     * @param {Keypair} kp - the dialling node's key
     * @param {string} listener - key of the peer it dials
     * @returns {OutgoingChannel}
     */
    function dial(kp, listener) {
        container.settingsManager = settingsOf(kp)
        const channel = new OutgoingChannel(listener, 'ws://peer.test:30347')
        channels.push(channel)
        return channel
    }

    test('a listening node names itself first and the dialler second', () => {
        const channel = listen(ownKp, Y)
        const challengeId = idOf(channel.authPayload)
        expect(challengeId).toMatch(uuidPattern)
        expect(channel.authPayload).toBe(peerText(X, Y, challengeId))
    })

    test('a dialling node names the peer it dialled first and itself second', () => {
        const channel = dial(ownKp, Y)
        expect(channel.type).toBe(OUTGOING)
        const challengeId = idOf(channel.authPayload)
        expect(challengeId).toMatch(uuidPattern)
        expect(channel.authPayload).toBe(peerText(Y, X, challengeId))
    })

    test('a dialling node makes a new challenge on every connect', () => {
        const channel = dial(ownKp, Y)
        const first = channel.authPayload
        channel.__connect()
        expect(channel.authPayload).not.toBe(first)
        expect(channel.authPayload).toBe(peerText(Y, X, idOf(channel.authPayload)))
    })

    test('every connection gets its own id', () => {
        expect(listen(ownKp, Y).authPayload).not.toBe(listen(ownKp, Y).authPayload)
    })

    test('each challenge is a text the other end of the same connection signs', () => {
        const peerKp = Keypair.random()
        //this node listens and the peer dialled: the peer signs on its outgoing channel to this node
        expect(isSignable(OUTGOING, X, peerKp.publicKey(), listen(ownKp, peerKp.publicKey()).authPayload)).toBe(true)
        //this node dialled: the peer signs on its incoming channel from this node
        expect(isSignable(INCOMING, X, peerKp.publicKey(), dial(ownKp, peerKp.publicKey()).authPayload)).toBe(true)
    })

    test('two updated nodes complete the handshake both ways, and a challenge is refused on another connection', () => {
        const peerKp = Keypair.random()
        const requests = new HandshakeRequestHandler()
        const responses = new HandshakeResponseHandler()
        //this node dials the peer
        const outgoing = dial(ownKp, peerKp.publicKey())
        const peerIncoming = listen(peerKp, X)
        //the peer answers this node's challenge on its incoming channel
        container.settingsManager = settingsOf(peerKp)
        const peerAnswer = requests.handle(peerIncoming, {data: {payload: outgoing.authPayload}})
        //this node answers the peer's challenge on its outgoing channel
        container.settingsManager = settingsOf(ownKp)
        const ownAnswer = requests.handle(outgoing, {data: {payload: peerIncoming.authPayload}})

        responses.handle(outgoing, {data: peerAnswer.data})
        responses.handle(peerIncoming, {data: ownAnswer.data})
        expect(outgoing.isValidated).toBe(true)
        expect(peerIncoming.isValidated).toBe(true)

        //a text for another pair of keys is refused
        const other = listen(ownKp, Z)
        expect(() => requests.handle(other, {data: {payload: peerIncoming.authPayload}})).toThrow('Handshake text refused')
    })
})

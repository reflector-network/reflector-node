/*eslint-disable no-undef */
const fs = require('fs')
const os = require('os')
const path = require('path')
const {Keypair} = require('@stellar/stellar-sdk')
const {v4: uuidv4} = require('uuid')
const {ContractTypes} = require('@reflector/reflector-shared')
const ChannelTypes = require('../../../src/ws-server/channels/channel-types')
const MessageTypes = require('../../../src/ws-server/handlers/message-types')
const {oldShape, orchestratorText, orchestratorLockText, peerText} = require('../../../src/ws-server/handshake-texts')

const createTempHome = () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflector-handlers-test-'))
    const logsDir = path.join(tmpDir, 'logs')
    fs.mkdirSync(logsDir, {recursive: true})
    return {tmpDir, logsDir}
}

describe('HandshakeRequestHandler', () => {
    const own = Keypair.random()
    const peer = Keypair.random().publicKey()
    const id = uuidv4()
    const orchestratorChannel = {type: ChannelTypes.ORCHESTRATOR, pubkey: null}
    const outgoingChannel = {type: ChannelTypes.OUTGOING, pubkey: peer} //this node dialled the peer
    const incomingChannel = {type: ChannelTypes.INCOMING, pubkey: peer} //the peer dialled this node
    let handler
    let container

    beforeEach(() => {
        jest.resetModules()
        container = require('../../../src/domain/container')
        const HandshakeRequestHandler = require('../../../src/ws-server/handlers/handshake-request-handler')
        handler = new HandshakeRequestHandler()
        container.settingsManager = {appConfig: {keypair: own, publicKey: own.publicKey()}}
    })

    test('allows all channel types and anonymous access', () => {
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.OUTGOING, ChannelTypes.INCOMING, ChannelTypes.ORCHESTRATOR])
        expect(handler.allowAnonymous).toBe(true)
    })

    test.each([
        ['the orchestrator text on the orchestrator connection', orchestratorChannel, orchestratorText(id)],
        ['the orchestrator lock text on the orchestrator connection', orchestratorChannel, orchestratorLockText(id)],
        ['the old shape on the orchestrator connection', orchestratorChannel, oldShape(id)],
        ['the peer text of a connection it dialled', outgoingChannel, peerText(peer, own.publicKey(), id)],
        ['the old shape on a connection it dialled', outgoingChannel, oldShape(id)],
        ['the peer text of a connection dialled to it', incomingChannel, peerText(own.publicKey(), peer, id)],
        ['the old shape on a connection dialled to it', incomingChannel, oldShape(id)]
    ])('signs %s with the node key', (_name, channel, text) => {
        const result = handler.handle(channel, {data: {payload: text}})

        expect(result.type).toBe(MessageTypes.HANDSHAKE_RESPONSE)
        expect(own.verify(Buffer.from(text), Buffer.from(result.data.signature, 'hex'))).toBe(true)
    })

    test.each([
        ['a peer text in the wrong order', incomingChannel, peerText(peer, own.publicKey(), id)],
        ['the orchestrator text on a peer connection', incomingChannel, orchestratorText(id)],
        ['a peer text on the orchestrator connection', orchestratorChannel, peerText(own.publicKey(), peer, id)],
        ['a long text with the old prefix', outgoingChannel, 'reflector-node' + 'other-text-'.repeat(500)],
        ['a text that is not a string', incomingChannel, {text: oldShape(id)}]
    ])('refuses %s, and the error does not carry the text', (_name, channel, text) => {
        let error = null
        try {
            handler.handle(channel, {data: {payload: text}})
        } catch (err) {
            error = err
        }
        expect(error).toBeInstanceOf(Error)
        //the channel replies with this message and logs it: nothing of the text comes back or reaches the log
        expect(error.message).toBe('Handshake text refused')
        expect(error.stack).not.toContain(id)
        expect(error.stack).not.toContain('other-text')
    })

    test('throws when payload is missing', () => {
        expect(() => handler.handle(incomingChannel, {data: {}})).toThrow('Payload is required')
    })
})

describe('HandshakeResponseHandler', () => {
    let handler
    let channel
    let keypair

    beforeEach(() => {
        jest.resetModules()
        const HandshakeResponseHandler = require('../../../src/ws-server/handlers/handshake-response-handler')
        handler = new HandshakeResponseHandler()
        keypair = Keypair.random()
        channel = {
            pubkey: keypair.publicKey(),
            authPayload: 'payload-to-auth',
            close: jest.fn(),
            validated: jest.fn()
        }
    })

    test('allows outgoing and incoming channels with anonymous access', () => {
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.OUTGOING, ChannelTypes.INCOMING])
        expect(handler.allowAnonymous).toBe(true)
    })

    test('valid signature calls validated', () => {
        const signature = Buffer.from(keypair.sign(Buffer.from(channel.authPayload))).toString('hex')
        handler.handle(channel, {data: {signature}})

        expect(channel.validated).toHaveBeenCalled()
        expect(channel.close).not.toHaveBeenCalled()
    })

    test('invalid signature closes channel, does not validate and throws', () => {
        expect(() => handler.handle(channel, {data: {signature: '00'}})).toThrow('Invalid signature')

        expect(channel.close).toHaveBeenCalledWith(1008, 'Invalid signature', true)
        expect(channel.validated).not.toHaveBeenCalled()
    })

    test('signature over a different payload is rejected', () => {
        const signature = Buffer.from(keypair.sign(Buffer.from('some-other-payload'))).toString('hex')
        expect(() => handler.handle(channel, {data: {signature}})).toThrow('Invalid signature')
        expect(channel.validated).not.toHaveBeenCalled()
    })

    test('missing data closes channel and throws', () => {
        expect(() => handler.handle(channel, {})).toThrow('Signature is required')

        expect(channel.close).toHaveBeenCalledWith(1008, 'Invalid signature', true)
        expect(channel.validated).not.toHaveBeenCalled()
    })
})

describe('StateHandler', () => {
    const moduleDir = path.resolve(__dirname, '../../../src')
    let StateHandler
    let runnerManager
    let subscriptionsRunnerClass
    let container

    beforeEach(() => {
        jest.resetModules()
        container = require('../../../src/domain/container')
        runnerManager = {
            all: jest.fn()
        }

        subscriptionsRunnerClass = class SubscriptionsRunner {}
        jest.doMock(path.join(moduleDir, 'domain', 'runners', 'runner-manager.js'), () => runnerManager)
        jest.doMock(path.join(moduleDir, 'domain', 'runners', 'subscriptions-runner.js'), () => subscriptionsRunnerClass)

        StateHandler = require('../../../src/ws-server/handlers/state-handler')
    })

    test('allows only outgoing channel without anonymous access', () => {
        const handler = new StateHandler()
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.OUTGOING])
        expect(handler.allowAnonymous).toBe(false)
    })

    test('broadcasts signatures and sync data when state is READY', () => {
        const welcomeRunner = {broadcastSignatureTo: jest.fn()}
        const syncRunner = new subscriptionsRunnerClass()
        syncRunner.broadcastSignatureTo = jest.fn()
        syncRunner.broadcastSyncData = jest.fn()
        syncRunner.sendSyncDataTo = jest.fn()
        runnerManager.all.mockReturnValue([welcomeRunner, syncRunner])
        container.tradesManager = {sendTradesData: jest.fn()}

        const handler = new StateHandler()
        handler.handle({pubkey: 'pubkey'}, {data: {state: require('../../../src/domain/nodes/node-states').READY}})

        expect(welcomeRunner.broadcastSignatureTo).toHaveBeenCalledWith('pubkey')
        expect(syncRunner.broadcastSignatureTo).toHaveBeenCalledWith('pubkey')
        expect(syncRunner.sendSyncDataTo).toHaveBeenCalledWith('pubkey')
        expect(syncRunner.broadcastSyncData).not.toHaveBeenCalled()
        expect(container.tradesManager.sendTradesData).toHaveBeenCalledWith('pubkey')
    })

    test('throws when state is unsupported', () => {
        const handler = new StateHandler()
        expect(() => handler.handle({}, {data: {state: 999}})).toThrow('State 999 is not supported')
        expect(() => handler.handle({}, {data: {state: 7}})).toThrow('State 7 is not supported')
    })

    test('does not put a state that is not a number into the error', () => {
        const handler = new StateHandler()
        expect(() => handler.handle({}, {data: {state: 'x'.repeat(1000)}})).toThrow(/^Unknown state is not supported$/)
    })
})

describe('StatisticsRequestHandler', () => {
    const moduleDir = path.resolve(__dirname, '../../../src')
    let StatisticsRequestHandler
    let statisticsManager

    beforeEach(() => {
        jest.resetModules()
        statisticsManager = {getStatistics: jest.fn(() => ({nodes: 1}))}
        jest.doMock(path.join(moduleDir, 'domain', 'statistics-manager.js'), () => statisticsManager)
        StatisticsRequestHandler = require('../../../src/ws-server/handlers/statistics-request-handler')
    })

    test('allows orchestrator channel with anonymous access', () => {
        const handler = new StatisticsRequestHandler()
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.ORCHESTRATOR])
        expect(handler.allowAnonymous).toBe(true)
    })

    test('returns values from statistics manager', () => {
        const handler = new StatisticsRequestHandler()
        expect(handler.handle()).toEqual({nodes: 1})
        expect(statisticsManager.getStatistics).toHaveBeenCalled()
    })
})

describe('SyncHandler', () => {
    const moduleDir = path.resolve(__dirname, '../../../src')
    let SyncHandler
    let getManager
    let mockManager

    beforeEach(() => {
        jest.resetModules()
        mockManager = {trySetRawSyncData: jest.fn()}
        getManager = jest.fn(() => mockManager)
        jest.doMock(path.join(moduleDir, 'domain', 'subscriptions', 'subscriptions-data-manager.js'), () => ({getManager}))
        jest.doMock('@reflector/reflector-shared', () => ({ContractTypes}))
        SyncHandler = require('../../../src/ws-server/handlers/sync-handler')
    })

    test('allows outgoing and incoming channels without anonymous access', () => {
        const handler = new SyncHandler()
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.OUTGOING, ChannelTypes.INCOMING])
        expect(handler.allowAnonymous).toBe(false)
    })

    test('forwards SUBSCRIPTIONS sync data to subscriptions manager, charged to the peer that sent it', () => {
        const handler = new SyncHandler()
        const syncData = {type: ContractTypes.SUBSCRIPTIONS, contractId: 'id', value: 123}
        handler.handle({pubkey: 'peer'}, {data: syncData})

        expect(getManager).toHaveBeenCalledWith('id')
        //the pending sync-data quota is per sender, so a handler that dropped the key would pool every peer into one
        expect(mockManager.trySetRawSyncData).toHaveBeenCalledWith(syncData, 'peer')
    })

    test('returns without throwing when the frame carries no usable data', () => {
        const handler = new SyncHandler()
        for (const data of [undefined, null, 'nope', 42, []])
            expect(() => handler.handle({}, {data})).not.toThrow()
        expect(getManager).not.toHaveBeenCalled()
    })

    test('ignores sync data for a contract this node does not run', () => {
        getManager.mockReturnValue(undefined)
        const handler = new SyncHandler()

        expect(() => handler.handle({pubkey: 'peer'}, {data: {type: ContractTypes.SUBSCRIPTIONS, contractId: 'unknown'}})).not.toThrow()
        expect(mockManager.trySetRawSyncData).not.toHaveBeenCalled()
    })
})

describe('GatewaysGetHandler and GatewaysPostHandler', () => {
    const moduleDir = path.resolve(__dirname, '../../../src')
    let GatewaysGetHandler
    let GatewaysPostHandler
    let settingsManager
    let nonceManager
    let sharedMock

    beforeEach(() => {
        jest.resetModules()
        settingsManager = {
            appConfig: {publicKey: 'NODE_PUBLIC_KEY'},
            gateways: {urls: ['https://example.com'], challenge: 'challenge'},
            setGateways: jest.fn()
        }

        nonceManager = {
            getNonce: jest.fn().mockReturnValue(0),
            setNonce: jest.fn(),
            nonceTypes: {GATEWAYS: 'gateways'}
        }

        sharedMock = {
            getDataHash: jest.fn((data) => `hash-${data}`),
            verifySignature: jest.fn(() => true)
        }

        jest.doMock(path.join(moduleDir, 'domain', 'container.js'), () => ({settingsManager}))
        jest.doMock(path.join(moduleDir, 'ws-server', 'nonce-manager.js'), () => nonceManager)
        jest.doMock('@reflector/reflector-shared', () => sharedMock)

        const handlers = require('../../../src/ws-server/handlers/gateways-handler')
        GatewaysGetHandler = handlers.GatewaysGetHandler
        GatewaysPostHandler = handlers.GatewaysPostHandler
    })

    test('allows orchestrator channel with anonymous access', () => {
        const getHandler = new GatewaysGetHandler()
        const postHandler = new GatewaysPostHandler()
        expect(getHandler.allowedChannelTypes).toEqual([ChannelTypes.ORCHESTRATOR])
        expect(getHandler.allowAnonymous).toBe(true)
        expect(postHandler.allowedChannelTypes).toEqual([ChannelTypes.ORCHESTRATOR])
        expect(postHandler.allowAnonymous).toBe(true)
    })

    test('returns gateway metadata when the request is valid', () => {
        const handler = new GatewaysGetHandler()
        const payload = 'gateways?nonce=1'
        const result = handler.handle({}, {
            data: {
                signature: 'signature',
                data: {payload}
            }
        })

        expect(result).toEqual({urls: ['https://example.com'], challenge: 'challenge', signedOnly: false})
        expect(sharedMock.verifySignature).toHaveBeenCalled()
        expect(nonceManager.setNonce).toHaveBeenCalledWith('gateways', 1)
    })

    test('takes gateways?nonce=N, the form the orchestrator sends', () => {
        const handler = new GatewaysGetHandler()
        const result = handler.handle({}, {data: {signature: 'signature', data: {payload: 'gateways?nonce=7'}}})

        expect(result).toEqual({urls: ['https://example.com'], challenge: 'challenge', signedOnly: false})
        expect(nonceManager.setNonce).toHaveBeenCalledWith('gateways', 7)
    })

    test('takes the form with more query parameters', () => {
        const handler = new GatewaysGetHandler()
        handler.handle({}, {data: {signature: 'signature', data: {payload: 'gateways?a=1&nonce=5'}}})

        expect(nonceManager.setNonce).toHaveBeenCalledWith('gateways', 5)
    })

    test.each([
        ['nonce=7'],
        ['gatewaysX?nonce=7'],
        ['gateways/x?nonce=7'],
        [{nonce: 7}]
    ])('refuses any other text before the nonce is read or stored: %j', payload => {
        const handler = new GatewaysGetHandler()

        expect(() => handler.handle({}, {data: {signature: 'signature', data: {payload}}})).toThrow()
        expect(sharedMock.verifySignature).not.toHaveBeenCalled()
        expect(nonceManager.getNonce).not.toHaveBeenCalled()
        expect(nonceManager.setNonce).not.toHaveBeenCalled()
    })

    test('refuses gateways? without a nonce', () => {
        const handler = new GatewaysGetHandler()

        expect(() => handler.handle({}, {data: {signature: 'signature', data: {payload: 'gateways?a=1'}}})).toThrow()
        expect(nonceManager.setNonce).not.toHaveBeenCalled()
    })

    test('reports the configured list, never the routing subset that passed validation', () => {
        settingsManager.gateways = {urls: [], configuredUrls: ['ftp://plain.example.com'], challenge: 'challenge', gatewayValidationKey: 'k'}
        const handler = new GatewaysGetHandler()
        const result = handler.handle({}, {
            data: {
                signature: 'signature',
                data: {payload: 'gateways?nonce=1'}
            }
        })

        expect(result).toEqual({urls: ['ftp://plain.example.com'], challenge: 'challenge', signedOnly: false, unusable: true})
    })

    test('the reply carries the stored signedOnly flag, a boolean', () => {
        const handler = new GatewaysGetHandler()
        settingsManager.gateways = {urls: ['https://gw.example.com'], configuredUrls: ['https://gw.example.com'], challenge: 'challenge', signedOnly: true}
        const reply = handler.handle({}, {data: {signature: 'signature', data: {payload: 'gateways?nonce=1'}}})
        expect(reply).toStrictEqual({urls: ['https://gw.example.com'], challenge: 'challenge', signedOnly: true})
    })

    test('the reply carries the list and the challenge, never a key', () => {
        const handler = new GatewaysGetHandler()
        const reply = () => handler.handle({}, {
            data: {
                signature: 'signature',
                data: {payload: 'gateways?nonce=1'}
            }
        })
        //both keys sit next to the list in the settings
        const keys = {gatewayValidationKey: 'key-one-value', gatewaySigningKey: 'key-two-value'}
        const replies = []

        settingsManager.gateways = {urls: ['https://gw.example.com'], configuredUrls: ['https://gw.example.com'], challenge: 'challenge', ...keys}
        replies.push(reply())
        expect(replies[0]).toStrictEqual({urls: ['https://gw.example.com'], challenge: 'challenge', signedOnly: false})

        settingsManager.gateways = {urls: [], configuredUrls: ['ftp://gw.example.com'], challenge: 'challenge', ...keys}
        replies.push(reply())
        expect(replies[1]).toStrictEqual({urls: ['ftp://gw.example.com'], challenge: 'challenge', signedOnly: false, unusable: true})

        settingsManager.gateways = {urls: null, configuredUrls: [], challenge: 'challenge', ...keys}
        replies.push(reply())
        expect(replies[2]).toStrictEqual({urls: [], challenge: 'challenge', signedOnly: false})

        expect(JSON.stringify(replies)).not.toMatch(/key-one-value|key-two-value/)
    })

    test('accepts valid gateway post and applies new gateway values', () => {
        const handler = new GatewaysPostHandler()
        const payload = {nonce: 1, urls: ['https://new.example.com'], challenge: 'new-challenge'}

        handler.handle({}, {data: {signature: 'signature', data: payload}})

        expect(settingsManager.setGateways).toHaveBeenCalledWith({urls: payload.urls, challenge: payload.challenge, signedOnly: undefined})
        expect(nonceManager.setNonce).toHaveBeenCalledWith('gateways', 1)
    })

    test('a post with a signedOnly that is not a boolean reaches setGateways unchanged, and its refusal throws out of the handler', () => {
        const handler = new GatewaysPostHandler()
        const payload = {nonce: 1, urls: ['https://new.example.com'], challenge: 'new-challenge', signedOnly: 'yes'}
        settingsManager.setGateways.mockImplementation(() => {
            throw new Error('Gateway signedOnly must be a boolean')
        })

        expect(() => handler.handle({}, {data: {signature: 'signature', data: payload}})).toThrow('Gateway signedOnly must be a boolean')

        expect(settingsManager.setGateways).toHaveBeenCalledTimes(1)
        expect(settingsManager.setGateways.mock.calls[0][0].signedOnly).toBe('yes')
    })

    test('passes the signedOnly flag of the post to setGateways', () => {
        const handler = new GatewaysPostHandler()
        const payload = {nonce: 1, urls: ['https://new.example.com'], challenge: 'new-challenge', signedOnly: true}

        handler.handle({}, {data: {signature: 'signature', data: payload}})

        expect(settingsManager.setGateways).toHaveBeenCalledWith({urls: payload.urls, challenge: payload.challenge, signedOnly: true})
    })
})

describe('PriceSyncHandler', () => {
    let handler
    let container

    beforeEach(() => {
        jest.resetModules()
        const PriceSyncHandler = require('../../../src/ws-server/handlers/price-sync-handler')
        handler = new PriceSyncHandler()
        container = require('../../../src/domain/container')
        container.tradesManager = {addSyncData: jest.fn()}
    })

    test('allows only incoming channel without anonymous access', () => {
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.INCOMING])
        expect(handler.allowAnonymous).toBe(false)
    })

    test('delegates price sync data to trades manager', () => {
        const syncData = {price: 123}
        handler.handle({pubkey: 'pubkey'}, {data: syncData})

        expect(container.tradesManager.addSyncData).toHaveBeenCalledWith('pubkey', syncData)
    })
})

describe('LogTokenHandler', () => {
    let tmpDir
    let container
    let handler

    beforeEach(() => {
        jest.resetModules()
        tmpDir = createTempHome().tmpDir
        container = require('../../../src/domain/container')
        container.homeDir = tmpDir
        const LogTokenHandler = require('../../../src/ws-server/handlers/log-token-handler')
        handler = new LogTokenHandler()
    })

    afterEach(() => {
        if (tmpDir && fs.existsSync(tmpDir))
            fs.rmSync(tmpDir, {recursive: true, force: true})
    })

    test('allows orchestrator channel with anonymous access', () => {
        expect(handler.allowedChannelTypes).toEqual([ChannelTypes.ORCHESTRATOR])
        expect(handler.allowAnonymous).toBe(true)
    })

    test('writes the token to <home>/promtail/token', () => {
        const token = 'ab'.repeat(32)
        handler.handle({}, {data: {token}})
        const tokenPath = path.join(tmpDir, 'promtail', 'token')
        expect(fs.readFileSync(tokenPath, 'utf8')).toBe(token)
        expect(fs.existsSync(`${tokenPath}.tmp`)).toBe(false)
    })

    test('replaces an existing token', () => {
        handler.handle({}, {data: {token: 'ab'.repeat(32)}})
        handler.handle({}, {data: {token: 'cd'.repeat(32)}})
        expect(fs.readFileSync(path.join(tmpDir, 'promtail', 'token'), 'utf8')).toBe('cd'.repeat(32))
    })

    test('rejects a malformed token and writes nothing', () => {
        expect(() => handler.handle({}, {data: {token: 'not-a-token'}})).toThrow('Invalid log token')
        expect(() => handler.handle({}, {data: {}})).toThrow('Invalid log token')
        expect(fs.existsSync(path.join(tmpDir, 'promtail', 'token'))).toBe(false)
    })
})

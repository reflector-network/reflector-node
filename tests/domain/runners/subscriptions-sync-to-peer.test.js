/*eslint-disable no-undef */
jest.mock('../../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(() => Promise.resolve()), sendTo: jest.fn()}))
jest.mock('../../../src/domain/subscriptions/subscriptions-data-manager', () => {
    const managers = {}
    return {
        addManager: jest.fn(contractId => managers[contractId] || (managers[contractId] = {lastSyncData: null})),
        removeManager: jest.fn(),
        getManager: jest.fn(contractId => managers[contractId] || (managers[contractId] = {lastSyncData: null}))
    }
})

const {ContractTypes} = require('@reflector/reflector-shared')
const nodesManager = require('../../../src/domain/nodes/nodes-manager')
const {getManager} = require('../../../src/domain/subscriptions/subscriptions-data-manager')
const MessageTypes = require('../../../src/ws-server/handlers/message-types')
const SubscriptionsRunner = require('../../../src/domain/runners/subscriptions-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const PEER = 'GPEER'
const plain = {timestamp: 1_700_000_100, hash: 'abc', items: []}

beforeEach(() => {
    jest.clearAllMocks()
    getManager(CONTRACT_ID).lastSyncData = null
})

test('sendSyncDataTo sends the last sync data to that peer only, in the broadcast message', async () => {
    const lastSyncData = {toPlainObject: () => plain, hashBase64: 'abc'}
    getManager(CONTRACT_ID).lastSyncData = lastSyncData
    const runner = new SubscriptionsRunner(CONTRACT_ID)

    runner.sendSyncDataTo(PEER)
    await runner.broadcastSyncData()

    expect(nodesManager.sendTo).toHaveBeenCalledTimes(1)
    expect(nodesManager.broadcast).toHaveBeenCalledTimes(1)
    const [pubkey, message] = nodesManager.sendTo.mock.calls[0]
    expect(pubkey).toBe(PEER)
    expect(message).toEqual({
        type: MessageTypes.SYNC,
        data: {type: ContractTypes.SUBSCRIPTIONS, contractId: CONTRACT_ID, ...plain}
    })
    //the message of a broadcast is the same
    expect(nodesManager.broadcast.mock.calls[0][0]).toEqual(message)
})

test('sendSyncDataTo does not broadcast', () => {
    getManager(CONTRACT_ID).lastSyncData = {toPlainObject: () => plain}
    new SubscriptionsRunner(CONTRACT_ID).sendSyncDataTo(PEER)

    expect(nodesManager.broadcast).not.toHaveBeenCalled()
})

test('sendSyncDataTo sends nothing without sync data', () => {
    new SubscriptionsRunner(CONTRACT_ID).sendSyncDataTo(PEER)

    expect(nodesManager.sendTo).not.toHaveBeenCalled()
    expect(nodesManager.broadcast).not.toHaveBeenCalled()
})

test('an oversized map is not sent on READY or at the tick', async () => {
    const huge = {timestamp: 1_700_000_100, data: {syncData: {1: {lastNotification: 1, lastPrice: '1'}}}, pad: 'x'.repeat(1024 * 1024)}
    getManager(CONTRACT_ID).lastSyncData = {toPlainObject: () => huge, hashBase64: 'abc'}
    const runner = new SubscriptionsRunner(CONTRACT_ID)

    runner.sendSyncDataTo(PEER)
    await runner.broadcastSyncData()

    expect(nodesManager.sendTo).not.toHaveBeenCalled()
    expect(nodesManager.broadcast).not.toHaveBeenCalled()
})

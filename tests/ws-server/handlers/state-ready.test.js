/*eslint-disable no-undef */
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({
    broadcast: jest.fn(() => Promise.resolve()),
    sendTo: jest.fn(() => Promise.resolve()),
    getUnsentBytes: jest.fn(() => 0),
    getConnectedNodes: jest.fn(() => [])
}))

const path = require('path')
const {stopTradesManagersAfterEach} = require('../../helpers/stop-trades-managers')
const nodesManager = require('../../../src/domain/nodes/nodes-manager')
const logger = require('../../../src/logger')
const TradesManager = require('../../../src/domain/prices/trades-manager')
const NodeStates = require('../../../src/domain/nodes/node-states')

const minute = 60 * 1000
const fiveMiB = 5 * 1024 * 1024

stopTradesManagersAfterEach(TradesManager)

describe('a peer\'s READY is answered once per connection, and a backfill once a minute', () => {
    const moduleDir = path.resolve(__dirname, '../../../src')
    let StateHandler
    let runnerManager
    let SubscriptionsRunnerClass
    let welcomeRunner
    let syncRunner
    let tradesManager
    let container
    const ready = {data: {state: NodeStates.READY}}

    function channel(pubkey = 'peer-A') {
        return {pubkey, __ws: {id: `ws-${Math.random()}`}}
    }

    beforeEach(() => {
        jest.useFakeTimers()
        jest.setSystemTime(1_800_000_000_000)
        jest.resetModules()
        runnerManager = {all: jest.fn()}
        SubscriptionsRunnerClass = class SubscriptionsRunner {}
        jest.doMock(path.join(moduleDir, 'domain', 'runners', 'runner-manager.js'), () => runnerManager)
        jest.doMock(path.join(moduleDir, 'domain', 'runners', 'subscriptions-runner.js'), () => SubscriptionsRunnerClass)
        welcomeRunner = {broadcastSignatureTo: jest.fn()}
        syncRunner = new SubscriptionsRunnerClass()
        syncRunner.broadcastSignatureTo = jest.fn()
        syncRunner.broadcastSyncData = jest.fn()
        syncRunner.sendSyncDataTo = jest.fn()
        runnerManager.all.mockReturnValue([welcomeRunner, syncRunner])
        tradesManager = {sendTradesData: jest.fn()}
        container = require('../../../src/domain/container')
        container.tradesManager = tradesManager
        StateHandler = require('../../../src/ws-server/handlers/state-handler')
    })

    afterEach(() => {
        jest.useRealTimers()
    })

    test('100 READY frames on one socket are answered once', () => {
        const handler = new StateHandler()
        const ch = channel()
        for (let i = 0; i < 100; i++)
            handler.handle(ch, ready)
        expect(welcomeRunner.broadcastSignatureTo).toHaveBeenCalledTimes(1)
        expect(syncRunner.broadcastSignatureTo).toHaveBeenCalledTimes(1)
        expect(syncRunner.sendSyncDataTo).toHaveBeenCalledTimes(1)
        expect(tradesManager.sendTradesData).toHaveBeenCalledTimes(1)
        expect(logger.warn).not.toHaveBeenCalled()
        expect(logger.info).not.toHaveBeenCalled()
    })

    test('a second READY on the same socket is counted in the sender\'s summary line', () => {
        const {resetPeerRefusals} = require('../../../src/domain/nodes/peer-refusals')
        const freshLogger = require('../../../src/logger')
        const handler = new StateHandler()
        const ch = channel('peer-R')
        for (let i = 0; i < 5; i++)
            handler.handle(ch, ready)
        expect(freshLogger.debug.mock.calls.filter(call => call[0]?.msg === 'Refused peer data')).toHaveLength(0)
        jest.advanceTimersByTime(minute)
        const lines = freshLogger.debug.mock.calls.map(call => call[0]).filter(line => line?.msg === 'Refused peer data')
        expect(lines).toHaveLength(1)
        expect(lines[0]).toMatchObject({node: 'peer-R', readyFrames: 4, frames: 0, reason: 'READY already answered on this connection'})
        resetPeerRefusals()
    })

    test('an honest first READY answers with signatures, sync data to that peer only, and a backfill', () => {
        const handler = new StateHandler()
        handler.handle(channel('peer-B'), ready)
        expect(welcomeRunner.broadcastSignatureTo).toHaveBeenCalledWith('peer-B')
        expect(syncRunner.broadcastSignatureTo).toHaveBeenCalledWith('peer-B')
        expect(syncRunner.sendSyncDataTo).toHaveBeenCalledWith('peer-B')
        expect(syncRunner.broadcastSyncData).not.toHaveBeenCalled()
        expect(tradesManager.sendTradesData).toHaveBeenCalledWith('peer-B')
    })

    test('a new socket is answered again', () => {
        const handler = new StateHandler()
        handler.handle(channel(), ready)
        handler.handle(channel(), ready)
        expect(welcomeRunner.broadcastSignatureTo).toHaveBeenCalledTimes(2)
        expect(syncRunner.sendSyncDataTo).toHaveBeenCalledTimes(2)
        expect(tradesManager.sendTradesData).toHaveBeenCalledTimes(2)
    })
})

describe('sendTradesData backfill bound', () => {
    let tm

    beforeEach(() => {
        jest.useFakeTimers()
        jest.setSystemTime(1_800_000_000_000)
        nodesManager.sendTo.mockClear()
        nodesManager.getUnsentBytes.mockReset()
        nodesManager.getUnsentBytes.mockReturnValue(0)
        logger.warn.mockClear()
        tm = new TradesManager()
        tm.__trades = {
            getAll: () => new Map([['exchanges_USD', new Map([[1_800_000_000_000, {
                toPlainObject: () => ({
                    assetsMap: {source: 'exchanges', baseAsset: {type: 2, code: 'USD'}, assets: [{type: 2, code: 'A'}]},
                    trades: [[{volume: '1', quoteVolume: '2', source: 'binance'}]]
                })
            }]])]])
        }
    })

    afterEach(() => {
        jest.useRealTimers()
    })

    test('a peer gets a backfill, then none within a minute, then one again', () => {
        expect(tm.sendTradesData('peer-A')).toBe(true)
        const sent = nodesManager.sendTo.mock.calls.length
        expect(sent).toBeGreaterThan(0)

        jest.advanceTimersByTime(minute - 1)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        expect(nodesManager.sendTo).toHaveBeenCalledTimes(sent)

        jest.advanceTimersByTime(1)
        expect(tm.sendTradesData('peer-A')).toBe(true)
        expect(nodesManager.sendTo).toHaveBeenCalledTimes(sent * 2)
    })

    test('another peer is not held back by the first', () => {
        expect(tm.sendTradesData('peer-A')).toBe(true)
        expect(tm.sendTradesData('peer-B')).toBe(true)
    })

    test('a socket holding 5 MiB unsent gets no backfill; the warning comes once a minute', () => {
        nodesManager.getUnsentBytes.mockReturnValue(fiveMiB)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        expect(nodesManager.sendTo).not.toHaveBeenCalled()
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(logger.warn).toHaveBeenCalledWith({
            msg: 'Price backfill skipped: the socket to the peer holds too much unsent data',
            pubkey: 'peer-A',
            unsent: fiveMiB
        })

        jest.advanceTimersByTime(minute)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        expect(logger.warn).toHaveBeenCalledTimes(2)
    })

    test('a skipped backfill does not use up the minute', () => {
        nodesManager.getUnsentBytes.mockReturnValue(fiveMiB)
        expect(tm.sendTradesData('peer-A')).toBe(false)
        nodesManager.getUnsentBytes.mockReturnValue(0)
        expect(tm.sendTradesData('peer-A')).toBe(true)
    })
})

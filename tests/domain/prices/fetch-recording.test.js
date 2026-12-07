/*eslint-disable no-undef */
const minute = 60 * 1000
const tick = 100_000 * minute
const now = tick + 15_000 //the price runner ticks 15 s into the minute
const self = 'self-node'
const rows = ({count}) => Array.from({length: count}, () => [[{volume: 5n, quoteVolume: 10n, source: 'binance'}]])
//a connector that answers, or fails when given an error, after so many milliseconds
const after = (ms, error) => options => new Promise((resolve, reject) =>
    setTimeout(() => (error ? reject(error) : resolve(rows(options))), ms))
const key = records => [{source: 'exchanges', baseAsset: 'USD', records}]
let scene = null

/**
 * @param {function(object): Promise<any>} getPriceData - the connector's fetch
 * @param {object} [gateways] - the node's gateway state
 * @returns {{tm: object, load: function(number=), records: function(): object[], restore: function()}}
 */
function setup(getPriceData, gateways = {urls: null}) {
    jest.resetModules()
    jest.doMock('../../../src/domain/data-sources-manager', () => ({get: () => ({name: 'exchanges', instance: {getPriceData}})}))
    jest.doMock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(() => Promise.resolve()), getConnectedNodes: () => [], sendTo: jest.fn()}))
    const container = require('../../../src/domain/container')
    const {Asset} = require('@reflector/reflector-shared')
    const AssetsMap = require('../../../src/domain/prices/assets-map')
    const TradesManager = require('../../../src/domain/prices/trades-manager')
    const fetchRecords = require('../../../src/domain/prices/fetch-records')
    const original = container.settingsManager
    const nodes = new Map([[self, {pubkey: self}]])
    container.settingsManager = {
        appConfig: {publicKey: self},
        config: {nodes},
        nodes,
        gateways,
        getSimSource: () => undefined,
        getPriceHeartbeat: () => 120 * minute
    }
    jest.useFakeTimers({now})
    const tm = new TradesManager()
    scene = {
        tm,
        load: timestamp => tm.__loadDataForAssetMap(new AssetsMap('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')]), timestamp),
        records: () => fetchRecords.getAll(),
        restore: () => {
            tm.stop()
            container.settingsManager = original
        }
    }
    return scene
}

afterEach(() => {
    scene?.restore()
    jest.useRealTimers()
    jest.dontMock('../../../src/domain/data-sources-manager')
    jest.dontMock('../../../src/domain/nodes/nodes-manager')
    jest.dontMock('../../../src/async-storage')
    jest.resetModules()
})

test('1. a fetch that answers is ok with its duration; while it runs there is no record, and a load without a tick writes none', async () => {
    const {load, records} = setup(after(6000))
    load(tick)
    await jest.advanceTimersByTimeAsync(5999)
    expect(records()).toEqual([])
    await jest.advanceTimersByTimeAsync(1)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 6000}]))
    load()
    await jest.advanceTimersByTimeAsync(6000)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 6000}]))
})

test('2. a connector that throws is failed with its duration', async () => {
    const {load, records} = setup(after(2000, new Error('rate limited')))
    load(tick)
    await jest.advanceTimersByTimeAsync(2000)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'failed', duration: 2000}]))
})

test('3. no usable gateway route is failed, without a connector call and without an error in the log', async () => {
    const getPriceData = jest.fn()
    const {load, records} = setup(getPriceData, {urls: []})
    const logger = require('../../../src/logger')
    logger.error.mockClear()
    load(tick)
    await jest.advanceTimersByTimeAsync(0)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'failed', duration: 0}]))
    expect(getPriceData).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
})

test('4. a fetch of just over a minute: the next tick waits for it, is served by the load that follows, and is ok and on time', async () => {
    let calls = 0
    const getPriceData = jest.fn(options => after(calls++ === 0 ? 65_000 : 6000)(options))
    const {load, records} = setup(getPriceData)
    load(tick)
    await jest.advanceTimersByTimeAsync(minute)
    load(tick + minute)
    expect(records()).toEqual([]) //the first load still runs, and a tick that waits is not recorded yet
    await jest.advanceTimersByTimeAsync(5000) //the first load returns and the load of the waiting tick starts
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 65_000}]))
    expect(getPriceData).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(6000)
    //5 s of waiting and 6 s of fetching: 11 s after its tick, well inside the 25 s
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 65_000}, {timestamp: tick + minute, outcome: 'ok', duration: 11_000}]))
})

test('5. fetches that always take longer than a minute keep their durations, the wait included', async () => {
    const getPriceData = jest.fn(after(70_000))
    const {load, records} = setup(getPriceData)
    load(tick)
    await jest.advanceTimersByTimeAsync(minute)
    load(tick + minute)
    await jest.advanceTimersByTimeAsync(minute)
    load(tick + 2 * minute) //the load of the second tick runs, nothing waits: the third tick waits
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 70_000}]))
    await jest.advanceTimersByTimeAsync(90_000)
    expect(records()).toEqual(key([
        {timestamp: tick, outcome: 'ok', duration: 70_000},
        {timestamp: tick + minute, outcome: 'ok', duration: 80_000}, //waited 10 s
        {timestamp: tick + 2 * minute, outcome: 'ok', duration: 90_000} //waited 20 s
    ]))
    expect(getPriceData).toHaveBeenCalledTimes(3)
})

test('6. a waiting tick that a newer tick replaces is skipped at that moment', async () => {
    const getPriceData = jest.fn(after(85_000))
    const {load, records} = setup(getPriceData)
    for (let i = 0; i < 4; i++) {
        load(tick + i * minute)
        await jest.advanceTimersByTimeAsync(minute)
    }
    //240 s in: the load of the third tick runs until 255 s and the fourth tick still waits; the fifth takes its place
    load(tick + 4 * minute)
    expect(records()).toEqual(key([
        {timestamp: tick, outcome: 'ok', duration: 85_000},
        {timestamp: tick + minute, outcome: 'ok', duration: 110_000},
        {timestamp: tick + 3 * minute, outcome: 'skipped'}
    ]))
    await jest.advanceTimersByTimeAsync(100_000)
    expect(records()).toEqual(key([
        {timestamp: tick, outcome: 'ok', duration: 85_000},
        {timestamp: tick + minute, outcome: 'ok', duration: 110_000},
        {timestamp: tick + 2 * minute, outcome: 'ok', duration: 135_000},
        {timestamp: tick + 3 * minute, outcome: 'skipped'},
        {timestamp: tick + 4 * minute, outcome: 'ok', duration: 100_000}
    ]))
    expect(getPriceData).toHaveBeenCalledTimes(4)
})

test('7. the fetch budget running out is failed, and ticks that find the key held by that unsettled call are skipped', async () => {
    const getPriceData = jest.fn(() => new Promise(() => {}))
    const {load, records} = setup(getPriceData)
    load(tick)
    await jest.advanceTimersByTimeAsync(minute)
    load(tick + minute) //waits; its load starts when the budget runs out at 90 s and finds the key held
    await jest.advanceTimersByTimeAsync(minute)
    load(tick + 2 * minute)
    await jest.advanceTimersByTimeAsync(0)
    expect(records()).toEqual(key([
        {timestamp: tick, outcome: 'failed', duration: 90_000},
        {timestamp: tick + minute, outcome: 'skipped'},
        {timestamp: tick + 2 * minute, outcome: 'skipped'}
    ]))
    expect(getPriceData).toHaveBeenCalledTimes(1)
})

test('8. loadTradesData loads every key with its tick, and a key that is no longer fetched loses its records', () => {
    const {tm, records} = setup(after(1000))
    const {Asset, ContractTypes} = require('@reflector/reflector-shared')
    const {settingsManager} = require('../../../src/domain/container')
    const fetchRecords = require('../../../src/domain/prices/fetch-records')
    settingsManager.config.contracts = new Map([['c1', {type: ContractTypes.ORACLE, contractId: 'c1', dataSource: 'exchanges', baseAsset: new Asset(2, 'USD')}]])
    settingsManager.getAssets = () => [new Asset(2, 'BTC')]
    fetchRecords.add({source: 'forex', baseAsset: new Asset(2, 'USD')}, tick - minute, 'ok', 900)
    fetchRecords.add({source: 'exchanges', baseAsset: new Asset(2, 'USD')}, tick - minute, 'ok', 6000)
    tm.__loadDataForAssetMap = jest.fn()
    tm.loadTradesData(tick)
    expect(tm.__loadDataForAssetMap.mock.calls.map(([assetsMap, timestamp]) => [assetsMap.source, timestamp])).toEqual([['exchanges', tick]])
    expect(records()).toEqual(key([{timestamp: tick - minute, outcome: 'ok', duration: 6000}]))
})

test('9. a call without a tick that waits behind a running load and is started later writes no record', async () => {
    let calls = 0
    const getPriceData = jest.fn(options => after(calls++ === 0 ? 65_000 : 6000)(options))
    const {load, records} = setup(getPriceData)
    load(tick)
    await jest.advanceTimersByTimeAsync(minute)
    load() //waits behind the load of the tick
    await jest.advanceTimersByTimeAsync(5000) //the load of the tick returns and the load of the waiting call starts
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 65_000}]))
    expect(getPriceData).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(55_000) //the load of the waiting call returned 49 s ago
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 65_000}]))
    load(tick + 2 * minute) //nothing runs any more: the load of the tick starts at once, with no wait to count
    await jest.advanceTimersByTimeAsync(6000)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'ok', duration: 65_000}, {timestamp: tick + 2 * minute, outcome: 'ok', duration: 6000}]))
    expect(getPriceData).toHaveBeenCalledTimes(3)
})

test('10. a throw before the load starts is recorded as failed with duration 0', async () => {
    //the load starts in runWithContext; here it throws before the connector is ever called
    jest.doMock('../../../src/async-storage', () => ({
        ...jest.requireActual('../../../src/async-storage'),
        runWithContext: () => {
            throw new Error('no context')
        }
    }))
    const getPriceData = jest.fn(after(6000))
    const {load, records} = setup(getPriceData)
    const logger = require('../../../src/logger')
    logger.error.mockClear()
    load(tick)
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'failed', duration: 0}]))
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({msg: 'Error loading trades data for source'}))
    await jest.advanceTimersByTimeAsync(6000)
    expect(getPriceData).not.toHaveBeenCalled()
    expect(records()).toEqual(key([{timestamp: tick, outcome: 'failed', duration: 0}]))
})

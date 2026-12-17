/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const AssetsMap = require('../../../src/domain/prices/assets-map')
const TradesManager = require('../../../src/domain/prices/trades-manager')
const {stopTradesManagersAfterEach} = require('../../helpers/stop-trades-managers')
const {getPricesForContract, getPricesForPair, getConcensusData, readSidesData} = require('../../../src/domain/prices/price-manager')
const {getServedAssets, resolveSide} = require('../../../src/domain/subscriptions/served-assets')
const logger = require('../../../src/logger')

stopTradesManagersAfterEach(TradesManager)

const decimals = 14
const minute = 60 * 1000

const nodes = [
    {pubkey: 'node1'},
    {pubkey: 'node2'},
    {pubkey: 'node3'}
]

function normalizeTradeData(data, toString) {
    function normalizeValue(value) {
        return toString ? value.toString() : BigInt(value)
    }
    return data.map(assetTradeData =>
        assetTradeData.map(({ts, ...tradeData}) => {//we need ts only for debugging purposes, so we can remove it from the data that we send to sync
            tradeData.volume = normalizeValue(tradeData.volume, toString)
            tradeData.quoteVolume = normalizeValue(tradeData.quoteVolume, toString)
            return tradeData
        })
    )
}

function setupContainer(pubkey) {
    const nodesMap = new Map(nodes.map(n => [n.pubkey, {pubkey: n.pubkey}]))
    container.settingsManager = {
        appConfig: {publicKey: pubkey},
        config: {
            nodes: new Set(nodes),
            decimals,
            contracts: new Map()
        },
        nodes: nodesMap,
        getDecimals: () => decimals,
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015'}),
        getContractConfig: (contractId) => container.settingsManager.config.contracts.get(contractId),
        getAssets: jest.fn((contractId) => {
            const contract = container.settingsManager.config.contracts.get(contractId)
            return [...contract.assets]
        }),
        getPriceHeartbeat: () => 2 * 60 * 60 * 1000
    }
}

/**
 * Feed identical trades data from all nodes into a trades manager
 */
function feedTradesData(key, assetsMap, timestamps, tradesFn) {
    jest.useFakeTimers({now: 6 * minute})
    const tm = new TradesManager()
    container.tradesManager = tm

    const plainMap = assetsMap.toPlainObject()
    for (const node of nodes) {
        const nodeData = {}
        nodeData[key] = {}
        for (const ts of timestamps) {
            const trades = []
            for (let i = 0; i < assetsMap.assets.length; i++) {
                trades.push(tradesFn(i, ts))
            }
            nodeData[key][ts] = {
                assetsMap: plainMap,
                trades: normalizeTradeData(trades, true)
            }
        }
        tm.addSyncData(node.pubkey, nodeData)
    }
    return tm
}

/**
 * Feed per-node trades data (different data per node)
 */
function feedPerNodeTradesData(key, assetsMap, timestamps, tradesFnPerNode) {
    jest.useFakeTimers({now: 6 * minute})
    const tm = new TradesManager()
    container.tradesManager = tm

    const plainMap = assetsMap.toPlainObject()
    for (const [nodeIdx, node] of nodes.entries()) {
        const nodeData = {}
        nodeData[key] = {}
        for (const ts of timestamps) {
            const trades = []
            for (let i = 0; i < assetsMap.assets.length; i++) {
                trades.push(tradesFnPerNode(nodeIdx, i, ts))
            }
            nodeData[key][ts] = {
                assetsMap: plainMap,
                trades: normalizeTradeData(trades, true)
            }
        }
        tm.addSyncData(node.pubkey, nodeData)
    }
    return tm
}

/**
 * Binance agrees in both minutes; bybit agrees in minute 5 only, every node has its own figure in minute 4
 * @param {number} nodeIdx - node index
 * @param {number} assetIndex - asset index
 * @param {number} ts - minute
 * @returns {object[]} one node's samples for one asset and minute
 */
function bybitNotAgreedInMinute4(nodeIdx, assetIndex, ts) {
    return [
        {volume: 100n, quoteVolume: 2n, source: 'binance'},
        {volume: ts === 4 * minute ? 100n + BigInt(nodeIdx) : 100n, quoteVolume: 2n, source: 'bybit'}
    ]
}

/**
 * One oracle on exchanges/USD makes the fixture key one this node reads, so peers register on arrival
 */
function listFixtureKey() {
    container.settingsManager.config.contracts.set('oracle', {
        type: ContractTypes.ORACLE,
        contractId: 'oracle',
        dataSource: 'exchanges',
        baseAsset: new Asset(2, 'USD'),
        assets: []
    })
}

//addSyncData builds the key list the way production does, so the list's error branch never runs here
beforeEach(() => {
    logger.error.mockClear()
})

afterEach(() => {
    expect(logger.error.mock.calls.filter(call => call[0]?.msg === 'Failed to build the local cache keys')).toHaveLength(0)
})

describe('getPricesForContract', () => {
    beforeEach(() => {
        setupContainer('node1')
    })

    test('computes prices for two assets with VWAP ordering', async () => {
        const assets = [new Asset(2, 'BTC'), new Asset(2, 'ETH')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        feedTradesData(key, assetsMap, timestamps, (assetIndex) => {
            //BTC = 50000, ETH = 3000 (scaled to 14 decimals)
            const prices = [50000n * (10n ** 14n), 3000n * (10n ** 14n)]
            return [{volume: prices[assetIndex], quoteVolume: 10n ** 14n, source: 'binance'}]
        })

        const {prices} = await getPricesForContract('contract1', timestamp)

        expect(prices).toHaveLength(2)
        expect(prices[0]).toBeGreaterThan(0n)
        expect(prices[1]).toBeGreaterThan(0n)
        //BTC price should be higher than ETH
        expect(prices[0]).toBeGreaterThan(prices[1])
    })

    test('computes VWAP price for single asset', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        //volume=100, quoteVolume=2 => VWAP = 100*10^14 / 2 = 50*10^14
        feedTradesData(key, assetsMap, timestamps, () => [{volume: 100n, quoteVolume: 2n, source: 'binance'}])

        const {prices} = await getPricesForContract('contract1', timestamp)

        expect(prices).toHaveLength(1)
        expect(prices[0]).toBeGreaterThan(0n)
    })

    test('throws when no trades data available', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        //mock getTradesData to return empty map (bypasses TimestampSyncItem timeout)
        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        tm.getTradesData = jest.fn().mockResolvedValue(new Map())
        container.tradesManager = tm

        await expect(getPricesForContract('contract1', 5 * minute))
            .rejects.toThrow('Trades data not found')
    })

    test('skips zero prices during aggregation and still computes from non-zero timestamps', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        //timestamp 4min has zero price, timestamp 5min has real price
        feedTradesData(key, assetsMap, timestamps, (assetIndex, ts) => {
            if (ts === 4 * minute)
                return [{volume: 0n, quoteVolume: 0n, source: 'binance'}]
            return [{volume: 50000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}]
        })

        const {prices} = await getPricesForContract('contract1', timestamp)
        expect(prices).toHaveLength(1)
        //should still produce a price from the non-zero timestamp
        expect(prices[0]).toBeGreaterThan(0n)
    })

    test('handles multiple sources per asset', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        feedTradesData(key, assetsMap, timestamps, () => [
            {volume: 50000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'},
            {volume: 50100n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'kraken'}
        ])

        const {prices} = await getPricesForContract('contract1', timestamp)
        expect(prices).toHaveLength(1)
        expect(prices[0]).toBeGreaterThan(0n)
    })

    test('handles oracle_beam contract type', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        container.settingsManager.config.contracts.set('beam1', {
            type: ContractTypes.ORACLE_BEAM,
            contractId: 'beam1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })

        feedTradesData(key, assetsMap, timestamps, () => [{volume: 50000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}])

        const {prices} = await getPricesForContract('beam1', timestamp)
        expect(prices).toHaveLength(1)
        expect(prices[0]).toBeGreaterThan(0n)
    })

    test('passes the tick timestamp to getAssets so expiry is evaluated at the agreed instant', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const timestamp = 5 * minute

        container.settingsManager.config.contracts.set('contract1', {
            type: ContractTypes.ORACLE,
            contractId: 'contract1',
            dataSource: 'exchanges',
            baseAsset,
            assets,
            decimals,
            timeframe: 2 * minute
        })
        feedTradesData('exchanges_USD', assetsMap, [4 * minute, 5 * minute], () => [{volume: 100n, quoteVolume: 2n, source: 'binance'}])

        await getPricesForContract('contract1', timestamp)

        expect(container.settingsManager.getAssets).toHaveBeenCalledWith('contract1', timestamp)
    })
})

describe('which rule a source gets', () => {
    beforeEach(() => {
        setupContainer('node1')
    })

    //own prices 100, 101 and 102; over two minutes 1,006 dollars for 10 coins
    const threeSources = () => [
        {volume: 300n, quoteVolume: 3n, source: 'a'},
        {volume: 101n, quoteVolume: 1n, source: 'b'},
        {volume: 102n, quoteVolume: 1n, source: 'c'}
    ]

    function feed(dataSource, baseAsset, assets, tradesFn, feeder = feedTradesData) {
        container.settingsManager.config.contracts.set('contract1', {type: ContractTypes.ORACLE, contractId: 'contract1', dataSource, baseAsset, assets, decimals, timeframe: 2 * minute})
        feeder(`${dataSource}_${baseAsset.code}`, new AssetsMap(dataSource, baseAsset, assets), [4 * minute, 5 * minute], tradesFn)
    }

    test('exchanges: all dollars over all coins', async () => {
        feed('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], threeSources)
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([10060000000000000n]) //the median would be 101
        expect(trail[0]).toMatchObject({asset: 'BTC', source: 'exchanges', rule: 'volume', price: 10060000000000000n, guard: 'kept all'})
        expect(trail[0].sources.map(s => [s.source, s.volume, s.quoteVolume])).toEqual([['a', 600n, 6n], ['b', 202n, 2n], ['c', 204n, 2n]])
    })

    //own prices 100, 100 and 110: the third is 10% from the median
    const oneTenPercentOff = () => [
        {volume: 300n, quoteVolume: 3n, source: 'a'},
        {volume: 100n, quoteVolume: 1n, source: 'b'},
        {volume: 110n, quoteVolume: 1n, source: 'c'}
    ]

    test('exchanges: the guard leaves out only beyond 15%', async () => {
        feed('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], oneTenPercentOff)
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([10200000000000000n]) //over two minutes 1,020 dollars for 10 coins
        expect(trail[0].guard).toBe('kept all')
    })

    //own prices 100, 100 and 116: the third is 16% from the median
    const oneSixteenPercentOff = () => [
        {volume: 300n, quoteVolume: 3n, source: 'a'},
        {volume: 100n, quoteVolume: 1n, source: 'b'},
        {volume: 116n, quoteVolume: 1n, source: 'c'}
    ]

    test('exchanges: an exchange more than 15% off is left out', async () => {
        feed('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], oneSixteenPercentOff)
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([10000000000000000n]) //over two minutes 800 dollars for 8 coins, without c
        expect(trail[0].guard).toBe('left out')
    })

    test('any other volume source keeps 4%', async () => {
        const baseAsset = new Asset(1, 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
        feed('pubnet', baseAsset, [new Asset(1, 'XLM')], oneTenPercentOff)
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([10000000000000000n]) //over two minutes 800 dollars for 8 coins, without c
        expect(trail[0].guard).toBe('left out')
    })

    test('forex keeps the median', async () => {
        feed('forex', new Asset(2, 'USD'), [new Asset(2, 'EUR')], threeSources)
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([10100000000000000n])
        expect(trail[0]).toMatchObject({asset: 'EUR', source: 'forex', rule: 'median', price: 10100000000000000n})
        expect(trail[0].sources.map(s => s.price)).toEqual([10000000000000000n, 10100000000000000n, 10200000000000000n])
    })

    test('a Stellar source, with its one figure per asset, publishes the number the median gave', async () => {
        const baseAsset = new Asset(1, 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
        feed('pubnet', baseAsset, [new Asset(1, 'XLM')], () => [{volume: 100n, quoteVolume: 2n}])
        const {prices} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toEqual([5000000000000000n])
    })

    test('an asset that is not active has no trail entry', async () => {
        const baseAsset = new Asset(2, 'USD')
        const assets = [new Asset(2, 'ETH'), new Asset(2, 'BTC')]
        feed('exchanges', baseAsset, assets, threeSources)
        //the first asset expired: the settings manager hands back null in its place
        container.settingsManager.getAssets = jest.fn(() => [null, assets[1]])
        const {prices, trail} = await getPricesForContract('contract1', 5 * minute)
        expect(prices).toHaveLength(2)
        expect(trail[0]).toBeNull()
        expect(trail[1]).toMatchObject({asset: 'BTC'})
    })

    test('a trail entry names the exchanges the nodes did not agree on', async () => {
        feed('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], bybitNotAgreedInMinute4, feedPerNodeTradesData)
        const {trail} = await getPricesForContract('contract1', 5 * minute)
        expect(trail[0].notAgreed).toEqual([{source: 'bybit', minutes: 1}])
        //bybit's figure of minute 5 only
        expect(trail[0].sources.find(s => s.source === 'bybit')).toMatchObject({volume: 100n})
    })
})

describe('getConcensusData', () => {
    beforeEach(() => {
        setupContainer('node1')
        listFixtureKey()
    })

    test('returns empty when no data available', async () => {
        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        tm.getTradesData = jest.fn().mockResolvedValue(new Map())
        container.tradesManager = tm

        const result = await getConcensusData('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], 5 * minute, 2 * minute)
        expect(result).toEqual([])
    })

    test('excludes source data that does not reach majority', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 5 * minute
        const timestamps = [4 * minute, 5 * minute]

        //node1 and node3 report price 100, node2 reports price 200
        //majority (2 out of 3) agrees on 100
        feedPerNodeTradesData(key, assetsMap, timestamps, (nodeIdx) => {
            const price = nodeIdx === 1 ? 200n * (10n ** 14n) : 100n * (10n ** 14n)
            return [{volume: price, quoteVolume: 10n ** 14n, source: 'binance'}]
        })

        const result = await getConcensusData('exchanges', baseAsset, assets, timestamp, 2 * minute)

        expect(result.length).toBeGreaterThan(0)
        //all returned data should have price 100 (the majority value)
        for (const timestampData of result) {
            for (const assetData of timestampData) {
                for (const trade of assetData) {
                    expect(trade.volume).toBe(100n * (10n ** 14n))
                }
            }
        }
    })

    test('zero-price sources do not count toward mask selection', async () => {
        const assets = [new Asset(2, 'BTC'), new Asset(2, 'ETH')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 3 * minute
        const timestamps = [2 * minute, 3 * minute]

        //all nodes agree: BTC has a real price, ETH has zero price
        feedTradesData(key, assetsMap, timestamps, (assetIndex) => {
            if (assetIndex === 0)
                return [{volume: 50000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}]
            return [{volume: 0n, quoteVolume: 0n, source: 'binance'}]
        })

        const result = await getConcensusData('exchanges', baseAsset, assets, timestamp, 2 * minute)

        //should still get consensus based on non-zero BTC data
        expect(result.length).toBeGreaterThan(0)
    })

    test('returns data when all nodes agree', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        const assetsMap = new AssetsMap('exchanges', baseAsset, assets)
        const key = 'exchanges_USD'

        const timestamp = 3 * minute
        const timestamps = [2 * minute, 3 * minute]

        feedTradesData(key, assetsMap, timestamps, () => [{volume: 42000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}])

        const result = await getConcensusData('exchanges', baseAsset, assets, timestamp, 2 * minute)

        expect(result.length).toBe(2) //2 timestamps within timeframe
        for (const timestampData of result) {
            expect(timestampData[0][0].volume).toBe(42000n * (10n ** 14n))
        }
    })

    test('skips timestamp when less than majority nodes report', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')

        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        container.tradesManager = tm

        //mock getTradesData to return only 1 node — below majority of 2
        tm.getTradesData = jest.fn().mockResolvedValue(new Map([
            ['node1', [[{volume: 100n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}]]]
        ]))

        const result = await getConcensusData('exchanges', baseAsset, assets, 3 * minute, minute)
        expect(result).toEqual([])
    })

    test('reports the exchanges this node held but the nodes did not agree on', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        feedPerNodeTradesData('exchanges_USD', new AssetsMap('exchanges', baseAsset, assets), [4 * minute, 5 * minute], (nodeIdx, assetIndex, ts) => [
            {volume: 100n, quoteVolume: 2n, source: 'binance'},
            //bybit: every node has its own figure in minute 4 and the same one in minute 5
            {volume: ts === 4 * minute ? 100n + BigInt(nodeIdx) : 100n, quoteVolume: 2n, source: 'bybit'}
        ])
        const report = {}
        const data = await getConcensusData('exchanges', baseAsset, assets, 5 * minute, 2 * minute, report)
        expect(report.notAgreed).toEqual([[{source: 'bybit', minutes: 1}]])
        expect(data.map(minuteData => minuteData[0].map(sample => sample.source))).toEqual([['binance'], ['binance', 'bybit']])
    })

    test('when nothing is agreed, every sample with volume this node held is reported, by name', async () => {
        const assets = [new Asset(2, 'BTC')]
        const baseAsset = new Asset(2, 'USD')
        feedPerNodeTradesData('exchanges_USD', new AssetsMap('exchanges', baseAsset, assets), [4 * minute, 5 * minute], (nodeIdx) => [
            {volume: 100n + BigInt(nodeIdx), quoteVolume: 2n, source: 'kraken'},
            {volume: 100n + BigInt(nodeIdx), quoteVolume: 2n, source: 'binance'},
            //agreed by everyone, but without volume it is not held
            {volume: 0n, quoteVolume: 0n, source: 'okx'}
        ])
        const report = {}
        const data = await getConcensusData('exchanges', baseAsset, assets, 5 * minute, 2 * minute, report)
        expect(data).toEqual([])
        expect(report.notAgreed).toEqual([[{source: 'binance', minutes: 2}, {source: 'kraken', minutes: 2}]])
    })

    test('a minute without a majority still counts what this node held, and an asset without anything gets an empty list', async () => {
        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        container.tradesManager = tm
        //only this node holds a row: no minute reaches a majority of 2
        tm.getTradesData = jest.fn().mockResolvedValue(new Map([
            ['node1', [[{volume: 100n, quoteVolume: 2n, source: 'binance'}], []]]
        ]))
        const report = {}
        const data = await getConcensusData('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC'), new Asset(2, 'ETH')], 3 * minute, 2 * minute, report)
        expect(data).toEqual([])
        expect(report.notAgreed).toEqual([[{source: 'binance', minutes: 2}], []])
    })

    test('when the log-only count throws, the data is the same as without a report and a warning is written', async () => {
        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        container.tradesManager = tm
        const args = ['exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')], 3 * minute, 2 * minute]
        const rows = () => [[{volume: 100n, quoteVolume: 2n, source: 'binance'}]]
        tm.getTradesData = jest.fn().mockResolvedValue(new Map(nodes.map(({pubkey}) => [pubkey, rows()])))
        const withoutReport = await getConcensusData(...args)
        expect(withoutReport).toHaveLength(2)

        //this node's sample throws the first time its source is read: the count reads it before the consensus does
        let reads = 0
        const sample = {
            volume: 100n,
            quoteVolume: 2n,
            get source() {
                if (reads++ === 0)
                    throw new Error('source unreadable')
                return 'binance'
            }
        }
        tm.getTradesData = jest.fn().mockResolvedValue(new Map([['node1', [[sample]]], ['node2', rows()], ['node3', rows()]]))
        logger.warn.mockClear()
        const report = {}
        expect(await getConcensusData(...args, report)).toEqual(withoutReport)
        expect(report).not.toHaveProperty('notAgreed')
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Price trail notAgreed failed', error: 'source unreadable'})
    })
})

describe('getPricesForPair', () => {
    beforeEach(() => {
        setupContainer('node1')
        listFixtureKey()
    })

    test('returns zero price when no data for either side', async () => {
        jest.useFakeTimers({now: 6 * minute})
        const tm = new TradesManager()
        tm.getTradesData = jest.fn().mockResolvedValue(new Map())
        container.tradesManager = tm

        const usd = new Asset(2, 'USD')
        const result = await getPricesForPair(
            {source: 'exchanges', asset: new Asset(2, 'ETH'), baseAsset: usd},
            {source: 'exchanges', asset: new Asset(2, 'BTC'), baseAsset: usd},
            3 * minute
        )

        expect(result.price).toBe(0n)
        expect(result.decimals).toBe(decimals)
    })

    test('returns precise value when quote asset is the source base asset', async () => {
        const baseAsset = new Asset(2, 'USD')
        const pairBase = new Asset(2, 'ETH')
        const ethMap = new AssetsMap('exchanges', baseAsset, [pairBase])
        const key = 'exchanges_USD'

        const timestamp = 3 * minute
        const timestamps = [2 * minute, 3 * minute]

        feedTradesData(key, ethMap, timestamps, () => [{volume: 3000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}, {volume: 3050n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'okx'}])

        //quote is USD which is the base asset for 'exchanges' — should use precise value 1
        const result = await getPricesForPair(
            {source: 'exchanges', asset: pairBase, baseAsset},
            {source: 'exchanges', asset: baseAsset, baseAsset},
            timestamp
        )

        expect(result.price).toBeGreaterThan(0n)
        expect(result.decimals).toBe(decimals)
        expect(result.trail.quote).toEqual({fixed: true, asset: 'USD'})
        expect(result.trail.base).toMatchObject({asset: 'ETH', source: 'exchanges', rule: 'volume'})
    })

    test('a forex side keeps the median, not the volume rule', async () => {
        const usd = new Asset(2, 'USD')
        const eur = new Asset(2, 'EUR')
        //a forex oracle of the config makes forex_USD a key the peers' items are kept for
        container.settingsManager.config.contracts.set('fx', {type: ContractTypes.ORACLE, contractId: 'fx', dataSource: 'forex', baseAsset: usd, assets: []})
        //own prices 100, 101 and 102: the median is 101, all dollars over all coins would be 100.6
        feedTradesData('forex_USD', new AssetsMap('forex', usd, [eur]), [2 * minute, 3 * minute], () => [
            {volume: 300n, quoteVolume: 3n, source: 'a'},
            {volume: 101n, quoteVolume: 1n, source: 'b'},
            {volume: 102n, quoteVolume: 1n, source: 'c'}
        ])

        //the quote side is USD, the forex base asset: its price is a fixed 1 (10^14). The cross price is quote / base:
        //10^14 * 10^14 / (101 * 10^14) = 10^14 / 101 = 990099009900 (integer division)
        const result = await getPricesForPair(
            {source: 'forex', asset: eur, baseAsset: usd},
            {source: 'forex', asset: usd, baseAsset: usd},
            3 * minute
        )

        expect(result.trail.base).toMatchObject({asset: 'EUR', source: 'forex', rule: 'median', price: 10100000000000000n})
        expect(result.trail.quote).toEqual({fixed: true, asset: 'USD'})
        expect(result.price).toBe(990099009900n)
    })

    test('returns precise value when base asset is the source base asset', async () => {
        const baseAsset = new Asset(2, 'USD')
        const quoteAsset = new Asset(2, 'BTC')
        const btcMap = new AssetsMap('exchanges', baseAsset, [quoteAsset])
        const key = 'exchanges_USD'

        const timestamp = 3 * minute
        const timestamps = [2 * minute, 3 * minute]

        feedTradesData(key, btcMap, timestamps, () => [{volume: 50000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}])

        //base is USD which is the base asset for 'exchanges' — should use precise value 1
        const result = await getPricesForPair(
            {source: 'exchanges', asset: baseAsset, baseAsset},
            {source: 'exchanges', asset: quoteAsset, baseAsset},
            timestamp
        )

        expect(result.price).toBeGreaterThan(0n)
        expect(result.decimals).toBe(decimals)
        expect(result.trail.base).toEqual({fixed: true, asset: 'USD'})
        expect(result.trail.quote).toMatchObject({asset: 'BTC', source: 'exchanges', rule: 'volume', notAgreed: []})
    })

    test('a side is priced against the base asset it carries, from the data fetched against that base asset', async () => {
        const eur = new Asset(2, 'EUR')
        const btc = new Asset(2, 'BTC')
        //the oracle of the source is priced in EUR
        container.settingsManager.config.contracts.get('oracle').baseAsset = eur
        feedTradesData('exchanges_EUR', new AssetsMap('exchanges', eur, [btc]), [2 * minute, 3 * minute],
            () => [{volume: 40000n * (10n ** 14n), quoteVolume: 10n ** 14n, source: 'binance'}])

        const result = await getPricesForPair(
            {source: 'exchanges', asset: eur, baseAsset: eur},
            {source: 'exchanges', asset: btc, baseAsset: eur},
            3 * minute
        )

        expect(result.trail.base).toEqual({fixed: true, asset: 'EUR'})
        expect(result.trail.quote).toMatchObject({asset: 'BTC', source: 'exchanges', rule: 'volume', price: 40000n * (10n ** 14n)})
        expect(result.price).toBe(40000n * (10n ** 14n))
    })
})

describe('readSidesData', () => {
    const usd = new Asset(2, 'USD')
    const btc = new Asset(2, 'BTC')
    const eth = new Asset(2, 'ETH')
    const eur = new Asset(2, 'EUR')
    const side = (source, asset, baseAsset = usd) => ({source, asset, baseAsset})
    const sample = (source, volume = 3000n * (10n ** 14n)) => ({volume, quoteVolume: 10n ** 14n, source})

    beforeEach(() => {
        setupContainer('node1')
        listFixtureKey()
        container.settingsManager.config.contracts.set('fx', {type: ContractTypes.ORACLE, contractId: 'fx', dataSource: 'forex', baseAsset: usd, assets: []})
    })

    /**
     * Feeds the same samples from every node for the exchanges and the forex source
     * @returns {TradesManager}
     */
    function feedTwoSources() {
        const tm = feedTradesData('exchanges_USD', new AssetsMap('exchanges', usd, [btc, eth]), [2 * minute, 3 * minute],
            i => [sample('binance', BigInt(30 + i) * (10n ** 16n)), sample('okx', BigInt(31 + i) * (10n ** 16n))])
        const forexMap = new AssetsMap('forex', usd, [eur]).toPlainObject()
        for (const {pubkey} of nodes)
            tm.addSyncData(pubkey, {
                forex_USD: {
                    [3 * minute]: {assetsMap: forexMap, trades: normalizeTradeData([[sample('a', 108n * (10n ** 12n)), sample('b', 110n * (10n ** 12n))]], true)}
                }
            })
        return tm
    }

    test('asks for each asset once, also for two subscriptions on it and for both forms of a Stellar asset', async () => {
        const passphrase = 'Public Global Stellar Network ; September 2015'
        const aqua = new Asset(1, 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA')
        const usdc = new Asset(1, 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
        const served = getServedAssets({contracts: new Map([['pub', {type: ContractTypes.ORACLE, dataSource: 'pubnet', baseAsset: usdc, assets: [aqua]}]])}, () => passphrase)
        const tm = new TradesManager()
        tm.getTradesData = jest.fn().mockResolvedValue(new Map())
        container.tradesManager = tm

        const sides = [
            side('exchanges', btc),
            side('exchanges', new Asset(2, 'BTC')), //a second subscription on the same asset
            side('exchanges', usd), //the base asset counts as 1, nothing is read for it
            side('exchanges', eth),
            resolveSide(served, {source: 'pubnet', asset: aqua}),
            resolveSide(served, {source: 'pubnet', asset: new Asset(1, aqua.toOracleContractAsset(passphrase).code)})
        ]
        const data = await readSidesData(sides, 3 * minute)

        expect(tm.getTradesData.mock.calls.map(([source, base, assets, timestamp]) =>
            [source, base.code, assets.map(a => a.code), timestamp])).toEqual([
            ['exchanges', 'USD', ['BTC', 'ETH'], 3 * minute],
            ['pubnet', usdc.code, [aqua.code], 3 * minute]
        ])
        expect([...data.keys()]).toEqual(['exchanges_USD', `pubnet_${usdc.code}`])
        expect(data.get('exchanges_USD').assets.map(a => a.code)).toEqual(['BTC', 'ETH'])
    })

    test('reads nothing when every side is the base asset of its source or there is no side', async () => {
        const tm = new TradesManager()
        tm.getTradesData = jest.fn()
        container.tradesManager = tm

        expect((await readSidesData([side('exchanges', usd), side('exchanges', usd)], 3 * minute)).size).toBe(0)
        expect((await readSidesData([], 3 * minute)).size).toBe(0)
        expect(tm.getTradesData).not.toHaveBeenCalled()
    })

    test('the order of the sides does not change the result', async () => {
        feedTwoSources()
        const sides = [side('exchanges', eth), side('forex', eur), side('exchanges', btc), side('exchanges', usd)]

        const forward = await readSidesData(sides, 3 * minute)
        const backward = await readSidesData([...sides].reverse(), 3 * minute)

        expect([...backward.keys()]).toEqual([...forward.keys()])
        expect(backward).toEqual(forward)
        expect(forward.get('exchanges_USD').rows).toHaveLength(1)
        expect(forward.get('exchanges_USD').rows[0].map(row => row.length)).toEqual([2, 2])
    })

    test('a pair over two sources gets the same price with and without prepared data', async () => {
        const tm = feedTwoSources()
        const base = side('forex', eur)
        const quote = side('exchanges', btc)

        const own = await getPricesForPair(base, quote, 3 * minute)
        //the prepared data also holds an asset this pair does not use
        const data = await readSidesData([base, quote, side('exchanges', eth)], 3 * minute)
        const spy = jest.spyOn(tm, 'getTradesData')
        const prepared = await getPricesForPair(base, quote, 3 * minute, data)

        expect(own.price).toBeGreaterThan(0n)
        expect(prepared).toEqual(own)
        expect(own.trail.base).toMatchObject({asset: 'EUR', source: 'forex', rule: 'median'})
        expect(own.trail.quote).toMatchObject({asset: 'BTC', source: 'exchanges', rule: 'volume'})
        //with prepared data the pair reads nothing itself
        expect(spy).not.toHaveBeenCalled()
    })

    test('a pair with an asset that was not read throws', async () => {
        feedTwoSources()
        const data = await readSidesData([side('exchanges', btc)], 3 * minute)

        await expect(getPricesForPair(side('exchanges', eth), side('exchanges', usd), 3 * minute, data))
            .rejects.toThrow('The data of ETH (exchanges) was not read for the round')
        await expect(getPricesForPair(side('forex', eur), side('exchanges', usd), 3 * minute, data))
            .rejects.toThrow('The data of EUR (forex) was not read for the round')
    })

    test('a node that lacks samples the others share gets ROUND_DATA_NOT_HELD and no data for any side', async () => {
        //node2 and node3 share the samples of both assets; this node (node1) holds nothing
        feedPerNodeTradesData('exchanges_USD', new AssetsMap('exchanges', usd, [btc, eth]), [3 * minute],
            nodeIdx => (nodeIdx === 0 ? [] : [sample('binance')]))

        await expect(readSidesData([side('exchanges', btc), side('exchanges', eth)], 3 * minute))
            .rejects.toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 2, minutes: [3 * minute]})
    })
})

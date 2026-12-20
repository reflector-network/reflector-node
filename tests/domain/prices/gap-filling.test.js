/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const dataSourcesManager = require('../../../src/domain/data-sources-manager')
const nodesManager = require('../../../src/domain/nodes/nodes-manager')
const AssetsMap = require('../../../src/domain/prices/assets-map')
const Trades = require('../../../src/domain/prices/trades-cache')
const TradesManager = require('../../../src/domain/prices/trades-manager')
const {stopTradesManagersAfterEach} = require('../../helpers/stop-trades-managers')
const {getConcensusData} = require('../../../src/domain/prices/price-manager')
const logger = require('../../../src/logger')

stopTradesManagersAfterEach(TradesManager)

const minute = 60 * 1000
const T0 = 1000 * minute
const self = 'self-node'
const peerA = 'peer-a'
const peerB = 'peer-b'
const usd = new Asset(2, 'USD')
const [btc, eth, xrp] = ['BTC', 'ETH', 'XRP'].map(code => new Asset(2, code))
const key = 'exchanges_USD'

/**
 * @param {string} source - exchange
 * @param {number} volume - base volume; the quote volume is twice as much
 * @returns {{volume: bigint, quoteVolume: bigint, source: string}}
 */
function trade(source, volume) {
    return {volume: BigInt(volume), quoteVolume: BigInt(volume) * 2n, source}
}

/**
 * @param {Asset[]} assets - assets of the map
 * @returns {AssetsMap}
 */
function makeMap(assets) {
    return new AssetsMap('exchanges', usd, [...assets])
}

describe('gaps in a node\'s own fetch', () => {
    let nowSpy
    let now
    let dataSource
    let originalInstance
    let originalBroadcast
    let broadcasts
    let requests
    let minuteRow
    let tm

    beforeEach(() => {
        now = T0 + 24 * 1000 //inside the sync window of T0
        nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now)
        const pubkeys = [self, peerA, peerB]
        container.settingsManager = {
            appConfig: {publicKey: self},
            config: {
                nodes: new Map(pubkeys.map(p => [p, {pubkey: p}])),
                contracts: new Map([['oracle', {contractId: 'oracle', type: ContractTypes.ORACLE, dataSource: 'exchanges', baseAsset: usd}]])
            },
            nodes: new Map(pubkeys.map(p => [p, {pubkey: p}])),
            getAssets: () => [],
            getPriceHeartbeat: () => 2 * 60 * 60 * 1000,
            getSimSource: () => undefined
        }
        dataSource = dataSourcesManager.get('exchanges')
        originalInstance = dataSource.instance
        originalBroadcast = nodesManager.broadcast
        broadcasts = []
        requests = []
        nodesManager.broadcast = message => broadcasts.push(JSON.parse(JSON.stringify(message)))
        //the connector answers with one row per asked minute, oldest first, the row of a minute being minuteRow(ts)
        minuteRow = () => []
        dataSource.instance = {
            getPriceData: ({count}) => {
                requests.push({count})
                const current = Math.floor(now / minute) * minute
                return Promise.resolve(Array.from({length: count}, (_, j) => minuteRow(current - (count - 1 - j) * minute)))
            }
        }
        tm = new TradesManager()
        container.tradesManager = tm
        logger.warn.mockClear()
    })

    afterEach(() => {
        nowSpy.mockRestore()
        dataSource.instance = originalInstance
        nodesManager.broadcast = originalBroadcast
    })

    /**
     * Runs one fetch of the exchanges map at the given moment
     * @param {number} at - the moment of the fetch
     * @param {Asset[]} [assets] - assets of the map
     */
    async function fetchAt(at, assets = [btc, eth]) {
        now = at
        await tm.loadTradesDataForSource(makeMap(assets))
    }

    /**
     * @param {number} timestamp - minute
     * @returns {Array} this node's rows for the minute, one per asset of the map it was fetched with
     */
    function ownRows(timestamp) {
        const item = tm.__trades.getAll().get(key).get(timestamp)
        return item.trades.map(row => row.map(entry => ({...entry})))
    }

    /**
     * @param {number} timestamp - minute
     * @param {object[]} entries - exchange samples of BTC
     * @returns {object} a PRICE_SYNC payload of one minute of the map [BTC] as a peer sends it
     */
    function peerPayload(timestamp, entries) {
        return {
            [key]: {
                [timestamp]: {
                    assetsMap: {source: 'exchanges', baseAsset: {type: 2, code: 'USD'}, assets: [{type: 2, code: 'BTC'}]},
                    trades: [entries.map(e => ({volume: e.volume.toString(), quoteVolume: e.quoteVolume.toString(), source: e.source}))]
                }
            }
        }
    }

    const sent = message => Object.keys(message.data[key]).map(Number)

    test('a failed exchange minute is filled by the next fetch and sent again', async () => {
        const failed = T0 - minute
        minuteRow = ts => (ts === failed ? [[trade('okx', 7)], []] : [[trade('binance', 5), trade('okx', 7)], []])
        await fetchAt(T0 + 24 * 1000)
        expect(ownRows(failed)[0]).toEqual([trade('okx', 7)])

        minuteRow = () => [[trade('binance', 5), trade('okx', 7)], []]
        await fetchAt(T0 + minute + 24 * 1000)

        expect(ownRows(failed)[0]).toEqual([trade('okx', 7), trade('binance', 5)])
        //only the new minute and the completed one go out, the older minute first
        expect(sent(broadcasts[1])).toEqual([failed, T0 + minute])
        expect(broadcasts[1].data[key][failed].trades[0]).toEqual([
            {volume: '7', quoteVolume: '14', source: 'okx'},
            {volume: '5', quoteVolume: '10', source: 'binance'}
        ])
    })

    test('a sample with volume is never changed, neither by other figures nor by zeros', async () => {
        const minuteHeld = T0 - minute
        minuteRow = () => [[trade('binance', 5), trade('okx', 0)], []]
        await fetchAt(T0 + 24 * 1000)

        //binance now reports other figures, okx has volume this time
        minuteRow = () => [[trade('binance', 99), trade('okx', 3)], []]
        await fetchAt(T0 + minute + 24 * 1000)
        expect(ownRows(minuteHeld)[0]).toEqual([trade('binance', 5), trade('okx', 3)])

        //zeros, and nothing at all, take nothing away
        minuteRow = () => [[trade('binance', 0)], []]
        await fetchAt(T0 + 2 * minute + 24 * 1000)
        expect(ownRows(minuteHeld)[0]).toEqual([trade('binance', 5), trade('okx', 3)])
    })

    test('a minute without gaps is not sent again', async () => {
        minuteRow = () => [[trade('binance', 5)], [trade('okx', 7)]]
        await fetchAt(T0 + 24 * 1000)
        const held = tm.__trades.getAll().get(key).get(T0 - minute)

        //the second fetch asks for the minutes again: the held ones are complete, and the figures it lacks fill nothing
        minuteRow = ts => (ts === T0 ? [[trade('binance', 5)], [trade('okx', 7)]] : [[], []])
        await fetchAt(T0 + minute + 24 * 1000)

        expect(sent(broadcasts[1])).toEqual([T0 + minute])
        expect(tm.__trades.getAll().get(key).get(T0 - minute)).toBe(held)
    })

    test('assets added or expired between two fetches stay with their own figures', async () => {
        const first = T0 - minute
        minuteRow = () => [[trade('binance', 5)], [trade('binance', 8)]]
        await fetchAt(T0 + 24 * 1000, [btc, eth])

        //ETH has left the map and XRP has come; BTC has a gap
        minuteRow = ts => (ts === first ? [[trade('okx', 2)], [trade('okx', 4)]] : [[trade('binance', 5), trade('okx', 2)], [trade('okx', 4)]])
        await fetchAt(T0 + minute + 24 * 1000, [btc, xrp])

        const item = tm.__trades.getAll().get(key).get(first)
        expect(item.assetsMap.assets.map(a => a.code)).toEqual(['BTC', 'ETH', 'XRP'])
        expect(ownRows(first)).toEqual([
            [trade('binance', 5), trade('okx', 2)],
            [trade('binance', 8)], //ETH is not in the new map and keeps what it had
            [trade('okx', 4)] //XRP is matched by its code, not by its place in the new map
        ])
    })

    test('exchanges asks for 5 minutes, forex and pubnet for 1, an empty cache for 15', async () => {
        await fetchAt(T0 + 24 * 1000)
        await fetchAt(T0 + minute + 24 * 1000)
        await fetchAt(T0 + minute + 40 * 1000) //nothing new has completed
        expect(requests.map(r => r.count)).toEqual([15, 5])

        const asked = []
        const spy = jest.spyOn(dataSourcesManager, 'get').mockImplementation(name => ({
            name,
            instance: {
                getPriceData: ({count}) => {
                    asked.push({name, count})
                    return Promise.resolve(Array.from({length: count}, () => [[trade('src', 1)]]))
                }
            }
        }))
        try {
            for (const source of ['forex', 'pubnet']) {
                now = T0 + 24 * 1000
                await tm.loadTradesDataForSource(new AssetsMap(source, usd, [btc]))
                now = T0 + minute + 24 * 1000
                await tm.loadTradesDataForSource(new AssetsMap(source, usd, [btc]))
            }
        } finally {
            spy.mockRestore()
        }
        expect(asked).toEqual([
            {name: 'forex', count: 15}, {name: 'forex', count: 1},
            {name: 'pubnet', count: 15}, {name: 'pubnet', count: 1}
        ])
    })

    test('with a heartbeat of 3 minutes it asks for the 3 minutes the cache keeps, and an older minute is not sent again', async () => {
        container.settingsManager.getPriceHeartbeat = () => 3 * minute
        minuteRow = () => [[trade('binance', 5)], [trade('okx', 7)]]
        await fetchAt(T0 + 24 * 1000)
        await fetchAt(T0 + minute + 24 * 1000)
        await fetchAt(T0 + 2 * minute + 24 * 1000)
        expect(requests.map(r => r.count)).toEqual([3, 3, 3])
        expect(sent(broadcasts[1])).toEqual([T0 + minute])
        expect(sent(broadcasts[2])).toEqual([T0 + 2 * minute])
        expect([...tm.__trades.getAll().get(key).keys()]).toHaveLength(3)
    })

    test('an older minute the node does not hold is pushed and sent, before the newest minute', async () => {
        minuteRow = () => [[trade('binance', 5)], [trade('binance', 8)]]
        await fetchAt(T0 + 24 * 1000)
        const dropped = T0 - 2 * minute
        tm.__trades.__trades.get(self).__deleteItem(key, dropped)
        expect(tm.__trades.hasData(self, key, dropped)).toBe(false)

        await fetchAt(T0 + minute + 24 * 1000)

        expect(tm.__trades.hasData(self, key, dropped)).toBe(true)
        expect(ownRows(dropped)[0]).toEqual([trade('binance', 5)])
        expect(sent(broadcasts[1])).toEqual([dropped, T0 + minute])
    })

    test('with several frames, the filled minutes are in the frames before the newest minute', async () => {
        //1000 assets with two samples each make a minute of about 180 KB, so five minutes do not fit one frame
        const many = Array.from({length: 1000}, (_, i) => new Asset(2, 'ASSET' + i))
        const big = value => many.map(() => [value])
        minuteRow = () => big(trade('binance', 1234567890123456))
        await fetchAt(T0 + 24 * 1000, many)

        //the next fetch completes four held minutes and adds the newest one
        const framesBefore = broadcasts.length
        minuteRow = () => many.map(() => [trade('binance', 1234567890123456), trade('okx', 1234567890123456)])
        await fetchAt(T0 + minute + 24 * 1000, many)

        const frames = broadcasts.slice(framesBefore)
        expect(frames.length).toBeGreaterThan(1)
        const order = frames.flatMap(sent)
        expect(order).toHaveLength(5)
        expect(order).toEqual([...order].sort((a, b) => a - b))
        expect(order[order.length - 1]).toBe(T0 + minute)
        //the newest minute is not in a frame that comes before the frame of a filled minute
        expect(frames.findIndex(frame => sent(frame).includes(T0 + minute))).toBe(frames.length - 1)
    })

    test('a peer that gets the completed minute replaces the one it held', async () => {
        const failed = T0 - minute
        minuteRow = ts => (ts === failed ? [[trade('okx', 7)]] : [[trade('binance', 5), trade('okx', 7)]])
        await fetchAt(T0 + 24 * 1000, [btc])
        tm.addSyncData(peerA, broadcasts[0].data)
        const readPeer = () => tm.__trades.getTradesData(key, failed, [btc]).get(peerA)
        expect(readPeer()).toEqual([[trade('okx', 7)]])

        minuteRow = () => [[trade('binance', 5), trade('okx', 7)]]
        await fetchAt(T0 + minute + 24 * 1000, [btc])
        tm.addSyncData(peerA, broadcasts[1].data)

        expect(readPeer()).toEqual([[trade('okx', 7), trade('binance', 5)]])
        expect(tm.__trades.getTradesData(key, T0 + minute, [btc]).get(peerA)).toEqual([[trade('binance', 5), trade('okx', 7)]])
    })

    test('a connector that returns fewer rows than asked fills nothing', async () => {
        const failed = T0 - minute
        minuteRow = ts => (ts === failed ? [[trade('okx', 7)], []] : [[trade('binance', 5), trade('okx', 7)], []])
        await fetchAt(T0 + 24 * 1000)

        //four rows for five minutes: the dates of the older ones are not certain
        const full = dataSource.instance.getPriceData
        dataSource.instance = {getPriceData: options => full({count: options.count - 1})}
        minuteRow = () => [[trade('binance', 5), trade('okx', 7)], []]
        await fetchAt(T0 + minute + 24 * 1000)

        expect(ownRows(failed)[0]).toEqual([trade('okx', 7)])
        expect(sent(broadcasts[1])).toEqual([T0 + minute])
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Data source returned an unexpected number of rows', expected: 5, received: 4
        }))
    })

    test('a fill that arrives with the newest minute is in the round that waits for that minute', async () => {
        const previous = T0 - minute
        const okx = trade('okx', 7)
        const binance = trade('binance', 5)
        //this node's request for the minute before the round failed for binance, the two peers got it
        minuteRow = ts => (ts === previous ? [[okx]] : [[binance, okx]])
        await fetchAt(previous + 24 * 1000, [btc])
        tm.addSyncData(peerA, peerPayload(previous, [binance, okx]))
        tm.addSyncData(peerB, peerPayload(previous, [binance, okx]))

        //the round of two minutes begins to wait for the newest one
        now = T0 + 24 * 1000
        const round = getConcensusData('exchanges', usd, [btc], T0, 2 * minute)

        //this node's next fetch fills the older minute, and the peers send the newest one
        minuteRow = () => [[binance, okx]]
        await tm.loadTradesDataForSource(makeMap([btc]))
        tm.addSyncData(peerA, peerPayload(T0, [binance, okx]))
        tm.addSyncData(peerB, peerPayload(T0, [binance, okx]))

        const result = await round
        expect(result).toEqual([[[binance, okx]], [[binance, okx]]])
    })
})

describe('fillGaps of the cache', () => {
    const ts = T0

    beforeEach(() => {
        container.settingsManager = {
            appConfig: {publicKey: self},
            nodes: new Map([[self, {pubkey: self}]]),
            getPriceHeartbeat: () => 2 * 60 * 60 * 1000
        }
    })

    test('it returns null and stores nothing when no sample was missing, or nothing new came', () => {
        const trades = new Trades()
        const held = trades.push(self, key, makeMap([btc]), ts, [[trade('binance', 5)]])

        expect(trades.fillGaps(self, key, makeMap([btc]), ts, [[trade('binance', 9)]])).toBeNull()
        expect(trades.fillGaps(self, key, makeMap([btc]), ts, [[trade('okx', 0)]])).toBeNull()
        expect(trades.fillGaps(self, key, makeMap([btc]), ts + minute, [[trade('okx', 3)]])).toBeNull() //not held
        expect(trades.__trades.get(self).__trades.get(key).get(ts)).toBe(held)
    })

    test('it keeps the byte accounting of a bounded cache right: the bytes of a fill are those of a fresh push of the merged item', () => {
        const trades = new Trades()
        trades.push(peerA, key, makeMap([btc]), ts, [[trade('binance', 0)]])
        const filled = trades.fillGaps(peerA, key, makeMap([btc]), ts, [[trade('binance', 5)]])
        expect(filled.trades[0]).toEqual([trade('binance', 5)])
        expect(trades.__trades.get(peerA).__itemBytes.size).toBe(1)

        const fresh = new Trades()
        fresh.push(peerA, key, makeMap([btc]), ts, [[trade('binance', 5)]])
        expect(fresh.__trades.get(peerA).bytes).toBeGreaterThan(0)
        expect(trades.__trades.get(peerA).bytes).toBe(fresh.__trades.get(peerA).bytes)
    })
})

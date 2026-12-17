/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const {getPricesForContract, getRoundData, getConcensusData} = require('../../../src/domain/prices/price-manager')
const logger = require('../../../src/logger')

const minute = 60 * 1000
const roundEnd = 5 * minute
const newestMinute = roundEnd
const nodeKeys = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']
const baseAsset = new Asset(2, 'USD')
const exchangeNames = Array.from({length: 10}, (_, i) => 'ex' + i)

/**
 * A fixed pseudo-random generator (mulberry32), so every run of a test uses the same numbers.
 * @param {number} seed - the start of the sequence
 * @returns {function(): number} the next number in [0, 1)
 */
function random(seed) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6D2B79F5) >>> 0
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/**
 * @param {Array} list - the items
 * @param {function(): number} next - the generator
 * @returns {Array} a shuffled copy
 */
function shuffled(list, next) {
    const copy = [...list]
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1))
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
    }
    return copy
}

/**
 * One node's reports of a source: per minute, per asset, the samples.
 * @param {object} [options] - the shape and the prices of the market
 * @param {number} [options.assets] - number of assets
 * @param {string[]} [options.exchanges] - the exchanges
 * @param {number} [options.minutes] - number of minutes
 * @param {function(number, number, number): number} [options.price] - (minute, asset, exchange) -> price
 * @returns {Array<Array<Array<{source: string, volume: bigint, quoteVolume: bigint}>>>}
 */
function market({assets = 40, exchanges = exchangeNames, minutes = 5, price = () => 1} = {}) {
    return Array.from({length: minutes}, (_, m) => Array.from({length: assets}, (_a, a) => exchanges.map((source, e) => {
        //the last exchange is thin
        const coins = e === 9 ? 1000 : 100000
        return {source, volume: BigInt(Math.round(coins * price(m, a, e) * 1e6)), quoteVolume: BigInt(coins * 1e6)}
    })))
}

/**
 * @param {number} bump - how far the thin exchange trades up in the last minute
 * @returns {Array} a market where asset 0 trades at 1.00, and its thin exchange trades `bump` higher in the last minute
 */
function thinExchangeUp(bump) {
    return market({price: (m, a, e) => (a === 0 && m === 4 && e === 9 ? 1 + bump : 1)})
}

/**
 * @param {Array} table - a node's reports
 * @param {function(number, number, number): boolean} pick - (minute, asset, exchange) -> whether the sample differs
 * @returns {Array} a copy in which every picked sample has other figures than the original
 */
function differOn(table, pick) {
    return table.map((minuteRows, m) => minuteRows.map((assetRows, a) => assetRows.map((sample, e) =>
        (pick(m, a, e) ? {...sample, volume: sample.volume + 1n} : {...sample}))))
}

const allButTheThinSample = (m, a, e) => a === 0 && !(m === 4 && e === 9)

/**
 * Sets up one node's view of the cluster. `reports` has what every node sent, per data source; a node that sent
 * nothing for a source is null there, and a null minute is a minute the node sent no row for.
 * @param {string} me - the node that runs
 * @param {Object<string, Object<string, (Array|null)>>} reports - data source -> node -> its table
 * @param {object} [options] - what else the node knows
 * @param {string[]} [options.nodes] - the nodes of the config, in the order of the config
 * @param {Asset[]} [options.assets] - the assets of the contract
 */
function viewOf(me, reports, {nodes = nodeKeys, assets = Array.from({length: 40}, (_, i) => new Asset(2, 'A' + i))} = {}) {
    container.settingsManager = {
        appConfig: {publicKey: me},
        nodes: new Map(nodes.map(pubkey => [pubkey, {pubkey}])),
        getContractConfig: () => ({contractId: 'c', type: ContractTypes.ORACLE, dataSource: 'exchanges', baseAsset, timeframe: roundEnd}),
        getAssets: () => assets,
        getDecimals: () => 14
    }
    container.tradesManager = {
        getTradesData: (source, _base, _assets, timestamp) => Promise.resolve(new Map(Object.entries(reports[source] || {})
            .map(([pubkey, table]) => [pubkey, table ? (table[timestamp / minute - 1] ?? null) : null])))
    }
}

/**
 * @param {string} me - the node that runs
 * @param {Object<string, (Array|null)>} tables - every node's table of the exchanges source
 * @param {object} [options] - see viewOf
 * @returns {Promise<{price: string, all: string}>} the price of asset 0 with four decimals, and every price
 */
async function priceOn(me, tables, options) {
    viewOf(me, {exchanges: tables}, options)
    const {prices} = await getPricesForContract('c', roundEnd)
    return {price: (Number(prices[0]) / 1e14).toFixed(4), all: prices.join()}
}

/**
 * Runs every honest node (n1 to n(7 - differing)) against a market in which the last `differing` nodes report other
 * figures on the picked samples.
 * @param {Array} table - what the honest nodes see
 * @param {number} differing - number of nodes that differ
 * @param {function(number, number, number): boolean} pick - the samples they differ on
 * @returns {Promise<string[]>} the distinct prices of asset 0
 */
async function priceOf(table, differing, pick) {
    const other = differOn(table, pick)
    const tables = Object.fromEntries(nodeKeys.map((pubkey, i) => [pubkey, i >= nodeKeys.length - differing ? other : table]))
    const prices = new Set()
    for (const pubkey of nodeKeys.slice(0, nodeKeys.length - differing))
        prices.add((await priceOn(pubkey, tables)).price)
    return [...prices]
}

beforeEach(() => {
    jest.clearAllMocks()
})

describe('the price a node signs when other nodes report other figures', () => {
    test.each([
        ['one node differs on every other sample of the asset', 1],
        ['three nodes differ on every other sample of the asset', 3]
    ])('%s: the price is the one the other nodes share', async (_, differing) => {
        //the thin exchange trades 50% up in the last minute
        expect(await priceOf(thinExchangeUp(0.5), differing, allButTheThinSample)).toEqual(['1.0001'])
    })

    test('one node differs on every sample of an asset: the asset keeps its price', async () => {
        expect(await priceOf(thinExchangeUp(0.5), 1, (_m, a) => a === 0)).toEqual(['1.0001'])
    })

    test('one node sends each half of the others different data: one price', async () => {
        //every exchange trades 2% up in the last minute; the node hides that from the second half
        const rising = market({price: (m, a) => (a === 0 && m === 4 ? 1.02 : 1)})
        const hiding = differOn(rising, (m, a) => a === 0 && m === 4)
        const prices = new Set()
        for (const pubkey of nodeKeys.slice(0, 6)) {
            const tables = Object.fromEntries(nodeKeys.map(key => [key, rising]))
            tables.n7 = pubkey < 'n4' ? rising : hiding
            prices.add((await priceOn(pubkey, tables)).price)
        }
        expect([...prices]).toEqual(['1.0040'])
    })

    test('one node has no newest minute: the minute counts, and that node gets ROUND_DATA_NOT_HELD', async () => {
        const rising = market({price: (m, a) => (a === 0 && m === 4 ? 1.02 : 1)})
        const lateNode = rising.slice(0, 4)
        const tables = Object.fromEntries(nodeKeys.map(key => [key, key === 'n7' ? lateNode : rising]))
        const prices = new Set()
        for (const pubkey of nodeKeys.slice(0, 6))
            prices.add((await priceOn(pubkey, tables)).price)
        expect([...prices]).toEqual(['1.0040'])

        const error = await priceOn('n7', tables).catch(err => err)
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 400, minutes: [newestMinute]})
        expect(error.byExchange).toEqual(Object.fromEntries(exchangeNames.map(name => [name, 40])))
    })

    test('a node that holds more than the chosen set prices the chosen set only', async () => {
        const base = market()
        //only n1 sees a trade on an eleventh exchange, at a price that would move the result
        const extra = base.map(minuteRows => minuteRows.map((assetRows, a) =>
            (a === 0 ? [...assetRows, {source: 'ex10', volume: 3000000n * 10n ** 6n * 100n, quoteVolume: 100000n * 10n ** 6n}] : assetRows)))
        const tables = Object.fromEntries(nodeKeys.map(key => [key, key === 'n1' ? extra : base]))

        const own = await priceOn('n1', tables)
        const others = await priceOn('n2', tables)
        expect(own).toEqual(others)
        expect(own.price).toBe('1.0000')

        viewOf('n1', {exchanges: tables})
        const [data] = await getRoundData([{source: 'exchanges', base: baseAsset, assets: Array.from({length: 40}, (_, i) => new Asset(2, 'A' + i)), timestamp: roundEnd, timeframe: roundEnd}])
        expect(data).toHaveLength(5)
        expect(data.every(rows => rows[0].length === 10 && rows[0].every(s => s.source !== 'ex10'))).toBe(true)
    })

    describe('a warning when the holders of the chosen set are only a bare majority', () => {
        const bare = 'Only a bare majority of the nodes holds the data of the round'
        const warnings = () => logger.warn.mock.calls.map(call => call[0]).filter(arg => arg?.msg === bare)

        /**
         * @param {string[]} withoutNewest - the nodes that have no newest minute
         * @returns {object} every node's table of the exchanges source
         */
        function tablesWithout(withoutNewest) {
            const table = market({assets: 2, minutes: 5})
            return Object.fromEntries(nodeKeys.map(key => [key, withoutNewest.includes(key) ? table.slice(0, 4) : table]))
        }

        const assets = [new Asset(2, 'A0'), new Asset(2, 'A1')]
        const request = {source: 'exchanges', base: baseAsset, assets, timestamp: roundEnd, timeframe: roundEnd}

        test('7 nodes, four holders: one warning per choice, with the keys of the nodes that hold and do not hold', async () => {
            viewOf('n1', {exchanges: tablesWithout(['n5', 'n6', 'n7'])}, {assets})
            await getRoundData([request])
            expect(warnings()).toEqual([{
                msg: bare,
                requests: ['exchanges/2:USD'],
                holders: ['n1', 'n2', 'n3', 'n4'],
                notHolding: ['n5', 'n6', 'n7']
            }])
        })

        test('7 nodes, five holders: no warning', async () => {
            viewOf('n1', {exchanges: tablesWithout(['n6', 'n7'])}, {assets})
            await getRoundData([request])
            expect(warnings()).toEqual([])
        })

        test('a cluster of two nodes, where both are the majority: no warning', async () => {
            const table = market({assets: 2, minutes: 5})
            viewOf('n1', {exchanges: {n1: table, n2: table}}, {assets, nodes: ['n1', 'n2']})
            await getRoundData([request])
            expect(warnings()).toEqual([])
        })
    })

    test('a node with no rows at all gets ROUND_DATA_NOT_HELD, not an empty result', async () => {
        const table = market()
        const tables = Object.fromEntries(nodeKeys.map(key => [key, key === 'n7' ? null : table]))

        await expect(priceOn('n7', tables)).rejects.toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 2000})
        expect((await priceOn('n1', tables)).price).toBe('1.0000')
    })

    test('a node that is not in the config holds nothing', async () => {
        const table = market()
        const tables = Object.fromEntries([...nodeKeys, 'n8'].map(key => [key, table]))

        await expect(priceOn('n8', tables)).rejects.toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 2000})
        //its reports do not count for the others either
        expect((await priceOn('n1', tables)).price).toBe('1.0000')
    })

    test('two entries of one node for one exchange: the first counts and the node counts once', async () => {
        const base = market()
        const assets = Array.from({length: 40}, (_, i) => new Asset(2, 'A' + i))
        const request = {source: 'exchanges', base: baseAsset, assets, timestamp: roundEnd, timeframe: roundEnd}
        //the second entry of n1 for ex0 of asset 0 in the first minute carries other figures
        const withSecond = base.map((minuteRows, m) => minuteRows.map((assetRows, a) =>
            (m === 0 && a === 0 ? [...assetRows, {...assetRows[0], volume: assetRows[0].volume + 1n}] : assetRows)))
        const tables = Object.fromEntries(nodeKeys.map(key => [key, key === 'n1' ? withSecond : base]))
        viewOf('n1', {exchanges: tables})
        const [data] = await getRoundData([request])
        expect(data[0][0]).toHaveLength(10)
        expect(data[0][0].find(s => s.source === 'ex0')).toEqual(base[0][0][0])

        //the first entry of n1 carries other figures: it disagrees with the others and does not hold that sample
        const firstDiffers = base.map((minuteRows, m) => minuteRows.map((assetRows, a) =>
            (m === 0 && a === 0 ? [{...assetRows[0], volume: assetRows[0].volume + 1n}, ...assetRows] : assetRows)))
        const swapped = Object.fromEntries(nodeKeys.map(key => [key, key === 'n1' ? firstDiffers : base]))
        viewOf('n1', {exchanges: swapped})
        await expect(getRoundData([request])).rejects.toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 1, minutes: [minute], byExchange: {ex0: 1}})
        viewOf('n2', {exchanges: swapped})
        const [others] = await getRoundData([request])
        expect(others).toHaveLength(5)
        expect(others[0][0].find(s => s.source === 'ex0')).toEqual(base[0][0][0])
    })

    test('the result is the same for every order of nodes, assets and exchanges', async () => {
        const next = random(20261217)
        const codes = Array.from({length: 40}, (_, i) => 'A' + i)
        const table = thinExchangeUp(0.5)
        const tables = Object.fromEntries(nodeKeys.map((key, i) => [key, i === 6 ? differOn(table, allButTheThinSample) : table]))
        const honest = nodeKeys.slice(0, 6)
        const baseline = {}
        for (const pubkey of honest)
            baseline[pubkey] = (await priceOn(pubkey, tables)).all

        for (let round = 0; round < 20; round++) {
            //the assets are the same list in another order, and the rows follow them
            const order = shuffled(codes.map((_, i) => i), next)
            const assets = order.map(i => new Asset(2, codes[i]))
            const reordered = Object.fromEntries(Object.entries(tables).map(([key, t]) => [key, t.map(minuteRows =>
                order.map(i => shuffled(minuteRows[i], next)))]))
            const nodes = shuffled(nodeKeys, next)
            for (const pubkey of honest) {
                const {all} = await priceOn(pubkey, reordered, {nodes, assets})
                const byCode = Object.fromEntries(all.split(',').map((price, i) => [assets[i].code, price]))
                expect(codes.map(code => byCode[code]).join()).toBe(baseline[pubkey])
            }
        }
    })

    test('random gaps on every node: all holders return the same data, and the nodes that reject are the ones that lack a sample', async () => {
        const next = random(1217)
        const assets = Array.from({length: 6}, (_, i) => new Asset(2, 'A' + i))
        const request = {source: 'exchanges', base: baseAsset, assets, timestamp: 3 * minute, timeframe: 3 * minute}
        const exchanges = exchangeNames.slice(0, 4)

        /**
         * A plain search over every group of a majority of the nodes: the group that shares the most samples, then the
         * one whose holders are the most, then the one whose public keys sort first. The nodes that lack a sample of what
         * that group shares are the ones that must reject.
         * @param {Object<string, Array>} tables - every node's table
         * @returns {string[]} the nodes that lack a sample of the chosen set
         */
        function nodesLackingTheChosenSet(tables) {
            const holds = key => {
                const held = new Set()
                tables[key].forEach((minuteRows, m) => minuteRows?.forEach((assetRows, a) => assetRows.forEach(sample =>
                    held.add(`${m}/${a}/${sample.source}`))))
                return held
            }
            const heldBy = Object.fromEntries(nodeKeys.map(key => [key, holds(key)]))
            const majority = 4
            let best = null
            for (let mask = 0; mask < 1 << nodeKeys.length; mask++) {
                //the first node has the highest bit, as in the order of the public keys
                const group = nodeKeys.filter((_, i) => mask & (1 << (nodeKeys.length - 1 - i)))
                if (group.length !== majority)
                    continue
                const shared = [...heldBy[group[0]]].filter(sample => group.every(key => heldBy[key].has(sample)))
                if (shared.length === 0)
                    continue
                const holders = nodeKeys.filter(key => shared.every(sample => heldBy[key].has(sample)))
                if (!best || shared.length > best.shared.length ||
                    (shared.length === best.shared.length && (holders.length > best.holders.length ||
                        (holders.length === best.holders.length && mask > best.mask))))
                    best = {mask, shared, holders}
            }
            return best ? nodeKeys.filter(key => !best.holders.includes(key)) : []
        }

        let rejections = 0
        for (let round = 0; round < 200; round++) {
            const table = market({assets: 6, exchanges, minutes: 3})
            //every node loses 5% of its samples; some lose a whole minute
            const tables = Object.fromEntries(nodeKeys.map(key => [key, table.map(minuteRows => (next() < 0.03
                ? null
                : minuteRows.map(assetRows => assetRows.filter(() => next() > 0.05))))]))
            const results = []
            const rejecting = []
            for (const pubkey of nodeKeys) {
                viewOf(pubkey, {exchanges: tables}, {assets})
                try {
                    results.push(JSON.stringify(await getRoundData([request]), (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
                } catch (err) {
                    expect(err.code).toBe('ROUND_DATA_NOT_HELD')
                    rejecting.push(pubkey)
                }
            }
            //the nodes that hold the chosen set return one and the same thing, and they are a majority
            expect(new Set(results).size).toBeLessThanOrEqual(1)
            expect(results.length).toBeGreaterThanOrEqual(4)
            expect(rejecting).toEqual(nodesLackingTheChosenSet(tables))
            rejections += rejecting.length
        }
        //the gaps do make nodes reject, so the comparison above is not empty
        expect(rejections).toBeGreaterThan(0)
    })

    test('getRoundData makes one choice over two sources', async () => {
        const assets = [new Asset(2, 'A0'), new Asset(2, 'A1')]
        const exchanges = market({assets: 2, exchanges: exchangeNames.slice(0, 3), minutes: 1})
        //a Stellar source: its samples have no exchange name
        const pool = market({assets: 2, exchanges: [undefined], minutes: 1})
        const requests = [
            {source: 'exchanges', base: baseAsset, assets, timestamp: minute, timeframe: minute},
            {source: 'pubnet', base: new Asset(2, 'USDC'), assets, timestamp: minute, timeframe: minute}
        ]
        //nodes 1-4 hold all of both sources, nodes 5-7 only the exchanges
        const reports = {
            exchanges: Object.fromEntries(nodeKeys.map(key => [key, exchanges])),
            pubnet: Object.fromEntries(nodeKeys.map((key, i) => [key, i < 4 ? pool : null]))
        }

        for (const pubkey of nodeKeys.slice(0, 4)) {
            viewOf(pubkey, reports, {assets})
            const [fromExchanges, fromPool] = await getRoundData(requests)
            expect(fromExchanges).toHaveLength(1)
            expect(fromExchanges[0].map(row => row.length)).toEqual([3, 3])
            expect(fromPool).toHaveLength(1)
            expect(fromPool[0].map(row => row.length)).toEqual([1, 1])
        }
        expect(logger.debug.mock.calls.map(call => call[0]).filter(arg => arg?.msg === 'Sample group chosen')).toHaveLength(4)
        expect(logger.debug.mock.calls.map(call => call[0]).find(arg => arg?.msg === 'Sample group chosen'))
            .toMatchObject({shared: 8, group: ['n1', 'n2', 'n3', 'n4'], holders: ['n1', 'n2', 'n3', 'n4']})

        //node 5 holds all of the exchanges and still has none of the other source
        viewOf('n5', reports, {assets})
        await expect(getRoundData(requests)).rejects.toMatchObject({code: 'ROUND_DATA_NOT_HELD', lacking: 2, minutes: [minute], byExchange: {pubnet: 2}})
        //the choice is not made source by source: a request on its own gives node 5 its data
        viewOf('n5', reports, {assets})
        expect(await getConcensusData('exchanges', baseAsset, assets, minute, minute)).toHaveLength(1)
    })

    test('the cached rows are not modified and only volume, quoteVolume and source come back', async () => {
        const table = market({assets: 2, minutes: 1})
        const before = JSON.stringify(table, (_, v) => (typeof v === 'bigint' ? v.toString() : v))
        const tables = Object.fromEntries(nodeKeys.map(key => [key, table]))
        viewOf('n1', {exchanges: tables}, {assets: [new Asset(2, 'A0'), new Asset(2, 'A1')]})

        const [data] = await getRoundData([{source: 'exchanges', base: baseAsset, assets: [new Asset(2, 'A0'), new Asset(2, 'A1')], timestamp: minute, timeframe: minute}])

        expect(JSON.stringify(table, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).toBe(before)
        expect(Object.keys(data[0][0][0]).sort()).toEqual(['quoteVolume', 'source', 'volume'])
    })
})

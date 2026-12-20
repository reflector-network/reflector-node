/*eslint-disable no-undef */
const {getVolumeWeightedPrice, getVWAP} = require('../../src/utils/price-utils')

const decimals = 14
const one = 10n ** 14n
//[exchange, coins traded, dollars paid]
const samples = rows => rows.map(([source, coins, dollars]) => ({source, volume: dollars, quoteVolume: coins}))
const kept = result => result.sources.filter(s => s.kept).map(s => s.source)
//USDT at 0.95 on the four busy markets, 1.00 on the five quiet ones (the spec's case 1)
const depeg = [
    ['kraken', 400000n, 380000n], ['binance', 108000n, 102600n], ['coinbase', 35000n, 33250n], ['bitstamp', 10000n, 9500n],
    ['okx', 490n, 490n], ['cryptocom', 270n, 270n], ['bybit', 145n, 145n], ['bitget', 70n, 70n], ['whitebit', 50n, 50n]
]

describe('the volume-weighted price', () => {
    test('all dollars over all coins', () => {
        const result = getVolumeWeightedPrice(samples([['kraken', 400000n, 388000n], ['binance', 100000n, 97000n], ['bybit', 150n, 150n], ['bitget', 70n, 70n], ['whitebit', 50n, 50n]]), decimals)
        expect(result.price).toBe(97001619125672n) //485,270 / 500,270
        expect(result.median).toBe(one)
        expect(result.guard).toBe('kept all')
    })
    test('with every exchange voting, quiet markets outvote the busy ones', () => {
        const result = getVolumeWeightedPrice(samples(depeg), decimals)
        expect(result.median).toBe(one)
        expect(result.guard).toBe('left out')
        expect(kept(result)).toEqual(['okx', 'cryptocom', 'bybit', 'bitget', 'whitebit'])
        expect(result.price).toBe(one) //from 1,025 dollars of trades
        expect(result.sources.map(s => s.share)).toEqual([7219, 1949, 631, 180, 8, 4, 2, 1, 0])
        expect(result.sources.every(s => s.voted)).toBe(true)
    })
    test('one exchange far off is left out', () => {
        const rows = depeg.map(([source, coins]) => [source, coins, source === 'kraken' ? 360000n : coins])
        const result = getVolumeWeightedPrice(samples(rows), decimals)
        expect(kept(result)).not.toContain('kraken')
        expect(result.price).toBe(one)
    })
    test('an exchange inside 4% stays in and counts by its volume', () => {
        const rows = depeg.map(([source, coins]) => source === 'bybit' ? [source, 150n, 153n] : [source, coins, coins])
        const result = getVolumeWeightedPrice(samples(rows), decimals)
        expect(result.guard).toBe('kept all')
        expect(result.price).toBe(100000541486923n) //554,033 / 554,030
    })
    test('two exchanges far apart: nothing is left out and volume decides', () => {
        const result = getVolumeWeightedPrice(samples([['coinbase', 7700n, 9625n], ['kraken', 2300n, 2622n]]), decimals)
        expect(result.guard).toBe('cannot tell')
        expect(kept(result)).toEqual(['coinbase', 'kraken'])
        expect(result.price).toBe(122470000000000n) //1.25 on 77% and 1.14 on 23%
    })
    test('two camps: nothing is left out', () => {
        const result = getVolumeWeightedPrice(samples([['a', 100n, 90n], ['b', 100n, 90n], ['c', 100n, 100n], ['d', 100n, 100n]]), decimals)
        expect(result.median).toBe(95000000000000n)
        expect(result.guard).toBe('cannot tell')
        expect(result.price).toBe(95000000000000n)
    })
    test('the 4% test is exact and the same on both sides', () => {
        const price = third => getVolumeWeightedPrice(samples([['a', 1000000n, 1000000n], ['b', 1000000n, 1000000n], ['c', 1000000n, third]]), decimals)
        expect(kept(price(1040000n))).toContain('c')
        expect(kept(price(1040001n))).not.toContain('c')
        expect(kept(price(960000n))).toContain('c')
        expect(kept(price(959999n))).not.toContain('c')
        expect(price(1040000n).price).toBe(101333333333333n)
    })
    test('one exchange alone is the price', () => {
        const result = getVolumeWeightedPrice(samples([['kraken', 2n, 100n]]), decimals)
        expect(result).toMatchObject({price: 50n * one, median: 50n * one, guard: 'none'})
        expect(result.sources).toEqual([{source: 'kraken', volume: 100n, quoteVolume: 2n, price: 50n * one, share: 10000, voted: true, kept: true}])
    })
    test('samples without dollars or without coins are dropped', () => {
        const result = getVolumeWeightedPrice(samples([['a', 5n, 0n], ['b', 0n, 5n], ['c', 2n, 100n]]), decimals)
        expect(result.sources.map(s => s.source)).toEqual(['c'])
        expect(result.price).toBe(50n * one)
        expect(getVolumeWeightedPrice([], decimals)).toEqual({price: 0n, median: 0n, guard: 'none', sources: []})
        expect(getVolumeWeightedPrice(samples([['a', 0n, 0n]]), decimals)).toEqual({price: 0n, median: 0n, guard: 'none', sources: []})
    })
    test('the order of the exchanges does not change the price', () => {
        const reversed = getVolumeWeightedPrice(samples([...depeg].reverse()), decimals)
        expect(reversed.price).toBe(getVolumeWeightedPrice(samples(depeg), decimals).price)
    })
    test('the entries carry only their seven fields', () => {
        const fields = ['source', 'volume', 'quoteVolume', 'price', 'share', 'voted', 'kept'].sort()
        for (const entry of getVolumeWeightedPrice(samples(depeg), decimals).sources)
            expect(Object.keys(entry).sort()).toEqual(fields)
    })
    test('amounts above 2^53 are exact', () => {
        expect(getVolumeWeightedPrice(samples([['a', 2n ** 60n, 2n ** 70n]]), decimals).price).toBe(getVWAP(2n ** 70n, 2n ** 60n, decimals))
        expect(getVolumeWeightedPrice(samples([['a', 2n ** 60n, 2n ** 70n]]), decimals).price).toBe(1024n * one)
    })

    test('the limit is given in percent: 15 keeps what 4 leaves out, and is exact on both sides', () => {
        const price = (third, limit) => getVolumeWeightedPrice(samples([['a', 1000000n, 1000000n], ['b', 1000000n, 1000000n], ['c', 1000000n, third]]), decimals, limit)
        expect(kept(price(1050000n, 4))).not.toContain('c')
        expect(price(1050000n, 15).guard).toBe('kept all')
        expect(kept(price(1150000n, 15))).toContain('c')
        expect(kept(price(1150001n, 15))).not.toContain('c')
        expect(kept(price(850000n, 15))).toContain('c')
        expect(kept(price(849999n, 15))).not.toContain('c')
        expect(price(1160000n, 15).guard).toBe('left out')
        expect(kept(price(1040001n))).not.toContain('c') //without a limit it is 4
    })
})

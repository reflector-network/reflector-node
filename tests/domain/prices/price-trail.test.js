/*eslint-disable no-undef */
const logger = require('../../../src/logger')
const {priceTrailMessage, logFeedPrices, logSubscriptionPrice} = require('../../../src/domain/prices/price-trail')

const entry = {
    asset: 'BTC', source: 'exchanges', rule: 'volume', price: 300n, median: 300n, guard: 'kept all',
    sources: [{source: 'kraken', volume: 600n, quoteVolume: 2n, price: 300n, share: 10000, voted: true, kept: true}],
    notAgreed: [{source: 'bybit', minutes: 1}]
}

beforeEach(() => {
    logger.info.mockClear()
    logger.warn.mockClear()
})

describe('the price trail', () => {
    test('one record per active asset of a round, amounts as strings', () => {
        logFeedPrices('C1', 300000, [entry, null], [300n, 0n], [300n, 0n])
        expect(priceTrailMessage).toBe('Price trail')
        expect(logger.info).toHaveBeenCalledTimes(1)
        expect(logger.info).toHaveBeenCalledWith({
            msg: 'Price trail', contract: 'C1', timestamp: 300000, asset: 'BTC', source: 'exchanges',
            price: '300', calculated: '300', origin: 'calculated', rule: 'volume', median: '300', guard: 'kept all',
            exchanges: [{source: 'kraken', volume: '600', quoteVolume: '2', price: '300', share: 10000, voted: true, kept: true}],
            notAgreed: [{source: 'bybit', minutes: 1}]
        })
    })
    test.each([
        [300n, 300n, 'calculated'],
        [0n, 280n, 'last on-chain price'],
        [300n, 0n, 'below threshold'],
        [0n, 0n, 'no price']
    ])('calculated %s and published %s: %s', (calculated, published, origin) => {
        logFeedPrices('C1', 300000, [entry], [calculated], [published])
        expect(logger.info.mock.calls[0][0]).toMatchObject({price: published.toString(), calculated: calculated.toString(), origin})
    })
    test('a price moved to the step has the origin capped and carries the last price', () => {
        logFeedPrices('C1', 300000, [entry], [300n], [210n], [200n])
        expect(logger.info.mock.calls[0][0]).toMatchObject({price: '210', calculated: '300', origin: 'capped', last: '200'})
    })
    test.each([
        [300n, 300n, 'calculated'],
        [0n, 280n, 'last on-chain price'],
        [300n, 0n, 'below threshold'],
        [0n, 0n, 'no price']
    ])('calculated %s and published %s keep the origin %s and carry no last price', (calculated, published, origin) => {
        logFeedPrices('C1', 300000, [entry], [calculated], [published], [200n])
        expect(logger.info.mock.calls[0][0]).toMatchObject({origin})
        expect(logger.info.mock.calls[0][0]).not.toHaveProperty('last')
    })
    test('a call without the last prices writes the record as before', () => {
        logFeedPrices('C1', 300000, [entry], [300n], [300n])
        expect(logger.info.mock.calls[0][0]).toMatchObject({origin: 'calculated'})
        expect(logger.info.mock.calls[0][0]).not.toHaveProperty('last')
    })
    test('a notification records both sides', () => {
        logSubscriptionPrice({contractId: 'S1', subscriptionId: 7n, timestamp: 300000, price: 150n, calculated: 150n, trail: {base: {fixed: true, asset: 'USD'}, quote: entry}})
        expect(logger.info.mock.calls[0][0]).toMatchObject({
            msg: 'Price trail', contract: 'S1', subscription: '7', timestamp: 300000, price: '150', calculated: '150',
            origin: 'calculated', base: {fixed: true, asset: 'USD'}, quote: {asset: 'BTC', price: '300', median: '300'}
        })
    })
    test('a heartbeat notification without a price this minute carries the previous one', () => {
        logSubscriptionPrice({contractId: 'S1', subscriptionId: 7n, timestamp: 300000, price: 140n, calculated: 0n, trail: undefined})
        expect(logger.info.mock.calls[0][0]).toMatchObject({price: '140', calculated: '0', origin: 'previous price'})
        expect(logger.info.mock.calls[0][0].base).toBeUndefined()
        expect(logger.info.mock.calls[0][0].quote).toBeUndefined()
    })
    test('a forex provider is written with the fields it has', () => {
        const forex = {asset: 'EUR', source: 'forex', rule: 'median', price: 101n, median: 101n, guard: 'none',
            sources: [{source: 'a', volume: 101n, quoteVolume: 1n, price: 101n}], notAgreed: []}
        logFeedPrices('C1', 300000, [forex], [101n], [101n])
        const [exchange] = logger.info.mock.calls[0][0].exchanges
        expect(Object.keys(exchange)).toEqual(['source', 'volume', 'quoteVolume', 'price'])
        expect(exchange).toEqual({source: 'a', volume: '101', quoteVolume: '1', price: '101'})
    })
    test('a side that is not fixed has the fields of a feed record', () => {
        logSubscriptionPrice({contractId: 'S1', subscriptionId: '7', timestamp: 300000, price: 150n, calculated: 150n, trail: {base: entry, quote: {fixed: true, asset: 'USD'}}})
        expect(logger.info.mock.calls[0][0].base).toEqual({
            asset: 'BTC', source: 'exchanges', rule: 'volume', price: '300', median: '300', guard: 'kept all',
            exchanges: [{source: 'kraken', volume: '600', quoteVolume: '2', price: '300', share: 10000, voted: true, kept: true}],
            notAgreed: [{source: 'bybit', minutes: 1}]
        })
        expect(logger.info.mock.calls[0][0].quote).toEqual({fixed: true, asset: 'USD'})
    })
    test('a malformed entry is written as far as it goes and never throws', () => {
        expect(() => logFeedPrices('C1', 300000, undefined, undefined, undefined)).not.toThrow()
        expect(logger.info).not.toHaveBeenCalled()
        expect(() => logFeedPrices('C1', 300000, [{asset: 'BTC', sources: 'none'}], undefined, undefined)).not.toThrow()
        expect(logger.info.mock.calls[0][0]).toMatchObject({asset: 'BTC', origin: 'no price'})
        expect(() => logSubscriptionPrice(undefined)).not.toThrow()
        expect(() => logSubscriptionPrice({trail: {base: null, quote: {sources: [null]}}})).not.toThrow()
        expect(logger.warn).not.toHaveBeenCalled()
    })
    test('a feed record that cannot be built is a warning, and the other assets are still written', () => {
        const broken = {
            get asset() {
                throw new Error('bad entry')
            }
        }
        expect(() => logFeedPrices('C1', 300000, [broken, entry], [1n, 300n], [1n, 300n])).not.toThrow()
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Price trail record failed', contract: 'C1', timestamp: 300000, assetIndex: 0, error: 'bad entry'})
        expect(logger.info).toHaveBeenCalledTimes(1)
        expect(logger.info.mock.calls[0][0]).toMatchObject({msg: 'Price trail', asset: 'BTC', price: '300'})
    })
    test('a subscription record that cannot be built is a warning', () => {
        const broken = {
            get asset() {
                throw new Error('bad side')
            }
        }
        const notification = {contractId: 'S1', subscriptionId: 7n, timestamp: 300000, price: 150n, calculated: 150n, trail: {base: {fixed: true, asset: 'USD'}, quote: broken}}
        expect(() => logSubscriptionPrice(notification)).not.toThrow()
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Price trail record failed', contract: 'S1', subscription: '7', timestamp: 300000, error: 'bad side'})
        expect(logger.info).not.toHaveBeenCalled()
    })
    test('a record the logger fails to write is a warning too', () => {
        logger.info.mockImplementationOnce(() => {
            throw new Error('write failed')
        })
        expect(() => logSubscriptionPrice({contractId: 'S1', subscriptionId: 7n, timestamp: 300000, price: 150n, calculated: 150n})).not.toThrow()
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'Price trail record failed', error: 'write failed'}))
    })
})

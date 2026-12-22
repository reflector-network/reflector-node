/*eslint-disable no-undef */
const {limitPriceStep} = require('../../src/utils/price-utils')

const fiveMinutes = 300_000
const oneMinute = 60_000

describe('limitPriceStep', () => {
    test.each([
        //last, calculated, timeframe, published
        [100_000n, 100_000n, fiveMinutes, 100_000n],
        [100_000n, 110_000n, fiveMinutes, 110_000n],
        [100_000n, 110_001n, fiveMinutes, 110_000n],
        [100_000n, 200_000n, fiveMinutes, 110_000n],
        [100_000n, 90_000n, fiveMinutes, 90_000n],
        [100_000n, 89_999n, fiveMinutes, 90_000n],
        [100_000n, 1n, fiveMinutes, 90_000n],
        [100_000n, 102_000n, oneMinute, 102_000n],
        [100_000n, 102_001n, oneMinute, 102_000n],
        [100_000n, 97_999n, oneMinute, 98_000n],
        [100_000n, 150_000n, 90_000, 103_000n],
        [100_000n, 150_000n, 900_000, 130_000n]
    ])('last %s, calculated %s, timeframe %s ms: %s', (last, calculated, timeframe, published) => {
        expect(limitPriceStep(last, calculated, timeframe)).toBe(published)
    })

    test.each([
        [99990948021416n, 101617153496819n, fiveMinutes, 101617153496819n],
        [106611363921632n, 128850000000000n, fiveMinutes, 117272500313795n],
        [106611363921632n, 90000000000000n, fiveMinutes, 95950227529469n],
        [106611363921632n, 226000000000000n, oneMinute, 108743591200064n]
    ])('prices with 14 decimals: last %s, calculated %s, timeframe %s ms: %s', (last, calculated, timeframe, published) => {
        expect(limitPriceStep(last, calculated, timeframe)).toBe(published)
    })

    test.each([
        [199n, 500n, fiveMinutes, 218n],
        [19n, 25n, fiveMinutes, 20n],
        [19n, 10n, fiveMinutes, 18n],
        [4n, 9n, fiveMinutes, 5n],
        [1n, 5n, oneMinute, 2n],
        [1n, 1n, oneMinute, 1n]
    ])('the step is rounded down and is at least 1: last %s, calculated %s, %s ms: %s', (last, calculated, timeframe, published) => {
        expect(limitPriceStep(last, calculated, timeframe)).toBe(published)
    })

    test.each([[0n], [null], [undefined]])('without a last price (%s) the calculated price is returned', last => {
        expect(limitPriceStep(last, 500n, fiveMinutes)).toBe(500n)
    })

    test('without a calculated price there is nothing to publish', () => {
        expect(limitPriceStep(100_000n, 0n, fiveMinutes)).toBe(0n)
    })

    test.each([[undefined], [null], [0], [-60_000], [1.5], ['300000'], [NaN]])('a timeframe of %s is refused', timeframe => {
        expect(() => limitPriceStep(100_000n, 200_000n, timeframe)).toThrow(new TypeError('timeframe should be a positive integer'))
    })

    test.each([[100_000, 200_000n], [100_000n, 200_000]])('a price that is not a BigInt is refused', (last, calculated) => {
        expect(() => limitPriceStep(last, calculated, fiveMinutes)).toThrow(new TypeError('Price should be expressed as BigInt'))
    })
})

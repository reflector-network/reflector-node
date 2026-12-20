/*eslint-disable no-undef */
const {getRetryTimes} = require('../../../src/domain/runners/round-read-retry')

const SYNC = 1_700_000_000_000

describe('getRetryTimes', () => {
    test('a one-minute round reads at +25, +30, +35, +40 and +45 s after sync', () => {
        expect(getRetryTimes(SYNC, 60_000)).toEqual([25, 30, 35, 40, 45].map(s => SYNC + s * 1000))
    })

    test('a five-minute round reads from +25 s to +285 s', () => {
        const times = getRetryTimes(SYNC, 300_000)
        expect(times[0]).toBe(SYNC + 25_000)
        expect(times[times.length - 1]).toBe(SYNC + 285_000)
        expect(times).toHaveLength(53)
    })

    test('the result depends only on the inputs, not on when it is called', () => {
        const first = getRetryTimes(SYNC, 60_000)
        jest.useFakeTimers({now: SYNC + 99_000})
        try {
            expect(getRetryTimes(SYNC, 60_000)).toEqual(first)
        } finally {
            jest.useRealTimers()
        }
    })
})

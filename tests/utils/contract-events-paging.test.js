/*eslint-disable no-undef */
const mockRpc = {requests: [], answer: null}

jest.mock('@stellar/stellar-sdk', () => {
    const actual = jest.requireActual('@stellar/stellar-sdk')
    class Server {
        constructor() {
            this.httpClient = {defaults: {}}
            this.getEvents = request => {
                mockRpc.requests.push(request)
                if (mockRpc.requests.length > 200) //the stub stops after 200 requests
                    return Promise.reject(new Error('request limit of the stub reached'))
                return Promise.resolve(mockRpc.answer(request, mockRpc.requests.length))
            }
        }

    }
    return {...actual, rpc: {...actual.rpc, Server}}
})

const logger = require('../../src/logger')
const {getLastContractEvents} = require('../../src/utils/rpc-helper')

const pageSize = 1000

/**
 * @param {number} from - number of the first event
 * @param {number} count - events in the page
 * @param {function(number): number} ledgerOf - ledger of an event by its number
 * @returns {object[]}
 */
function makeEvents(from, count, ledgerOf) {
    return Array.from({length: count}, (_, i) => ({id: `e${from + i}`, ledger: ledgerOf(from + i)}))
}

/**
 * The answer of a stub that holds `total` events in order; a cursor is the number of the last event sent
 * @param {number} total - events the stub holds
 * @param {function(number): number} ledgerOf - ledger of an event by its number
 * @returns {function(object): object}
 */
function stubWithEvents(total, ledgerOf) {
    return request => {
        const from = request.cursor ? Number(request.cursor) : 0
        const count = Math.min(pageSize, total - from)
        const events = makeEvents(from, count, ledgerOf)
        return {events, cursor: String(from + count), latestLedger: 9000}
    }
}

beforeEach(() => {
    mockRpc.requests = []
    logger.warn.mockClear?.()
})

describe('contract events are paged by the answer cursor', () => {
    test('a full page whose 1000 events lie in two ledgers, then a short page: two requests, each event once', async () => {
        mockRpc.answer = stubWithEvents(1200, n => (n < 500 ? 100 : 101))

        const {events, lastLedger} = await getLastContractEvents('c1', 90, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(2)
        expect(mockRpc.requests[0].startLedger).toBe(90)
        expect(mockRpc.requests[0].cursor).toBeUndefined()
        expect(mockRpc.requests[1].cursor).toBe('1000')
        expect(mockRpc.requests[1].startLedger).toBeUndefined()
        expect(events).toHaveLength(1200)
        expect(new Set(events.map(e => e.id)).size).toBe(1200)
        expect(lastLedger).toBe(9000)
    })

    test('full pages: the read stops at 50 pages, the warning, lastLedger is the last event\'s ledger', async () => {
        mockRpc.answer = (request, n) => ({
            events: makeEvents((n - 1) * pageSize, pageSize, () => 100 + n),
            cursor: `cur${n}`,
            latestLedger: 9000
        })

        const {events, lastLedger} = await getLastContractEvents('c1', 90, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(50)
        expect(events).toHaveLength(50 * pageSize)
        expect(lastLedger).toBe(150)
        expect(logger.warn).toHaveBeenCalledWith({
            msg: 'Contract events read stopped at the page cap; the next read continues from the last event read',
            contract: 'c1',
            pages: 50,
            lastLedger: 150
        })
    })

    test('an answer without a cursor ends the read', async () => {
        mockRpc.answer = (request, n) => ({events: makeEvents((n - 1) * pageSize, pageSize, () => 100), latestLedger: 9000})

        const {events, lastLedger} = await getLastContractEvents('c1', 90, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(1)
        expect(events).toHaveLength(pageSize)
        expect(lastLedger).toBe(100) //the last event's ledger, not latestLedger: the next read continues there
    })

    test('an answer with the cursor that was sent ends the read', async () => {
        mockRpc.answer = (request, n) => ({events: makeEvents((n - 1) * pageSize, pageSize, () => 100), cursor: 'same', latestLedger: 9000})

        const {events, lastLedger} = await getLastContractEvents('c1', 90, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(2)
        expect(events).toHaveLength(2 * pageSize)
        expect(lastLedger).toBe(100)
    })

    test('an empty page ends the read', async () => {
        mockRpc.answer = () => ({events: [], cursor: 'x', latestLedger: 9000})

        const {events, lastLedger} = await getLastContractEvents('c1', 90, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(1)
        expect(events).toEqual([])
        expect(lastLedger).toBe(9000)
    })

    test('a full reload with full pages stops at 50 pages', async () => {
        mockRpc.answer = (request, n) => ({
            events: makeEvents((n - 1) * pageSize, pageSize, () => 5000 + n),
            cursor: `cur${n}`,
            latestLedger: 9000
        })

        const {lastLedger} = await getLastContractEvents('c1', 9000 - 360, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(50)
        expect(lastLedger).toBe(5050)
    })

    test('1,200 events in two ledgers are read in one read of two pages', async () => {
        mockRpc.answer = stubWithEvents(1200, n => (n < 600 ? 7 : 8))

        const {events} = await getLastContractEvents('c1', 7, ['http://rpc'])

        expect(mockRpc.requests).toHaveLength(2)
        expect(events).toHaveLength(1200)
    })
})

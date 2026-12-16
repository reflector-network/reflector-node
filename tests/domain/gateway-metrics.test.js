/*eslint-disable no-undef */
const {toLoggedMetrics} = require('../../src/domain/gateway-metrics')

const roundTrip = value => JSON.parse(JSON.stringify(value))

function oldAnswer() {
    return {
        totalCount: 9,
        errors: {'connect ECONNREFUSED https://h/t0k': 2, other: 3},
        dataStreams: {'api.example.com': {urls: {'/v1/price': {count: 3, avgResponseTime: 10, slowResponseCount: 0, statusCodes: {200: 3}}}}},
        dropped: {count: 2},
        webhooks: {
            'hooks.example.com': {
                totalCount: 4,
                slowResponseCount: 1,
                statusCodes: {200: 3, 500: 1},
                urls: {
                    '/services/T000/B000/tok1?key=tok2': {count: 2, avgResponseTime: 100, slowResponseCount: 1, statusCodes: {200: 2}},
                    '/a#frag': {count: 1, avgResponseTime: 30, slowResponseCount: 0, statusCodes: {500: 1}},
                    '/b': {count: 1, avgResponseTime: 51, slowResponseCount: 0, statusCodes: {200: 1}}
                }
            }
        }
    }
}

describe('toLoggedMetrics', () => {
    test('an answer of the 1.0.7 shape becomes one "*" entry per host', () => {
        const result = toLoggedMetrics(oldAnswer())
        expect(roundTrip(result.webhooks)).toStrictEqual({
            'hooks.example.com': {
                totalCount: 4,
                slowResponseCount: 1,
                statusCodes: {200: 3, 500: 1},
                urls: {'*': {count: 4, avgResponseTime: 70, slowResponseCount: 1, statusCodes: {200: 3, 500: 1}}}
            }
        })
    })

    test('an answer of the 1.2.0 shape is logged as given, apart from the error texts', () => {
        const answer = {
            totalCount: 4,
            errors: {boom: 1},
            webhooks: {
                'hooks.example.com': {
                    totalCount: 4,
                    slowResponseCount: 1,
                    statusCodes: {200: 4},
                    urls: {'*': {count: 4, avgResponseTime: 70, slowResponseCount: 1, statusCodes: {200: 4}}}
                }
            }
        }
        const rest = {totalCount: answer.totalCount, webhooks: answer.webhooks}
        expect(roundTrip(toLoggedMetrics(answer))).toStrictEqual({...rest, errorCount: 1})
    })

    test('error texts are dropped and only their total count is kept', () => {
        const result = toLoggedMetrics({errors: {'connect ECONNREFUSED https://h/t0k': 2, other: 3}})
        expect(result.errorCount).toBe(5)
        expect(Object.hasOwn(result, 'errors')).toBe(false)
        expect(toLoggedMetrics({errors: 'text'}).errorCount).toBe(0)
        expect(toLoggedMetrics({errors: {a: '2', b: -1, c: Infinity, d: 4}}).errorCount).toBe(4)
        expect(Object.hasOwn(toLoggedMetrics({totalCount: 1}), 'errorCount')).toBe(false)
    })

    test('no webhook path, query or fragment and no error text is in the logged record', () => {
        const json = JSON.stringify(toLoggedMetrics(oldAnswer()))
        for (const text of ['tok1', 'tok2', 'frag', '/services', 'ECONNREFUSED'])
            expect(json).not.toContain(text)
    })

    test('dataStreams and other fields are unchanged', () => {
        const answer = oldAnswer()
        const result = toLoggedMetrics(answer)
        expect(result.totalCount).toBe(9)
        expect(result.dataStreams).toStrictEqual(oldAnswer().dataStreams)
        expect(result.dropped).toStrictEqual({count: 2})
    })

    test('an entry already named "*" is merged like any other', () => {
        const result = toLoggedMetrics({
            webhooks: {
                h: {
                    totalCount: 3,
                    urls: {
                        '*': {count: 1, avgResponseTime: 10, slowResponseCount: 0, statusCodes: {200: 1}},
                        '/x': {count: 2, avgResponseTime: 20, slowResponseCount: 1, statusCodes: {200: 2}}
                    }
                }
            }
        })
        expect(roundTrip(result.webhooks.h.urls)).toStrictEqual({'*': {count: 3, avgResponseTime: 16, slowResponseCount: 1, statusCodes: {200: 3}}})
    })

    test('odd shapes do not throw and leak no path', () => {
        const cases = [
            {webhooks: null},
            {webhooks: []},
            {webhooks: {h: {totalCount: 1, urls: ['/secret/path-1']}}},
            {webhooks: {h: {totalCount: 1, urls: {'/secret/path-2': {count: '5', avgResponseTime: 10, slowResponseCount: 0, statusCodes: {200: '5'}}}}}},
            {webhooks: {h: 'secret/path-3', g: null, i: ['secret/path-4']}},
            {webhooks: {h: {totalCount: 1, urls: null}}}
        ]
        for (const answer of cases) {
            let result
            expect(() => result = toLoggedMetrics(answer)).not.toThrow()
            expect(JSON.stringify(result)).not.toMatch(/secret|path-\d/)
        }
        expect(Object.hasOwn(toLoggedMetrics({webhooks: null}), 'webhooks')).toBe(false)
        expect(Object.hasOwn(toLoggedMetrics({webhooks: []}), 'webhooks')).toBe(false)
        expect(roundTrip(toLoggedMetrics(cases[2]).webhooks.h)).toStrictEqual({totalCount: 1, urls: {}})
        expect(roundTrip(toLoggedMetrics(cases[3]).webhooks.h.urls)).toStrictEqual({
            '*': {count: 0, avgResponseTime: 0, slowResponseCount: 0, statusCodes: {200: 0}}
        })
        expect(Object.keys(toLoggedMetrics(cases[4]).webhooks)).toEqual([])
    })

    test('a host or a status code named __proto__ stays an own key and changes no prototype', () => {
        const answer = JSON.parse(`{"webhooks": {"__proto__": {"totalCount": 1, "urls": {"/s3cr3t": {"count": 1, "avgResponseTime": 5, "slowResponseCount": 0, "statusCodes": {"__proto__": 1, "200": 1}}}}}}`)
        let result
        expect(() => result = toLoggedMetrics(answer)).not.toThrow()
        expect(Object.hasOwn(result.webhooks, '__proto__')).toBe(true)
        const injected = Object.getOwnPropertyDescriptor(result.webhooks, '__proto__').value
        expect(Object.getPrototypeOf(result.webhooks)).not.toBe(injected)
        const codes = Object.getOwnPropertyDescriptor(injected.urls, '*').value.statusCodes
        expect(Object.hasOwn(codes, '__proto__')).toBe(true)
        expect(Object.getPrototypeOf(codes)).not.toBe(Object.getOwnPropertyDescriptor(codes, '__proto__').value)
        expect(JSON.stringify(result)).not.toContain('s3cr3t')
    })

    test('the input is not changed', () => {
        const answer = oldAnswer()
        toLoggedMetrics(answer)
        expect(answer).toStrictEqual(oldAnswer())
    })
})

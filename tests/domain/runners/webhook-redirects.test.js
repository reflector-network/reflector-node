/*eslint-disable no-undef */
const http = require('http')

jest.mock('../../../src/domain/container', () => ({settingsManager: {appConfig: {publicKey: 'GVERIFIER'}}}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(), sendTo: jest.fn()}))
jest.mock('../../../src/domain/statistics-manager', () => ({setLastProcessedTimestamp: jest.fn()}))
jest.mock('../../../src/domain/subscriptions/subscriptions-data-manager', () => ({
    addManager: jest.fn(() => ({})),
    getManager: jest.fn(),
    removeManager: jest.fn(),
    getAllSubscriptions: jest.fn(() => [])
}))
//the subscribers of these tests listen on loopback, which the validated path refuses. Only the step that resolves a
//name is stood in for: every name is pinned to loopback. The rules for what a webhook url may be stay real
jest.mock('../../../src/utils/ssrf-validator', () => ({
    ...jest.requireActual('../../../src/utils/ssrf-validator'),
    resolveAndValidate: urlString => Promise.resolve({url: new URL(urlString), resolvedIp: '127.0.0.1'}),
    isPrivateIP: () => false
}))

const {default: axios} = require('axios')
const logger = require('../../../src/logger')
const SubscriptionsRunner = require('../../../src/domain/runners/subscriptions-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'

/**
 * A subscriber's server that records what it receives
 * @param {function} [answer] - (req, res, server) => void; answers 200 {} when omitted
 * @returns {Promise<{url: string, requests: object[], close: function}>} its url, by name
 */
function startSubscriber(answer) {
    const requests = []
    const server = http.createServer((req, res) => {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            requests.push({method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString()})
            if (answer)
                return answer(req, res)
            res.writeHead(200, {'content-type': 'application/json'})
            return res.end('{}')
        })
    })
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://localhost:${server.address().port}`,
        port: server.address().port,
        requests,
        close: () => new Promise(done => {
            server.closeAllConnections()
            server.close(done)
        })
    })))
}

/**
 * Posts one notification straight to a webhook, the way a node without gateways does
 * @param {string} url - webhook url
 * @returns {Promise<void>}
 */
function postDirectly(url) {
    return new SubscriptionsRunner(CONTRACT_ID).__postNotifications([{urls: [url], data: {update: {event: 'e1'}, signature: 's1'}}], ['e1'], 'R')
}

const failures = () => logger.debug.mock.calls.map(([entry]) => entry).filter(entry => entry.msg === 'Failed to send webhook data')

beforeEach(() => {
    logger.debug.mockClear()
    jest.restoreAllMocks()
})

describe('a webhook the node posts directly follows redirects by the rules of a gateway', () => {
    test('the same body is posted to the new address after a 301, 302, 307 or 308', async () => {
        const moved = await startSubscriber()
        let status
        const redirecting = await startSubscriber((req, res) => {
            //an absolute target on another host, and a relative one on the same host
            res.writeHead(status, {location: req.url === '/hook' ? `${moved.url}/new?token=t` : '/hook'})
            res.end()
        })
        try {
            for (status of [301, 302, 307, 308]) {
                moved.requests.length = 0
                await postDirectly(redirecting.url + '/hook')
                expect(moved.requests).toHaveLength(1)
                const [delivered] = moved.requests
                expect(delivered.method).toBe('POST')
                expect(delivered.url).toBe('/new?token=t')
                expect(delivered.body).toBe(redirecting.requests.at(-1).body)
                expect(JSON.parse(delivered.body)).toEqual({
                    update: {event: 'e1', events: ['e1'], root: 'R', contract: CONTRACT_ID},
                    signature: 's1',
                    verifier: 'GVERIFIER'
                })
            }
            //two redirects in a row are followed as well
            moved.requests.length = 0
            await postDirectly(redirecting.url + '/older')
            expect(moved.requests.map(request => request.url)).toEqual(['/new?token=t'])
            expect(failures()).toEqual([])
        } finally {
            await Promise.all([moved.close(), redirecting.close()])
        }
    })

    test('no more than 2 redirects are followed, and none on a 303', async () => {
        const looping = await startSubscriber((req, res) => {
            res.writeHead(req.url === '/see-other' ? 303 : 307, {location: `/hop${looping.requests.length}`})
            res.end()
        })
        try {
            await postDirectly(looping.url + '/start')
            expect(looping.requests).toHaveLength(3) //the first post and two redirects
            looping.requests.length = 0
            await postDirectly(looping.url + '/see-other')
            expect(looping.requests).toHaveLength(1)
            expect(failures()).toHaveLength(2)
        } finally {
            await looping.close()
        }
    })

    test('a redirect target is held to what a webhook url may be, and is not requested when it is not', async () => {
        const internal = await startSubscriber()
        let target
        const redirecting = await startSubscriber((req, res) => {
            res.writeHead(307, {location: target})
            res.end()
        })
        const request = jest.spyOn(axios, 'request')
        try {
            //a private address written as an ip (the second one is listening), another scheme, a url that is too long
            const targets = ['http://10.1.2.3/secret', `http://127.0.0.1:${internal.port}/secret`, 'http://[::ffff:10.0.0.1]/',
                'ftp://example.com/x', 'http://example.com/' + 'a'.repeat(2048)]
            for (target of targets)
                await postDirectly(redirecting.url + '/hook')
            expect(redirecting.requests).toHaveLength(targets.length)
            expect(internal.requests).toHaveLength(0)
            //nothing but the first post of each was sent
            expect(request).toHaveBeenCalledTimes(targets.length)
            expect(failures()).toHaveLength(targets.length)
            //the log names the subscriber's host and nothing of the target
            expect(JSON.stringify(failures())).not.toMatch(/10\.1\.2\.3|secret|example\.com/)
        } finally {
            await Promise.all([internal.close(), redirecting.close()])
        }
    })

    test('the redirects share the 5 s of one post', async () => {
        const moved = await startSubscriber()
        const redirecting = await startSubscriber((req, res) => setTimeout(() => {
            res.writeHead(307, {location: `${moved.url}/new`})
            res.end()
        }, 300))
        const request = jest.spyOn(axios, 'request')
        try {
            await postDirectly(redirecting.url + '/hook')
            expect(moved.requests).toHaveLength(1)
            const [first, second] = request.mock.calls.map(([config]) => config.timeout)
            expect(first).toBeGreaterThan(4900)
            expect(first).toBeLessThanOrEqual(5000)
            expect(second).toBeGreaterThan(0)
            expect(second).toBeLessThanOrEqual(4700)
        } finally {
            await Promise.all([moved.close(), redirecting.close()])
        }
    })
})

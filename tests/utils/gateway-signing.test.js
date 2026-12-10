/*eslint-disable no-undef */
//Signed gateway requests on the wire: the real axios adapter against a loopback server that plays the gateway. As in
//requests-helper-egress.test.js the validator is told to approve a made-up name and pin it to 127.0.0.1.
jest.mock('../../src/utils/ssrf-validator', () => ({
    ...jest.requireActual('../../src/utils/ssrf-validator'),
    resolveAndValidate: jest.fn(),
    isPrivateIP: jest.fn(() => false)
}))

const http = require('http')
const crypto = require('crypto')
const {resolveAndValidate} = require('../../src/utils/ssrf-validator')
const {makeRequest} = require('../../src/utils/requests-helper')

const KEY = 'validation-key'

//the gateway's side of the protocol, written out here on its own so the node has to agree with the protocol and not
//with a helper it shares with the test
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const mac = (key, lines) => crypto.createHmac('sha256', key).update(lines.join('\n')).digest('base64')

let gateway = null

/**
 * A gateway that takes signed requests only and signs its answers.
 * @param {{key: string, prefix: string, answer: Function}} [options] - `prefix` is a base path a proxy in front strips;
 * `answer()` returns overrides: {status, body, sent, signed}
 * @returns {Promise<void>} resolves once it listens; what it receives is recorded in `gateway.seen`
 */
function startGateway({key = KEY, prefix = '', answer = () => ({})} = {}) {
    const seen = []
    const server = http.createServer((req, res) => {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            const received = Buffer.concat(chunks)
            const path = req.url.slice(prefix.length)
            seen.push({method: req.method, path, headers: req.headers, body: received.toString()})
            const {'x-gateway-timestamp': timestamp, 'x-gateway-nonce': nonce, 'x-gateway-content-sha256': bodyHash,
                'x-gateway-signature': signature} = req.headers
            const valid = signature === mac(key, ['v1', timestamp, nonce, req.method, path, bodyHash])
                && bodyHash === sha256(received) && Math.abs(Date.now() - Number(timestamp)) < 120000
            if (!valid) {
                //as the real gateway does: unsigned, with its own time (here five minutes ahead)
                res.writeHead(407, {'content-type': 'application/json'})
                return res.end(JSON.stringify({error: 'Request validation failed', now: Date.now() + 300000}))
            }
            const {status = 200, body = JSON.stringify({ok: 1, path}), sent = body, signed = true} = answer()
            const headers = {'content-type': 'application/json'}
            if (signed)
                headers['x-gateway-signature'] = mac(key, ['v1-response', signature, status, sha256(body)])
            res.writeHead(status, headers)
            res.end(sent)
        })
    })
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        gateway = {server, seen, url: `http://gateway.test:${server.address().port}${prefix}`}
        resolve()
    }))
}

const signedRequest = (path, options = {}) =>
    makeRequest(gateway.url + path, {...options, timeout: 5000, validateSsrf: true, gatewaySignature: {key: KEY, target: path}})

beforeEach(() => {
    resolveAndValidate.mockReset()
    resolveAndValidate.mockImplementation(url => Promise.resolve({url: new URL(url), resolvedIp: '127.0.0.1'}))
})

afterEach(async () => {
    gateway.server.closeAllConnections()
    await new Promise(resolve => gateway.server.close(resolve))
})

describe('a signed gateway request', () => {
    test('a POST proves the key without sending it, and the body sent is the body that was signed', async () => {
        await startGateway({prefix: '/base'}) //the base path of the gateway url is not part of what is signed
        const data = {notifications: [{urls: ['https://s.example/hook'], data: {a: 'ünïcödé'}}], events: ['e'], root: 'r'}
        const response = await signedRequest('/notifications', {method: 'POST', data})
        expect(response.status).toBe(200)
        expect(response.data).toEqual({ok: 1, path: '/notifications'})
        expect(gateway.seen).toHaveLength(1)
        const [{headers, body}] = gateway.seen
        expect(body).toBe(JSON.stringify(data))
        expect(headers['content-type']).toBe('application/json')
        expect(headers['x-gateway-validation']).toBeUndefined()
        expect(JSON.stringify(headers)).not.toContain(KEY)
        expect(Buffer.from(headers['x-gateway-nonce'], 'base64')).toHaveLength(16)
    })

    test('a GET declares the hash of an empty body', async () => {
        await startGateway()
        const response = await signedRequest('/metrics')
        expect(response.data).toEqual({ok: 1, path: '/metrics'})
        expect(gateway.seen[0].method).toBe('GET')
        expect(gateway.seen[0].headers['x-gateway-content-sha256']).toBe(sha256(''))
    })

    test('two requests never carry the same signature', async () => {
        await startGateway()
        await signedRequest('/metrics')
        await signedRequest('/metrics')
        const [first, second] = gateway.seen.map(({headers}) => headers['x-gateway-signature'])
        expect(first).not.toBe(second)
    })
})

describe('the answer to a signed gateway request', () => {
    test('an answer without a signature is refused when its status is 200', async () => {
        await startGateway({answer: () => ({signed: false})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({safeMessage: 'Gateway answer is not signed'})
    })

    test('an answer without a signature is refused when its status is an error', async () => {
        await startGateway({answer: () => ({status: 404, signed: false})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({safeMessage: 'Gateway answer is not signed'})
    })

    test('an answer changed after it was signed is refused', async () => {
        await startGateway({answer: () => ({body: '{"price":1}', sent: '{"price":2}'})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({safeMessage: 'Gateway answer is not signed'})
    })

    test('a signed error status fails like any other failed request', async () => {
        await startGateway({answer: () => ({status: 503, body: '{"error":"busy"}'})})
        const error = await signedRequest('/metrics').catch(e => e)
        expect(error.message).toBe('Request failed with status code 503')
        expect(error.response.status).toBe(503)
    })

    test('a gateway that refuses the request says so, with the clock difference it reports', async () => {
        await startGateway({key: 'another-key'})
        const error = await signedRequest('/metrics').catch(e => e)
        expect(error.safeMessage).toMatch(/^Gateway refused the signed request; its clock differs from this node's by (299|300|301) s$/)
    })

    test('a body that is not JSON comes back as text, as on an unsigned request', async () => {
        await startGateway({answer: () => ({body: 'n/a'})})
        expect((await signedRequest('/metrics')).data).toBe('n/a')
    })
})

describe('what the caller can tell about an answer', () => {
    test('an answer that cannot be verified carries its status as gatewayStatus', async () => {
        await startGateway({key: 'another-key'})
        const refused = await signedRequest('/metrics').catch(e => e)
        expect(refused).toMatchObject({gatewayStatus: 407})
        expect(refused.safeMessage).toMatch(/^Gateway refused the signed request; its clock differs from this node's by (299|300|301) s$/)
        gateway.server.closeAllConnections()
        await new Promise(resolve => gateway.server.close(resolve))
        await startGateway({answer: () => ({signed: false})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({gatewayStatus: 200, safeMessage: 'Gateway answer is not signed'})
    })

    test('a signed error answer is the answer: it carries the response and no gatewayStatus', async () => {
        await startGateway({answer: () => ({status: 503, body: '{"error":"busy"}'})})
        const error = await signedRequest('/metrics').catch(e => e)
        expect(error.response.status).toBe(503)
        expect(error.gatewayStatus).toBeUndefined()
    })

    test('the signed target is the path below a gateway that has a base path', async () => {
        await startGateway({prefix: '/gw'})
        const response = await signedRequest('/metrics')
        expect(response.data).toEqual({ok: 1, path: '/metrics'})
        expect(gateway.seen[0].path).toBe('/metrics')
    })
})

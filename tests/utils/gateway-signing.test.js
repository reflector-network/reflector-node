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
const batchEncryption = require('../../src/utils/batch-encryption')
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
 * `answer()` returns overrides: {status, body, sent, signed, type}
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
            seen.push({method: req.method, path, headers: req.headers, body: received.toString(), raw: received})
            const {'x-gateway-timestamp': timestamp, 'x-gateway-nonce': nonce, 'x-gateway-content-sha256': bodyHash,
                'x-gateway-signature': signature} = req.headers
            const valid = signature === mac(key, ['v1', timestamp, nonce, req.method, path, bodyHash])
                && bodyHash === sha256(received) && Math.abs(Date.now() - Number(timestamp)) < 120000
            if (!valid) {
                //as the real gateway does: unsigned, with its own time (here five minutes ahead)
                res.writeHead(407, {'content-type': 'application/json'})
                return res.end(JSON.stringify({error: 'Request validation failed', now: Date.now() + 300000}))
            }
            const {status = 200, body = JSON.stringify({ok: 1, path}), sent = body, signed = true, type = 'application/json'} = answer()
            const headers = {'content-type': type}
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

const signedRequest = (path, options = {}, {key = KEY, ...signatureOptions} = {}) =>
    makeRequest(gateway.url + path, {
        ...options, timeout: 5000, validateSsrf: true, gatewaySignature: {key, target: path, ...signatureOptions}
    })

//the receiver's side of the format, written out here on its own: version byte, 12 byte IV, ciphertext, 16 byte tag
function open(key, bytes) {
    const batchKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(key, 'utf8'), Buffer.alloc(0), 'reflector-gateway notifications v1', 32))
    const decipher = crypto.createDecipheriv('aes-256-gcm', batchKey, bytes.subarray(1, 13), {authTagLength: 16})
    decipher.setAAD(bytes.subarray(0, 1))
    decipher.setAuthTag(bytes.subarray(bytes.length - 16))
    return Buffer.concat([decipher.update(bytes.subarray(13, bytes.length - 16)), decipher.final()]).toString()
}

//the gateway's side of a metrics answer, with a key of its own written out here: version byte, 12 byte IV, ciphertext, tag
function sealMetrics(key, plain) {
    const metricsKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(key, 'utf8'), Buffer.alloc(0), 'reflector-gateway metrics v1', 32))
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', metricsKey, iv, {authTagLength: 16})
    cipher.setAAD(Buffer.from([1]))
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
    return Buffer.concat([Buffer.from([1]), iv, ciphertext, cipher.getAuthTag()])
}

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

    test('a signed request with encryptBody arrives as bytes the receiver can open', async () => {
        await startGateway()
        const data = {notifications: [{urls: ['https://s.example/hook'], data: {a: 'ünïcödé'}}], events: ['e'], root: 'r'}
        const json = JSON.stringify(data)
        const response = await signedRequest('/notifications', {method: 'POST', data}, {encryptBody: true})
        expect(response.status).toBe(200)
        const [{headers, raw}] = gateway.seen
        expect(headers['content-type']).toBe('application/octet-stream')
        expect(headers['x-gateway-content-sha256']).toBe(sha256(raw))
        expect(raw).toHaveLength(Buffer.byteLength(json) + 29)
        expect(open(KEY, raw)).toBe(json)
        expect(raw.toString()).not.toContain('notifications')
    })

    test('with encryptBody a body of 1 MiB of JSON goes out, and one byte more is refused by the node itself', async () => {
        await startGateway()
        const MIB = 1024 * 1024
        const dataOf = size => ({p: 'a'.repeat(size - Buffer.byteLength(JSON.stringify({p: ''})))})
        const exact = dataOf(MIB)
        expect(Buffer.byteLength(JSON.stringify(exact))).toBe(MIB)
        const response = await signedRequest('/notifications', {method: 'POST', data: exact}, {encryptBody: true})
        expect(response.status).toBe(200)
        expect(gateway.seen).toHaveLength(1)
        expect(gateway.seen[0].raw).toHaveLength(MIB + 29)
        expect(open(KEY, gateway.seen[0].raw)).toBe(JSON.stringify(exact))

        const over = dataOf(MIB + 1)
        expect(Buffer.byteLength(JSON.stringify(over))).toBe(MIB + 1)
        const refused = await signedRequest('/notifications', {method: 'POST', data: over}, {encryptBody: true}).catch(e => e)
        expect(refused).toBeInstanceOf(Error)
        expect(refused.message).toMatch(/Request body larger than maxBodyLength limit/)
        expect(refused.response).toBeUndefined()
        expect(gateway.seen).toHaveLength(1)
    })

    test('a signed request without encryptBody is JSON as before', async () => {
        await startGateway()
        const data = {notifications: [], root: 'r'}
        await signedRequest('/notifications', {method: 'POST', data})
        const [{headers, body}] = gateway.seen
        expect(headers['content-type']).toBe('application/json')
        expect(body).toBe(JSON.stringify(data))
    })

    test('each request is encrypted with the key of its own: it opens with that key and not with another', async () => {
        const data = {notifications: [], root: 'r'}
        const keys = ['first-key-2', 'second-key-2']
        const raws = []
        for (const key of keys) {
            await startGateway({key})
            await signedRequest('/notifications', {method: 'POST', data}, {key, encryptBody: true})
            raws.push(gateway.seen[0].raw)
            gateway.server.closeAllConnections()
            await new Promise(resolve => gateway.server.close(resolve))
        }
        await startGateway() //closed again by afterEach
        expect(open(keys[0], raws[0])).toBe(JSON.stringify(data))
        expect(open(keys[1], raws[1])).toBe(JSON.stringify(data))
        expect(() => open(keys[1], raws[0])).toThrow()
        expect(() => open(keys[0], raws[1])).toThrow()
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

describe('an encrypted metrics answer to a signed gateway request', () => {
    const metrics = {totalCount: 2, webhooks: {'hooks.example': {totalCount: 2}}, errors: {}}
    const encryptedAnswer = (key = KEY, plain = JSON.stringify(metrics)) => {
        const bytes = sealMetrics(key, Buffer.from(plain))
        return {body: bytes, type: 'application/octet-stream'}
    }

    afterEach(() => jest.restoreAllMocks())

    test('an answer signed over the encrypted bytes resolves with the parsed object', async () => {
        //the control of the tests below that expect no decryption: the spy sees the call when there is one
        const decrypt = jest.spyOn(batchEncryption, 'decryptMetrics')
        await startGateway({answer: () => encryptedAnswer()})
        const response = await signedRequest('/metrics')
        expect(response.status).toBe(200)
        expect(response.data).toEqual(metrics)
        expect(decrypt).toHaveBeenCalledTimes(1)
    })

    test('a JSON answer is read as it is', async () => {
        await startGateway({answer: () => ({body: JSON.stringify(metrics)})})
        expect((await signedRequest('/metrics')).data).toEqual(metrics)
    })

    test('an answer signed correctly but encrypted under another key rejects and shows no part of the body', async () => {
        await startGateway({answer: () => encryptedAnswer('another-key-2', JSON.stringify({webhooks: {'hooks.secret-host.example': {}}}))})
        const error = await signedRequest('/metrics').catch(e => e)
        expect(error).toBeInstanceOf(Error)
        //a fixed text, and no cause that could carry the crypto error or the bytes
        expect(error.message).toBe('Gateway answer could not be decrypted')
        expect(error.cause).toBeUndefined()
        expect(error.safeMessage).toBe('Gateway metrics answer could not be decrypted')
        expect(error.response).toBeUndefined()
        expect(error.gatewayStatus).toBeUndefined()
    })

    test('an answer of 200 kB is read whole', async () => {
        const big = {webhooks: {}, errors: {}}
        for (let i = 0; i < 6000; i++)
            big.webhooks['host-' + i + '.example'] = {totalCount: i}
        expect(JSON.stringify(big).length).toBeGreaterThan(200 * 1024)
        await startGateway({answer: () => encryptedAnswer(KEY, JSON.stringify(big))})
        expect((await signedRequest('/metrics')).data).toEqual(big)
    })

    test('an answer whose signature does not match is refused before anything is decrypted', async () => {
        const decrypt = jest.spyOn(batchEncryption, 'decryptMetrics')
        const good = encryptedAnswer()
        const changed = Buffer.from(good.body)
        changed[20] ^= 1
        await startGateway({answer: () => ({...good, sent: changed})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({safeMessage: 'Gateway answer is not signed'})
        expect(decrypt).not.toHaveBeenCalled()
    })

    test('an unsigned encrypted answer is refused before anything is decrypted', async () => {
        const decrypt = jest.spyOn(batchEncryption, 'decryptMetrics')
        await startGateway({answer: () => ({...encryptedAnswer(), signed: false})})
        await expect(signedRequest('/metrics')).rejects.toMatchObject({safeMessage: 'Gateway answer is not signed'})
        expect(decrypt).not.toHaveBeenCalled()
    })

    test('an encrypted error answer fails like any other failed request', async () => {
        await startGateway({answer: () => ({...encryptedAnswer(), status: 503})})
        const error = await signedRequest('/metrics').catch(e => e)
        expect(error.message).toBe('Request failed with status code 503')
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

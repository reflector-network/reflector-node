/*eslint-disable no-undef */
const crypto = require('crypto')
const path = require('path')

//node-orchestrator keeps its own copy of the gateway signing helper (utils/gateway-signature.js) for its gateway
//checks; this node signs its own gateway requests with src/utils/gateway-signature.js. A gateway from 1.1.0 on serves
//both only when they sign a request the same way and accept the same answers. Without the sibling checkout the suite
//fails unless SKIP_CROSS_REPO=1 is set
const {describeWithOrchestrator, orch} = require('./orchestrator-sibling')

const nodeCopy = path.resolve(__dirname, '../../src/utils/gateway-signature.js')
const key = 'gateway signing key'

/**
 * The signature a gateway puts on its answer to a signed request, as the gateway's README describes it
 * @param {string} signingKey - the key the gateway holds
 * @param {string} requestSignature - the x-gateway-signature of the request
 * @param {number} status - status of the answer
 * @param {Buffer} body - body of the answer
 * @returns {string}
 */
function answerSignature(signingKey, requestSignature, status, body) {
    const bodyHash = crypto.createHash('sha256').update(body).digest('hex')
    return crypto.createHmac('sha256', signingKey).update(['v1-response', requestSignature, status, bodyHash].join('\n')).digest('base64')
}

//method, target and body of a request: no body, a JSON body, an empty body, bytes that are not text
const requests = [
    ['GET', '/', undefined],
    ['get', '/metrics', undefined],
    ['POST', '/notifications', Buffer.from(JSON.stringify({notifications: [{webhook: 'https://hooks.example.com/w'}], root: 'r', contract: 'C'}))],
    ['GET', '/below/the/base?x=1&y=%20', Buffer.alloc(0)],
    ['PUT', '/bytes', Buffer.from([0, 255, 10, 13])]
]

describeWithOrchestrator('the node and orchestrator sign gateway requests and check gateway answers the same way', ['utils/gateway-signature.js'], () => {
    const ours = require(nodeCopy)
    const theirs = require(orch('utils/gateway-signature.js'))

    afterEach(() => {
        jest.restoreAllMocks()
    })

    test.each(requests)('%s %s: the same headers, apart from the random nonce and the time', (method, target, body) => {
        const mine = ours.signRequest(key, method, target, body)
        const other = theirs.signRequest(key, method, target, body)
        expect(Object.keys(mine).sort()).toEqual(Object.keys(other).sort())
        expect(mine['x-gateway-content-sha256']).toBe(other['x-gateway-content-sha256'])

        //with the time and the nonce held, every header is the same
        jest.spyOn(Date, 'now').mockReturnValue(1_765_000_000_000)
        jest.spyOn(crypto, 'randomBytes').mockImplementation(size => Buffer.alloc(size, 7))
        const held = ours.signRequest(key, method, target, body)
        expect(held['x-gateway-timestamp']).toBe('1765000000000')
        expect(held).toStrictEqual(theirs.signRequest(key, method, target, body))
    })

    test.each(requests)('%s %s: each accepts the answer the gateway gives to a request of the other', (method, target, body) => {
        const answer = Buffer.from(JSON.stringify({version: '1.1.0'}))
        for (const [signer, checker] of [[ours, theirs], [theirs, ours]]) {
            const requestSignature = signer.signRequest(key, method, target, body)['x-gateway-signature']
            const signature = answerSignature(key, requestSignature, 200, answer)
            expect(checker.verifyAnswer(key, requestSignature, 200, answer, signature)).toBe(true)
            expect(signer.verifyAnswer(key, requestSignature, 200, answer, signature)).toBe(true)

            //and both refuse the same answers that were changed or signed otherwise
            const refused = [
                [key, requestSignature, 200, Buffer.from(JSON.stringify({version: '1.0.7'})), signature],
                [key, requestSignature, 500, answer, signature],
                ['another key', requestSignature, 200, answer, signature],
                [key, 'another request', 200, answer, signature],
                [key, requestSignature, 200, answer, undefined],
                [key, requestSignature, 200, answer, signature.slice(0, -4)]
            ]
            for (const args of refused) {
                expect(ours.verifyAnswer(...args)).toBe(false)
                expect(theirs.verifyAnswer(...args)).toBe(false)
            }
        }
    })

    test('both read an answer body the same way', () => {
        for (const text of ['{"a":1}', '﻿{"a":1}', '[1,2]', 'plain text', '﻿not json', ''])
            expect(ours.parseBody(Buffer.from(text))).toEqual(theirs.parseBody(Buffer.from(text)))
    })
})

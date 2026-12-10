const crypto = require('crypto')

//How a caller proves to a gateway (1.1.0 and later) that it holds the validation key without sending it, and how it
//tells the gateway's answer from one made up or changed on the way. This is a copy of
//reflector-exchanges-connector/src/providers/gateway-signature.js, kept the way the address rules are: a change to
//one has to be made in the others. The protocol is described in the gateway's README.

const noBody = Buffer.alloc(0)

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const mac = (key, lines) => crypto.createHmac('sha256', key).update(lines.join('\n')).digest('base64')

/**
 * @param {string} key - validation key; it keys the HMAC and is never sent
 * @param {string} method - HTTP method
 * @param {string} target - path and query exactly as the client writes them on the request line, below the gateway's
 * base url
 * @param {Buffer} [body] - request body as it is sent
 * @returns {Object<string, string>} the four headers of a signed request
 */
function signRequest(key, method, target, body = noBody) {
    const timestamp = String(Date.now())
    const nonce = crypto.randomBytes(16).toString('base64')
    const bodyHash = sha256(body)
    return {
        'x-gateway-timestamp': timestamp,
        'x-gateway-nonce': nonce,
        'x-gateway-content-sha256': bodyHash,
        'x-gateway-signature': mac(key, ['v1', timestamp, nonce, method.toUpperCase(), target, bodyHash])
    }
}

/**
 * @param {string} key - validation key
 * @param {string} requestSignature - the x-gateway-signature the request was sent with
 * @param {number} status - status of the answer
 * @param {Buffer} body - body of the answer, decompressed
 * @param {any} answerSignature - the x-gateway-signature header of the answer
 * @returns {boolean} true when the gateway that holds the key gave this answer to this request
 */
function verifyAnswer(key, requestSignature, status, body, answerSignature) {
    const expected = Buffer.from(mac(key, ['v1-response', requestSignature, status, sha256(body)]))
    const given = Buffer.from(typeof answerSignature === 'string' ? answerSignature : '')
    return given.length === expected.length && crypto.timingSafeEqual(given, expected)
}

/**
 * What axios makes of a response body by default: the byte-order mark removed, JSON parsed, anything else left as
 * text. A verified answer is read as bytes, so this is applied afterwards to give callers the same `data`.
 * @param {Buffer} bytes - body of the answer
 * @returns {any}
 */
function parseBody(bytes) {
    let text = bytes.toString('utf8')
    if (text.charCodeAt(0) === 0xfeff)
        text = text.slice(1)
    try {
        return JSON.parse(text)
    } catch (e) {
        return text
    }
}

module.exports = {signRequest, verifyAnswer, parseBody}

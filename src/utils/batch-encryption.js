const {hkdfSync, createCipheriv, createDecipheriv, randomBytes} = require('crypto')

//How a webhook batch is encrypted for a gateway that holds the batch key (key 2 of its configuration). This is a copy
//of the format of the gateway's src/batch-encryption.js, kept the way the gateway signature is: a change to one has to
//be made in the other. The body is the version byte, 12 random bytes, the AES-256-GCM ciphertext and the 16-byte tag;
//the version byte is authenticated with the rest. A gateway's answer to GET /metrics has the same layout under a key of its
//own, made from the same key text with another info text, so that neither key opens the other's bytes.

const versionByte = 1
const ivLength = 12
const tagLength = 16
/**
 * Bytes an encrypted body adds to the plain batch: version, IV and tag.
 * @type {number}
 */
const batchOverhead = 1 + ivLength + tagLength

/**
 * @param {string} key - configured batch key; its UTF-8 characters are the input key
 * @returns {Buffer} 32-byte AES key (HKDF-SHA256, empty salt)
 */
function deriveBatchKey(key) {
    return Buffer.from(hkdfSync('sha256', Buffer.from(key, 'utf8'), Buffer.alloc(0), 'reflector-gateway notifications v1', 32))
}

/**
 * @param {Buffer} batchKey - key from deriveBatchKey()
 * @param {Buffer} json - plain bytes of the batch
 * @returns {Buffer} the body as it is sent: version byte, 12 fresh random bytes, ciphertext, tag
 */
function encryptBatch(batchKey, json) {
    const version = Buffer.from([versionByte])
    const iv = randomBytes(ivLength)
    const cipher = createCipheriv('aes-256-gcm', batchKey, iv, {authTagLength: tagLength})
    cipher.setAAD(version)
    const ciphertext = Buffer.concat([cipher.update(json), cipher.final()])
    return Buffer.concat([version, iv, ciphertext, cipher.getAuthTag()])
}

/**
 * @param {string} key - configured gateway key; its UTF-8 characters are the input key
 * @returns {Buffer} 32-byte AES key of a metrics answer (HKDF-SHA256, empty salt)
 */
function deriveMetricsKey(key) {
    return Buffer.from(hkdfSync('sha256', Buffer.from(key, 'utf8'), Buffer.alloc(0), 'reflector-gateway metrics v1', 32))
}

/**
 * @param {Buffer} metricsKey - key from deriveMetricsKey()
 * @param {Buffer} body - the answer as received: version byte, IV, ciphertext, tag
 * @returns {Buffer} the plain bytes of the answer
 * @throws {Error} when the body is too short, has an unknown version, or does not authenticate under the key
 */
function decryptMetrics(metricsKey, body) {
    if (body.length < batchOverhead)
        throw new Error('Encrypted body is too short')
    if (body[0] !== versionByte)
        throw new Error('Encrypted body has an unknown version')
    const decipher = createDecipheriv('aes-256-gcm', metricsKey, body.subarray(1, 1 + ivLength), {authTagLength: tagLength})
    decipher.setAAD(body.subarray(0, 1))
    decipher.setAuthTag(body.subarray(body.length - tagLength))
    return Buffer.concat([decipher.update(body.subarray(1 + ivLength, body.length - tagLength)), decipher.final()])
}

module.exports = {deriveBatchKey, encryptBatch, batchOverhead, deriveMetricsKey, decryptMetrics}

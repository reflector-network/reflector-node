/*eslint-disable no-undef */
const crypto = require('crypto')
const {deriveBatchKey, encryptBatch, batchOverhead, deriveMetricsKey, decryptMetrics} = require('../../src/utils/batch-encryption')

const keyText = 'test-key-2-not-a-real-key'
const plain = Buffer.from('{"notifications":[],"events":[],"root":"r","verifier":"v","contract":"c"}')
//the receiver's side, written out here on its own
function open(batchKey, body) {
    const d = crypto.createDecipheriv('aes-256-gcm', batchKey, body.subarray(1, 13))
    d.setAAD(body.subarray(0, 1))
    d.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([d.update(body.subarray(13, body.length - 16)), d.final()])
}

test('the key is made from the characters of key 2', () => {
    expect(deriveBatchKey(keyText).toString('hex')).toBe('97b8dec4f3251244ad48697e588fdac7a886cc1c34b1920a2712e212bd80c477')
})
test('the fixed body of the format opens with the derived key', () => {
    const body = Buffer.from('01000102030405060708090a0bf28ef85f20d60ca7c4e3b6a3ad260b0bf389f7c94be9c61346c3494f259a8887930946e18087e18ae92e6577922788a115ae3439afbe701bb929319cc20a410c16b757302edd7f4ee4ac5696a6b0b26204b9f7026fda07bb1c', 'hex')
    expect(open(deriveBatchKey(keyText), body).equals(plain)).toBe(true)
})
test('an encrypted batch is version 1, 29 bytes longer, and opens to the same bytes', () => {
    const body = encryptBatch(deriveBatchKey(keyText), plain)
    expect(body[0]).toBe(1)
    expect(body.length).toBe(plain.length + batchOverhead)
    expect(open(deriveBatchKey(keyText), body).equals(plain)).toBe(true)
})
test('two encryptions of one batch share no 12 bytes and no ciphertext', () => {
    const [a, b] = [encryptBatch(deriveBatchKey(keyText), plain), encryptBatch(deriveBatchKey(keyText), plain)]
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false)
    expect(a.subarray(13).equals(b.subarray(13))).toBe(false)
})

describe('the metrics answer of a gateway', () => {
    const vectorPlain = '{"totalCount":1,"webhooks":{"hooks.example":{"totalCount":1}},"errors":{}}'
    const vectorBody = Buffer.from('01000102030405060708090a0b1e5a1c64c50ff4b4efd403d9c68c4533709b650af4af58b70111e4add053855c36816972ca02de46a427b3a7ef087671716af6c30f60e04bc3943116b9b6b6b98b6171e8f79b6a5eb27aa636daa4b38235de36786a4de98fae21', 'hex')

    test('the metrics key is made from the characters of key 2 with its own info text', () => {
        expect(deriveMetricsKey(keyText).toString('hex')).toBe('207da92d824a4ee6ca754e0decc26a9472a25d5a160df38d057ed29e574f675b')
        expect(deriveMetricsKey(keyText).equals(deriveBatchKey(keyText))).toBe(false)
    })
    test('the fixed body of the format opens to the fixed plain text', () => {
        expect(vectorBody).toHaveLength(103)
        const opened = decryptMetrics(deriveMetricsKey(keyText), vectorBody)
        expect(opened).toHaveLength(74)
        expect(opened.toString()).toBe(vectorPlain)
    })
    test('a changed byte, another key, the batch key and an unknown version each throw', () => {
        const metricsKey = deriveMetricsKey(keyText)
        for (const index of [0, 5, 20, 60, 102]) {
            const changed = Buffer.from(vectorBody)
            changed[index] ^= 1
            expect(() => decryptMetrics(metricsKey, changed)).toThrow()
        }
        expect(() => decryptMetrics(deriveMetricsKey('another-key-2'), vectorBody)).toThrow()
        expect(() => decryptMetrics(deriveBatchKey(keyText), vectorBody)).toThrow()
        const other = Buffer.from(vectorBody)
        other[0] = 2
        expect(() => decryptMetrics(metricsKey, other)).toThrow()
    })
    test('a body shorter than 29 bytes throws', () => {
        const metricsKey = deriveMetricsKey(keyText)
        expect(() => decryptMetrics(metricsKey, vectorBody.subarray(0, 28))).toThrow()
        expect(() => decryptMetrics(metricsKey, Buffer.alloc(0))).toThrow()
    })
    test('an empty plain text of 29 bytes opens to nothing', () => {
        const iv = Buffer.alloc(12, 7)
        const cipher = crypto.createCipheriv('aes-256-gcm', deriveMetricsKey(keyText), iv, {authTagLength: 16})
        cipher.setAAD(Buffer.from([1]))
        cipher.final()
        const body = Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag()])
        expect(body).toHaveLength(29)
        expect(decryptMetrics(deriveMetricsKey(keyText), body)).toHaveLength(0)
    })
})

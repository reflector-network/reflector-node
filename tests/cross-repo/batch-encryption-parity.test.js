/*eslint-disable no-undef */
const fs = require('fs')
const path = require('path')

//The gateway decrypts the batches this node encrypts, with its own copy of the format (src/batch-encryption.js in the
//gateway repository). The two have to derive the same key and read each other's bytes. Without the sibling checkout the
//suite fails unless SKIP_CROSS_REPO=1 is set
const gatewayModule = path.resolve(__dirname, '../../../gateway/src/batch-encryption.js')
const skipRequested = process.env.SKIP_CROSS_REPO === '1'
const name = 'the node encrypts a webhook batch the way the gateway decrypts it'

if (skipRequested) {
    process.stderr.write(`[cross-repo] SKIPPED because SKIP_CROSS_REPO=1: ${name}. Parity with the gateway is not shown\n`)
    describe.skip(name, () => {
        test('parity with the gateway (skipped on purpose: SKIP_CROSS_REPO=1)', () => {})
    })
} else if (!fs.existsSync(gatewayModule)) {
    describe(name, () => {
        test('the gateway checkout is present beside this repository (set SKIP_CROSS_REPO=1 to skip on purpose)', () => {
            throw new Error(`the gateway is not checked out at ${gatewayModule}; the parity cannot be shown`)
        })
    })
} else {
    describe(name, () => {
        const node = require('../../src/utils/batch-encryption')
        const gateway = require(gatewayModule)
        const keyText = 'parity-key-2-not-a-real-key'
        const json = Buffer.from(JSON.stringify({
            notifications: [
                {webhook: 'https://hooks.example.com/a', payload: {price: '1.5', symbol: 'ü'}},
                {webhook: 'https://hooks.example.com/b', payload: {price: '2'}}
            ],
            events: [],
            root: 'r',
            verifier: 'v',
            contract: 'c'
        }))

        test('both derive the same key', () => {
            expect(node.deriveBatchKey(keyText).equals(gateway.deriveBatchKey(keyText))).toBe(true)
        })
        test('both use the same overhead', () => {
            expect(node.batchOverhead).toBe(gateway.batchOverhead)
        })
        test('both derive the same metrics key, and it is not the batch key', () => {
            expect(node.deriveMetricsKey(keyText).equals(gateway.deriveMetricsKey(keyText))).toBe(true)
            expect(node.deriveMetricsKey(keyText).equals(node.deriveBatchKey(keyText))).toBe(false)
        })
        test('the node opens what the gateway encrypts as a metrics answer', () => {
            const plain = Buffer.from(JSON.stringify({totalCount: 2, webhooks: {'hooks.example': {totalCount: 2}}, errors: {}}))
            const body = gateway.encryptMetrics(gateway.deriveMetricsKey(keyText), plain)
            expect(node.decryptMetrics(node.deriveMetricsKey(keyText), body).equals(plain)).toBe(true)
        })
        test('the gateway opens what the node encrypts', () => {
            const body = node.encryptBatch(node.deriveBatchKey(keyText), json)
            expect(gateway.decryptBatch(gateway.deriveBatchKey(keyText), body).equals(json)).toBe(true)
        })
    })
}

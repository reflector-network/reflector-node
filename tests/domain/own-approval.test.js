/*eslint-disable no-undef */
const {Keypair} = require('@stellar/stellar-sdk')
const {Config, ConfigEnvelope} = require('@reflector/reflector-shared')
const {hasOwnApproval} = require('../../src/domain/own-approval')

const nodeKps = [Keypair.random(), Keypair.random(), Keypair.random()]
const [kpA, kpB] = nodeKps
const systemAccount = Keypair.random().publicKey()

/**
 * @param {Keypair[]} signers - node set of the config
 * @returns {object} a minimal valid raw cluster config
 */
function rawConfig(signers) {
    const nodes = {}
    signers.forEach((kp, i) => {
        nodes[kp.publicKey()] = {pubkey: kp.publicKey(), url: `ws://127.0.0.1:300${i}`, domain: `node${i}.example.com`}
    })
    return {contracts: {}, nodes, wasmHash: {oracle: 'a'.repeat(64)}, minDate: 0, systemAccount, network: 'testnet', decimals: 14}
}

/**
 * @param {object} raw - raw config
 * @param {Keypair} kp - signer
 * @param {boolean} [rejected] - whether the vote is a rejection
 * @returns {object} raw signature entry
 */
function sign(raw, kp, rejected = false) {
    const nonce = 1_700_000_050_000
    const hash = new Config(raw).getSignaturePayloadHash(kp.publicKey(), nonce, rejected)
    const entry = {pubkey: kp.publicKey(), nonce, signature: Buffer.from(kp.sign(Buffer.from(hash, 'hex'))).toString('hex')}
    if (rejected)
        entry.rejected = true
    return entry
}

/**
 * @param {object} raw - raw config
 * @param {object[]} signatures - raw signature entries
 * @returns {ConfigEnvelope}
 */
function envelope(raw, signatures) {
    return new ConfigEnvelope({config: raw, signatures, timestamp: 1, allowEarlySubmission: false})
}

describe('hasOwnApproval', () => {
    const raw = rawConfig(nodeKps)

    test('an approving signature of the key is an approval', () => {
        expect(hasOwnApproval(envelope(raw, [sign(raw, kpA), sign(raw, kpB)]), kpA.publicKey())).toBe(true)
    })

    test('no entry under the key is no approval', () => {
        expect(hasOwnApproval(envelope(raw, [sign(raw, kpB)]), kpA.publicKey())).toBe(false)
    })

    test('a rejection under the key is no approval', () => {
        expect(hasOwnApproval(envelope(raw, [sign(raw, kpA, true), sign(raw, kpB)]), kpA.publicKey())).toBe(false)
    })

    test('an entry under the key that does not verify is no approval', () => {
        const forged = {pubkey: kpA.publicKey(), nonce: 1_700_000_050_000, signature: 'ab'.repeat(64)}
        expect(hasOwnApproval(envelope(raw, [forged, sign(raw, kpB)]), kpA.publicKey())).toBe(false)
    })

    test('an approval of a key the config node set does not list is an approval', () => {
        const outsider = Keypair.random()
        expect(hasOwnApproval(envelope(raw, [sign(raw, kpA), sign(raw, outsider)]), outsider.publicKey())).toBe(true)
    })

    test('a verification that throws is no approval', () => {
        const unverifiable = {
            verifySignatures: () => {
                throw new Error('allowedPubkeys is empty')
            }
        }
        expect(hasOwnApproval(unverifiable, kpA.publicKey())).toBe(false)
    })
})

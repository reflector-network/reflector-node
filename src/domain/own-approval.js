/**
 * @typedef {import('@reflector/reflector-shared').ConfigEnvelope} ConfigEnvelope
 */

/**
 * Whether the envelope carries the approval of a node's operator: an entry under the node's own key that verifies
 * against the envelope's config and is not a rejection. Checked against that one key alone, so it holds whether or not
 * the node set the node holds lists the key - a node that is added again, or one that holds a config from before it
 * was added, can still count its operator's approval.
 * @param {ConfigEnvelope} envelope - envelope to check
 * @param {string} pubkey - the node's own public key
 * @returns {boolean} true when an accepting signature of the key verified
 */
function hasOwnApproval(envelope, pubkey) {
    try {
        return envelope.verifySignatures([pubkey]).accepted.includes(pubkey)
    } catch (err) {
        //an entry that cannot be checked is no approval
        return false
    }
}

module.exports = {hasOwnApproval}

const ChannelTypes = require('./channels/channel-types')
const constants = require('./contstants')

/**
 * The texts a node signs in a handshake. A text names its connection and the keys of both ends. Every text ends
 * with its id, a lower-case version 4 UUID, made fresh for each challenge.
 */

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const idLength = 36

/**
 * The 0.13 shape: the prefix and one id
 * @param {string} id - challenge id
 * @returns {string}
 */
function oldShape(id) {
    return constants.payloadPrefix + id
}

/**
 * The orchestrator's challenge to a node
 * @param {string} id - challenge id
 * @returns {string}
 */
function orchestratorText(id) {
    return `reflector-node:orchestrator:${id}`
}

/**
 * The other orchestrator challenge a node signs on its orchestrator connection
 * @param {string} id - challenge id
 * @returns {string}
 */
function orchestratorLockText(id) {
    return `reflector-orchestrator:${id}`
}

/**
 * A challenge on a connection between two nodes. Both ends send it, each with its own id
 * @param {string} listenerKey - key of the node that listens
 * @param {string} diallerKey - key of the node that dialled
 * @param {string} id - challenge id
 * @returns {string}
 */
function peerText(listenerKey, diallerKey, id) {
    return `reflector-node:peer:${listenerKey}:${diallerKey}:${id}`
}

/**
 * @param {ChannelTypes} channelType - the connection the text arrived on
 * @param {string} remoteKey - key of the peer the connection is with
 * @param {string} ownKey - this node's key
 * @param {string} id - challenge id
 * @returns {string[]}
 */
function getSignableTexts(channelType, remoteKey, ownKey, id) {
    switch (channelType) {
        case ChannelTypes.ORCHESTRATOR:
            return [orchestratorText(id), orchestratorLockText(id), oldShape(id)]
        case ChannelTypes.OUTGOING: //this node dialled the peer, so the peer listens
            return [peerText(remoteKey, ownKey, id), oldShape(id)]
        case ChannelTypes.INCOMING: //the peer dialled this node
            return [peerText(ownKey, remoteKey, id), oldShape(id)]
        default:
            return []
    }
}

/**
 * Whether a node signs a challenge text on a connection. It signs the texts of that connection, and the old shape for
 * 0.13 peers and for the orchestrator before this change; any other text is refused
 * @param {ChannelTypes} channelType - the connection the text arrived on
 * @param {string} remoteKey - key of the peer the connection is with; the orchestrator connection has none
 * @param {string} ownKey - this node's key
 * @param {any} text - the text to sign
 * @returns {boolean}
 */
function isSignable(channelType, remoteKey, ownKey, text) {
    if (typeof text !== 'string')
        return false
    const id = text.slice(-idLength) //every text ends with its id
    if (!idPattern.test(id))
        return false
    return getSignableTexts(channelType, remoteKey, ownKey, id).includes(text)
}

module.exports = {oldShape, orchestratorText, orchestratorLockText, peerText, isSignable}

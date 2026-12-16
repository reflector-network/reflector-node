const ChannelTypes = require('../../ws-server/channels/channel-types')
const logger = require('../../logger')
const OutgoingChannel = require('../../ws-server/channels/outgoing-channel')
const container = require('../container')
const Node = require('./node')

/**
 * @typedef {import('../../ws-server/channels/incoming-channel')} IncomingChannel
 * @typedef {import('@reflector/reflector-shared').Node} ConfigNode
 */

/**
 * Peers are considered silent if no message (pong or application frame) has
 * arrived within this window. Silent peers are excluded from the connected
 * set so they do not gate consensus-sensitive waits like TimestampSyncItem.
 */
const SILENT_PEER_THRESHOLD_MS = 30_000

class NodesManager {
    /**
     * @type {Map<String, Node>}
     * @private
     */
    __nodes = new Map()

    getConnectedNodes() {
        return [...this.__nodes.values()]
            .filter(n => n.isReady(ChannelTypes.OUTGOING) && n.isFresh(ChannelTypes.OUTGOING, SILENT_PEER_THRESHOLD_MS))
            .map(n => n.pubkey)
    }

    async broadcast(message) {
        const broadcasted = []
        for (const node of this.__nodes.values())
            broadcasted.push(this.sendTo(node.pubkey, message))
        await Promise.allSettled(broadcasted)
    }

    /**
     * @param {string} pubkey - the peer
     * @returns {number} bytes the outgoing socket to the peer holds unsent
     */
    getUnsentBytes(pubkey) {
        return this.__nodes.get(pubkey)?.getUnsentBytes(ChannelTypes.OUTGOING) ?? 0
    }

    async sendTo(pubkey, message) {
        const node = this.__nodes.get(pubkey)
        if (!node)
            return
        try {
            if (node.isReady(ChannelTypes.OUTGOING))
                await node.send(message, ChannelTypes.OUTGOING)
        } catch (err) {
            logger.error({err}, `Error sending message ${message.type} to ${pubkey}`)
        }
    }

    /**
     * Add a new validated incoming connection. Unvalidated or unknown connections are closed and the
     * existing channel is left untouched.
     * @param {IncomingChannel} connection - new connection
     */
    addConnection(connection) {
        const node = this.__nodes.get(connection.pubkey)
        if (!node || !connection.isValidated) {
            connection.close(1008, 'Unauthorized', true)
            return
        }
        node.assignIncommingWebSocket(connection)
    }

    /**
     * @param {string} pubkey - pubkey
     * @returns {boolean}
     */
    hasNode(pubkey) {
        return this.__nodes.has(pubkey)
    }

    /**
     * @param {Map<string, ConfigNode>} configNodes - nodes from settings
     */
    setNodes(configNodes) {
        const allNodePubkeys = new Set([...configNodes.keys(), ...this.__nodes.keys()])
        for (const pubkey of allNodePubkeys) {
            if (pubkey === container.settingsManager.appConfig.publicKey) //skip self
                continue
            const settingsNode = configNodes.get(pubkey)
            const currentNode = this.__nodes.get(pubkey)
            if (!settingsNode) {
                const node = this.__nodes.get(pubkey)
                node.close()
                this.__nodes.delete(pubkey)
                continue
            }
            if (!currentNode) {
                const node = new Node(pubkey)
                this.__nodes.set(pubkey, node)
            }
            if (settingsNode.url === currentNode?.url)
                continue
            const node = this.__nodes.get(pubkey)
            node.assignOutgoingWebSocket(settingsNode.url ? new OutgoingChannel(pubkey, settingsNode.url) : null)
        }
    }
}

module.exports = new NodesManager()
const {Keypair} = require('@stellar/stellar-sdk')
const logger = require('../../logger')
const ChannelTypes = require('../../ws-server/channels/channel-types')
const MessageTypes = require('../../ws-server/handlers/message-types')
const NodeStates = require('./node-states')

/**
 * @typedef {import('../../ws-server/channels/incoming-channel')} IncomingChannel
 * @typedef {import('../../ws-server/channels/outgoing-channel')} OutgoingChannel
 * @typedef {import('../../ws-server/channels/channel-base')} ChannelBase
 */

class Node {
    /**
     * @type {IncomingChannel}
     * @private
     */
    __incommingChannel = null

    /**
     * @type {OutgoingChannel}
     * @private
     */
    __outgoingChannel = null

    /**
     * @param {string} pubkey - the public key of the node
     */

    constructor(pubkey) {
        if (!pubkey)
            throw new Error('Node public key is required')
        this.pubkey = pubkey
        this.keypair = Keypair.fromPublicKey(pubkey)
    }

    get url() {
        return this.__outgoingChannel?.url
    }

    /**
     * @param {ChannelTypes} channelType - the channel type
     * @returns {number} bytes the channel's socket holds unsent
     */
    getUnsentBytes(channelType) {
        return this.__getChannel(channelType)?.bufferedAmount ?? 0
    }

    /**
     * @param {message} message - the message to send
     * @param {ChannelTypes} channelType - the channel type
     */
    async send(message, channelType = ChannelTypes.INCOMING) {
        const channel = this.__getChannel(channelType)
        if (!channel?.isReady)
            throw new Error(`Channel ${channelType} is not ready`)
        await channel.send(message)
    }

    /**
     * @param {IncomingChannel} connection - the incoming websocket from the node
     */
    assignIncommingWebSocket(connection) {
        this.__incommingChannel?.close(1001, 'New connection', true)
        this.__incommingChannel = connection
        setTimeout(async () => {
            try {
                await this.send({
                    type: MessageTypes.STATE,
                    data: {state: NodeStates.READY}
                })
            } catch (err) {
                logger.error({msg: 'Error sending state message', nodePubkey: this.pubkey, err: err.message})
            }
        }, 1000)

    }

    /**
     * @param {ChannelTypes} channelType - the channel type
     * @returns {boolean}
     */
    isReady(channelType) {
        const channel = this.__getChannel(channelType)
        return channel?.isReady
    }

    /**
     * @param {ChannelTypes} channelType - which channel to check
     * @param {number} staleThresholdMs - max age in ms for the channel to count as fresh
     * @returns {boolean}
     */
    isFresh(channelType, staleThresholdMs) {
        const channel = this.__getChannel(channelType)
        return channel ? channel.isFresh(staleThresholdMs) : false
    }

    /**
     * @param {OutgoingChannel} connection - reflector node connection
     */
    assignOutgoingWebSocket(connection) {
        this.__outgoingChannel?.close(1000, 'New connection', true)
        this.__outgoingChannel = connection
    }

    /**
     * Close the node
     */
    close() {
        try {
            if (this.timeoutId)
                clearTimeout(this.timeoutId)
            this.__incommingChannel?.close(1001, 'Node closed', true)
            this.__outgoingChannel?.close(1000, 'Node closed', true)
        } catch (err) {
            logger.error({err, nodePubkey: this.pubkey, msg: 'Error closing node'})
        }
    }

    /**
     * @param {ChannelTypes} channelType - the channel type
     * @returns {ChannelBase}
     * */

    __getChannel(channelType) {
        switch (channelType) {
            case ChannelTypes.INCOMING: {
                return this.__incommingChannel
            }
            case ChannelTypes.OUTGOING: {
                return this.__outgoingChannel
            }
            default:
                return null
        }
    }
}

module.exports = Node
const ChannelTypes = require('../channels/channel-types')
const container = require('../../domain/container')
const {isSignable} = require('../handshake-texts')
const MessageTypes = require('./message-types')
const BaseHandler = require('./base-handler')

/**
 * @typedef {import('../channels/channel-base')} ChannelBase
 */

class HandshakeRequestHandler extends BaseHandler {

    allowedChannelTypes = [ChannelTypes.OUTGOING, ChannelTypes.INCOMING, ChannelTypes.ORCHESTRATOR]

    allowAnonymous = true

    /**
     * Signs the other side's challenge, but only a text that fits this connection (see handshake-texts). The error for
     * a refused text does not carry it: the channel sends the message back and logs it
     * @param {ChannelBase} channel - channel
     * @param {any} message - message to handle
     * @returns {any}
     */
    handle(channel, message) {
        const authPayload = message.data?.payload
        if (!authPayload)
            throw new Error('Payload is required')
        const {keypair, publicKey} = container.settingsManager.appConfig
        if (!isSignable(channel.type, channel.pubkey, publicKey, authPayload))
            throw new Error('Handshake text refused')
        const signature = Buffer.from(keypair.sign(Buffer.from(authPayload))).toString('hex')
        return {type: MessageTypes.HANDSHAKE_RESPONSE, data: {signature}}
    }
}

module.exports = HandshakeRequestHandler
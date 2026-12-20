const {v4: uuidv4} = require('uuid')
const MessageTypes = require('../handlers/message-types')
const logger = require('../../logger')
const container = require('../../domain/container')
const {peerText} = require('../handshake-texts')
const OutgoingChannelBase = require('./outgoing-channel-base')
const ChannelTypes = require('./channel-types')

/**
 * Handles the ws channel and its events. Restarts on failure.
 */
class OutgoingChannel extends OutgoingChannelBase {

    type = ChannelTypes.OUTGOING

    //the base constructor connects before this class's fields are set, so the challenge is made here, on every connect
    __connect() {
        //the peer this node dialled listens, and this node is the dialler
        this.authPayload = peerText(this.pubkey, container.settingsManager.appConfig.publicKey, uuidv4())
        super.__connect()
    }

    __onOpen() {
        super.__onOpen()
        this.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {payload: this.authPayload}})
            .catch(err => logger.error(err))
    }
}

module.exports = OutgoingChannel
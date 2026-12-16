const ChannelTypes = require('../channels/channel-types')
const NodeStates = require('../../domain/nodes/node-states')
const runnerManager = require('../../domain/runners/runner-manager')
const SubscriptionsRunner = require('../../domain/runners/subscriptions-runner')
const container = require('../../domain/container')
const BaseHandler = require('./base-handler')
const {countRefusal} = require('../../domain/nodes/peer-refusals')

//sockets already answered; a further READY on one is counted in the sender's refusal summary
const answeredSockets = new WeakSet()

class StateHandler extends BaseHandler {

    allowedChannelTypes = [ChannelTypes.OUTGOING]

    handle(channel, message) {
        switch (message.data.state) {
            case NodeStates.READY: {
                //a READY is answered once per socket; the peer sends it once, when it registers our connection
                const socket = channel.__ws || channel
                if (answeredSockets.has(socket)) {
                    countRefusal(channel.pubkey, {readyFrames: 1}, {reason: 'READY already answered on this connection'})
                    return
                }
                answeredSockets.add(socket)
                for (const runner of runnerManager.all()) {
                    runner.broadcastSignatureTo(channel.pubkey)
                    if (runner instanceof SubscriptionsRunner)
                        runner.sendSyncDataTo(channel.pubkey)
                }
                container.tradesManager.sendTradesData(channel.pubkey)
            }
                break
            default:
                throw new Error(typeof message.data.state === 'number' ? `State ${message.data.state} is not supported` : 'Unknown state is not supported')
        }
    }
}
module.exports = StateHandler

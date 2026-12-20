const {getDataHash, verifySignature} = require('@reflector/reflector-shared')
const ChannelTypes = require('../channels/channel-types')
const container = require('../../domain/container')
const nonceManager = require('../nonce-manager')
const BaseHandler = require('./base-handler')
const {parseRouteBinding} = require('./control-message-auth')

function validateMessage(message, getDataFn) {
    if (!message.data)
        throw new Error('Data is required')
    const {publicKey} = container.settingsManager.appConfig
    const {signature, nonce, data} = getDataFn()
    if (!nonce || !signature)
        throw new Error('Nonce and signature are required')

    const verified = verifySignature(
        publicKey,
        signature,
        getDataHash(data, publicKey)
    )
    if (nonceManager.getNonce(nonceManager.nonceTypes.GATEWAYS) >= nonce //if nonce is outdated
        || !verified) //if signature is invalid
        throw new Error('Signature or nonce is not valid')

    nonceManager.setNonce(nonceManager.nonceTypes.GATEWAYS, nonce)
}


class GatewaysGetHandler extends BaseHandler {

    allowedChannelTypes = [ChannelTypes.ORCHESTRATOR]

    allowAnonymous = true

    handle(_, message) {
        const getDataFn = () => {
            const {signature, data} = message.data
            //the orchestrator signs the route path without its leading slash, then ?, then the sorted query
            const {path, params} = parseRouteBinding(data.payload)
            if (path !== 'gateways')
                throw new Error('Signed request was made for another route')
            const nonce = parseInt(params.get('nonce'), 10)
            return {signature, nonce, data: data.payload}
        }
        validateMessage(message, getDataFn)
        const {settingsManager} = container
        const {urls, configuredUrls, challenge, signedOnly} = settingsManager.gateways
        //report what was pushed, not the subset that passed validation; `urls` is the routing set, and the ?? keeps
        //this working against a settingsManager stub that predates configuredUrls
        const reply = {urls: configuredUrls ?? urls, challenge, signedOnly: signedOnly === true}
        //configured but none usable: say so, so the list is not read as an ordinary one - or, after an unreadable
        //gateways.json, as a single blank entry
        if (Array.isArray(urls) && urls.length === 0)
            reply.unusable = true
        return reply
    }
}

class GatewaysPostHandler extends BaseHandler {

    allowedChannelTypes = [ChannelTypes.ORCHESTRATOR]

    allowAnonymous = true

    handle(_, message) {
        const getDataFn = () => {
            const {signature, data} = message.data
            return {signature, nonce: data.nonce, data}
        }
        validateMessage(message, getDataFn)
        const {settingsManager} = container
        const gateways = {urls: message.data.data.urls, challenge: message.data.data.challenge, signedOnly: message.data.data.signedOnly}
        settingsManager.setGateways(gateways)
    }
}

module.exports = {GatewaysGetHandler, GatewaysPostHandler}
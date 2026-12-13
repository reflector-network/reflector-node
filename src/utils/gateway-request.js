const container = require('../domain/container')
const gatewayModes = require('../domain/gateway-modes')
const {makeRequest} = require('./requests-helper')

const gatewayRequestTimeout = 5000

/**
 * Sends one request to a gateway the way its mode says: signed with key 2, which is never sent, or with key 1 in the
 * header. A refusal, or an answer that could not be verified, is noted so the gateway is probed; a verified answer to
 * a signed request is noted as the gateway's proof that it holds key 2. The request is sent once. Before the settings
 * manager holds a gateways object there are no keys, and nothing is sent.
 * @param {string} gatewayUrl - gateway base url
 * @param {string} path - path below the gateway's base url, which a signed request is signed over
 * @param {Object} [options] - request options
 * @param {string} [options.method] - request method, GET when left out
 * @param {any} [options.data] - request body
 * @param {boolean} [options.encrypted] - send the body encrypted; only a signed request can, a request with key 1 is
 * sent as it is
 * @returns {Promise<any>} the response
 * @throws {Error} with a safeMessage, when there is no gateways object
 */
async function gatewayRequest(gatewayUrl, path, options = {}) {
    const gateways = container.settingsManager?.gateways
    if (!gateways) {
        const error = new Error('Gateway settings are not loaded')
        error.safeMessage = error.message
        throw error
    }
    const {gatewayValidationKey, gatewaySigningKey} = gateways
    //a list marked signedOnly is never sent key 1, whatever mode the gateway is in
    const signed = gateways.signedOnly === true || gatewayModes.getMode(gatewayUrl) === 'signed'
    const request = {timeout: gatewayRequestTimeout, validateSsrf: true}
    if (options.method !== undefined)
        request.method = options.method
    if (options.data !== undefined)
        request.data = options.data
    //one or the other, never both: makeRequest keeps the caller's headers when it signs
    if (signed) {
        request.gatewaySignature = {key: gatewaySigningKey, target: path}
        if (options.encrypted)
            request.gatewaySignature.encryptBody = true
    } else
        request.headers = {'x-gateway-validation': gatewayValidationKey}

    let response
    try {
        response = await makeRequest(gatewayUrl + path, request)
    } catch (e) {
        if (e?.gatewayStatus !== undefined || e?.response?.status === 407)
            gatewayModes.noteRefusal(gatewayUrl)
        throw e
    }
    //key 2 comes from the challenge alone: a new list under the same challenge keeps the proof, and an answer signed
    //with the key of a challenge that has since been replaced proves nothing about the new one
    if (signed && container.settingsManager?.gateways?.challenge === gateways.challenge)
        gatewayModes.noteProof(gatewayUrl)
    return response
}

module.exports = {gatewayRequest}

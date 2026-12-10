const logger = require('../logger')
const {makeRequest, loggableHost} = require('../utils/requests-helper')
const {privateAddressMessage} = require('../utils/ssrf-validator')
const {isVersionBelow} = require('../utils/utils')
const container = require('./container')
const dataSourceManager = require('./data-sources-manager')

/**
 * @typedef {'signed'|'key'} GatewayMode
 */

/**
 * The gateways object the settings manager installs
 * @typedef {Object} Gateways
 * @property {?Array<string>} urls - the usable gateway urls: null when none is configured, empty when none is usable
 * @property {string} challenge - gateway challenge both keys come from
 * @property {string} gatewayValidationKey - key 1, which an old gateway takes in the header
 * @property {string} gatewaySigningKey - key 2, which signs requests and is never sent
 */

/**
 * @typedef {Object} GatewayState
 * @property {GatewayMode} mode - how requests to the gateway are sent
 * @property {boolean} settled - a probe or a verified answer has decided the mode at least once
 * @property {boolean} proved - the gateway has given the node a correctly signed answer, so it holds key 2
 * @property {boolean} refusesBoth - a probe found both keys refused, and since then the gateway has neither given a
 * verified answer nor taken key 1; a later probe that gets no answer, or another error, leaves it set
 * @property {boolean} privateAddress - the node's own address rule refused a probe of it: the host resolves to a
 * private or reserved address, so the gateway is in key mode without having been asked; an answer from the gateway
 * clears it
 * @property {boolean} due - the gateway is to be probed in the next round
 * @property {number} lastProbe - when its last probe started, in milliseconds
 */

//the lowest gateway version that takes signed requests
const minGatewayVersion = '1.1.0'
//a gateway in key mode is asked with a signed request again after this long, so a gateway created again at the same
//address is picked up
const keyModeProbeInterval = 60 * 60 * 1000
const probeTimeout = 5000
//the most of a reported version a log line carries
const maxLoggedVersionLength = 32

const outdatedMessage = 'Gateway is outdated: create it again with the current script of the admin dashboard'
const refusesBothMessage = 'Gateway refuses both keys: wrong key, clock more than 2 minutes off, or not a gateway. ' +
    'A gateway started with the old key has to be created again with the current script of the admin dashboard'
const privateAddressWarning = 'Gateway is at a private address: the node cannot ask it, so it gets the key and serves ' +
    'exchange requests only'
const settleFailedMessage = 'Gateway modes could not be settled; the next metrics round tries again'

/**
 * Keeps how the node talks to each gateway of its list. A gateway is in signed mode until it shows it is an old one:
 * it refused a signed request or answered it without a valid signature, and then took the same request with key 1.
 * A gateway that has once given a correctly signed answer holds key 2 and is never sent key 1 again, until the challenge
 * changes or the node restarts; a new list under the same challenge keeps that proof for every gateway that stays in it.
 * A gateway whose host resolves to a private address cannot be asked by the node at all; it is put in key mode, so the
 * exchanges connector sends it key 1 as a node before 0.14.0 did. Key 2 only signs; it never leaves the node.
 */
class GatewayModes {
    /**
     * The gateways object the modes belong to
     * @type {?Gateways}
     * @private
     */
    __gateways = null

    /**
     * @type {Map<string, GatewayState>}
     * @private
     */
    __states = new Map()

    /**
     * The signed urls the exchanges connector was last given, in list order
     * @type {string[]}
     * @private
     */
    __connectorSignedUrls = []

    /**
     * The probe that is running for each gateway url: a gateway is asked by one probe at a time
     * @type {Map<string, Promise<void>>}
     * @private
     */
    __probes = new Map()

    /**
     * Takes a new gateway list. Under the same challenge a gateway that stays keeps its mode and its proof; under
     * another challenge every gateway starts over. Every gateway of the list is probed in the next round.
     * @param {Gateways} gateways - the object the settings manager installs
     */
    setGateways(gateways) {
        const sameChallenge = !!this.__gateways && this.__gateways.challenge === gateways?.challenge
        const previous = sameChallenge ? this.__states : new Map()
        const states = new Map()
        for (const url of urlsOf(gateways)) {
            const state = previous.get(url) ||
                {mode: 'signed', settled: false, proved: false, refusesBoth: false, privateAddress: false, lastProbe: 0}
            state.due = true
            states.set(url, state)
        }
        this.__gateways = gateways || null
        this.__states = states
        //the settings manager hands the connector the signed urls of the new list itself
        this.__connectorSignedUrls = this.getSignedUrls()
    }

    /**
     * @param {string} url - gateway url
     * @returns {GatewayMode} how requests to the gateway are sent; signed for a gateway nothing is known about
     */
    getMode(url) {
        return this.__states.get(url)?.mode || 'signed'
    }

    /**
     * @returns {string[]} the gateways of the list in signed mode, in list order
     */
    getSignedUrls() {
        return urlsOf(this.__gateways).filter(url => this.getMode(url) === 'signed')
    }

    /**
     * A request to the gateway was refused, or its answer could not be verified: the gateway is probed at once, so its
     * mode is settled before the next metrics round. While a probe of it runs, no other is started; the gateway stays
     * due, and the next round asks it again.
     * @param {string} url - gateway url
     */
    noteRefusal(url) {
        const state = this.__states.get(url)
        if (!state)
            return
        state.due = true
        //not awaited: the request that was refused is not held up by the probe
        this.probe(url)
            .catch(err => logger.warn({msg: settleFailedMessage, err: err?.message}))
    }

    /**
     * A signed request of the node to the gateway got a verified answer: the gateway holds key 2, as a probe that got
     * a verified answer shows. When that takes it out of key mode, the exchanges connector is told at once.
     * @param {string} url - gateway url
     */
    noteProof(url) {
        if (!this.__recordProof(url))
            return
        try {
            this.__handOver()
        } catch (err) {
            //the request that brought the proof succeeded and stays a success; the next probe or round tells the
            //connector again
            logger.warn({msg: settleFailedMessage, err: err?.message})
        }
    }

    /**
     * Probes, one gateway at a time, every gateway that is due: the whole list after it was set, a gateway that was
     * noted, and a gateway in key mode an hour after its last probe. A probe that is already running for a gateway is
     * waited for, not doubled. The exchanges connector is given the set of signed gateways after each probe that
     * changed it, and again at the end of the round if a hand-over failed. Before the settings manager holds a gateways
     * object the round does nothing.
     * @returns {Promise<void>}
     * @throws {Error} when the exchanges connector could not take the set at the end of the round
     */
    async probeDue() {
        //the metrics worker can run before the settings are loaded; handing the connector no gateways object would
        //read as "no gateways configured", which sends price requests direct
        if (!container.settingsManager?.gateways)
            return
        const gateways = this.__gateways
        for (const url of urlsOf(gateways)) {
            //a new list or challenge has every gateway due already, and its own round probes them. A gateway that
            //became due again while its probe ran is asked again
            while (this.__gateways === gateways && (this.__probes.has(url) || this.__isDue(url)))
                //a failed hand-over does not stop the round: it is made again below, which reports it
                await this.probe(url).catch(() => {})
        }
        this.__handOver()
    }

    /**
     * Asks one gateway for its version, signed first, and settles its mode from the answers; then gives the exchanges
     * connector the set of signed gateways if it changed. One probe per gateway runs at a time: while one runs, it is
     * the one returned.
     * @param {string} url - gateway url
     * @returns {Promise<void>}
     * @throws {Error} when the exchanges connector could not take the set
     */
    probe(url) {
        let running = this.__probes.get(url)
        if (!running) {
            running = this.__probe(url).finally(() => this.__probes.delete(url))
            this.__probes.set(url, running)
        }
        return running
    }

    /**
     * @param {string} url - gateway url
     * @returns {Promise<void>}
     * @private
     */
    async __probe(url) {
        await this.__ask(url)
        this.__handOver()
    }

    /**
     * Settles a gateway's mode from its answers. A verified answer is recorded as proof while the challenge is the one
     * the probe started with, even when the list changed meanwhile; anything else is recorded only when neither the
     * list nor the challenge changed while the gateway was asked.
     * @param {string} url - gateway url
     * @returns {Promise<void>}
     * @private
     */
    async __ask(url) {
        const gateways = this.__gateways
        const state = this.__states.get(url)
        if (!gateways || !state)
            return
        state.due = false
        state.lastProbe = Date.now()
        const host = loggableHost(url)
        const probeUrl = url + '/'

        let signedRefusal
        try {
            await makeRequest(probeUrl, {
                timeout: probeTimeout,
                validateSsrf: true,
                gatewaySignature: {key: gateways.gatewaySigningKey, target: '/'}
            })
            //a proof is of key 2, which only the challenge changes: a new list under the same challenge keeps it
            if (this.__gateways?.challenge === gateways.challenge)
                this.__recordProof(url)
            return
        } catch (e) {
            //a gateway that proved key 2 is never sent key 1, whatever happens now
            if (this.__gateways !== gateways || state.proved)
                return
            if (isPrivateAddressRefusal(e)) {
                //the node refused to send the request: it may not ask this gateway with either key. Key mode lets the
                //exchanges connector, which does not apply that rule, send it key 1 as a node before 0.14.0 did
                setMode(url, state, 'key')
                if (!state.privateAddress) {
                    state.privateAddress = true
                    logger.warn({msg: privateAddressWarning, host})
                }
                return
            }
            if (e?.gatewayStatus !== undefined || e?.response)
                state.privateAddress = false //it answered, so the node can ask it
            //no answer, or an answer the gateway signed, says nothing about which key it holds
            if (e?.gatewayStatus === undefined)
                return
            signedRefusal = e
        }

        let response
        try {
            response = await makeRequest(probeUrl, {
                timeout: probeTimeout,
                validateSsrf: true,
                headers: {'x-gateway-validation': gateways.gatewayValidationKey}
            })
        } catch (e) {
            if (this.__gateways !== gateways || state.proved || e?.response?.status !== 407 || state.refusesBoth)
                return
            //a broken route: the mode stays as it is, and the warning is written once for as long as it lasts
            state.refusesBoth = true
            logger.warn({msg: refusesBothMessage, host, reason: signedRefusal.safeMessage})
            return
        }
        //a verified answer to a request of the node may have arrived meanwhile, and then key mode is out
        if (this.__gateways !== gateways || state.proved)
            return
        state.refusesBoth = false
        setMode(url, state, 'key')
        const version = Object(response?.data).version
        if (isVersionBelow(version, minGatewayVersion))
            logger.warn({
                msg: outdatedMessage,
                host,
                version: typeof version === 'string' ? version.slice(0, maxLoggedVersionLength) : 'unknown',
                required: minGatewayVersion
            })
    }

    /**
     * @param {string} url - gateway url
     * @returns {boolean} the gateway is to be probed now
     * @private
     */
    __isDue(url) {
        const state = this.__states.get(url)
        if (!state)
            return false
        return state.due || (state.mode === 'key' && Date.now() - state.lastProbe >= keyModeProbeInterval)
    }

    /**
     * @param {string} url - gateway url
     * @returns {boolean} the gateway is in the list, and its proof is recorded
     * @private
     */
    __recordProof(url) {
        const state = this.__states.get(url)
        if (!state)
            return false
        recordProof(url, state)
        return true
    }

    /**
     * Gives the exchanges connector the gateways that get signed requests, when the set changed since it was last told
     * @throws {Error} when the connector call fails
     * @private
     */
    __handOver() {
        const signedUrls = this.getSignedUrls()
        const current = container.settingsManager?.gateways
        if (!current || sameUrls(signedUrls, this.__connectorSignedUrls))
            return
        dataSourceManager.setGateways(current, signedUrls)
        //only once the connector took it: a call that threw leaves the next probe or round to tell it again
        this.__connectorSignedUrls = signedUrls
    }
}

/**
 * Records that the gateway holds key 2: it is in signed mode, out of the state of refusing both keys, and reachable
 * @param {string} url - gateway url
 * @param {GatewayState} state - its state
 */
function recordProof(url, state) {
    state.proved = true
    state.refusesBoth = false
    state.privateAddress = false
    setMode(url, state, 'signed')
}

/**
 * @param {any} error - error of a request to the gateway
 * @returns {boolean} the node's own address rule refused the request before anything was sent: the host resolves to a
 * private or reserved address
 */
function isPrivateAddressRefusal(error) {
    return !!error?.safeMessage && error.safeMessage === privateAddressMessage
}

/**
 * Sets the mode, with one log line the first time it is settled and whenever it changes
 * @param {string} url - gateway url
 * @param {GatewayState} state - its state
 * @param {GatewayMode} mode - the settled mode
 */
function setMode(url, state, mode) {
    if (state.settled && state.mode === mode)
        return
    state.mode = mode
    state.settled = true
    logger.info({msg: 'Gateway mode', host: loggableHost(url), mode})
}

/**
 * @param {?Gateways} gateways - gateways object
 * @returns {string[]} its usable urls; none when no gateways are configured or none is usable
 */
function urlsOf(gateways) {
    return Array.isArray(gateways?.urls) ? gateways.urls : []
}

/**
 * @param {string[]} a - urls
 * @param {string[]} b - urls
 * @returns {boolean} both hold the same urls in the same order
 */
function sameUrls(a, b) {
    return a.length === b.length && a.every((url, i) => url === b[i])
}

module.exports = new GatewayModes()

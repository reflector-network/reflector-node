const WebSocket = require('ws')
const {v4: uuidv4} = require('uuid')
const logger = require('../../logger')
const container = require('../../domain/container')
const MessageTypes = require('../handlers/message-types')
const {isDebugging} = require('../../utils/utils')
const ChannelTypes = require('./channel-types')

class ChannelBase {

    /**
     * @param {string} pubkey - the pubkey of the node
     * */
    constructor(pubkey) {
        if (this.constructor === ChannelBase)
            throw new Error('BaseWebSocketChannel is abstract class')
        if (!pubkey && this.constructor.name !== 'OrchestratorChannel')
            throw new Error('pubkey is required')
        this.pubkey = pubkey
    }

    /**
     * @type {WebSocket.WebSocket}
     */
    __ws = null

    /**
     * @type {[string]: {resolve: (value: any) => void, reject: (reason?: any) => void}}
     */
    __requests = {}

    /**
     * @type {string}
     */
    pubkey = null

    /**
     * @type {ChannelTypes}
     */
    type = null

    /**
     * @type {string}
     */
    authPayload = null

    get isOpen() {
        return this.__ws?.readyState === WebSocket.OPEN
    }

    /**
     * @returns {number} bytes the socket has accepted and not yet sent
     */
    get bufferedAmount() {
        return this.__ws?.bufferedAmount ?? 0
    }

    validated() {
        this.__isValidated = true
    }

    __isValidated = false

    //eslint-disable-next-line class-methods-use-this
    get isValidated() {
        return this.__isValidated
    }

    get isReady() {
        return this.isOpen && this.isValidated
    }

    /**
     * @param {any} message - message to send
     * @param {number} [timeout] - response deadline in ms; defaults to 5 s (1 h when debugging)
     * @returns {Promise<any>}
     */
    send(message, timeout = null) {
        return new Promise((resolve, reject) => {
            if (!message.responseId) {
                const requestId = uuidv4()
                message.requestId = requestId
                const requestTimeout = timeout || (isDebugging() ? 60 * 1000 * 60 : 5000)
                const responseTimeout = setTimeout(() => {
                    delete this.__requests[requestId]
                    const error = new Error(`Request timed out after ${requestTimeout}. Message: ${message.type}. ${this.__getConnectionInfo(true)}`)
                    error.timeout = true
                    reject(error)
                }, requestTimeout)
                this.__requests[requestId] = {
                    resolve,
                    reject,
                    responseTimeout
                }
            }
            try {
                if (!this.__ws || this.__ws.readyState !== WebSocket.OPEN) {
                    reject(new Error(`Connection is not open. ${this.__getConnectionInfo(true)}`))
                    return
                }
                this.__ws.send(JSON.stringify(message), (err) => {
                    if (err) {
                        reject(err)
                    } else {
                        if (message.responseId)
                            resolve()
                    }
                })
            } catch (err) {
                reject(err)
            }
        })
    }

    close(code, reason, terminate = true) {
        if (Buffer.byteLength(reason) > 123) {
            logger.warn({msg: 'Reason is too long. Truncating to 123 bytes', reason})
            reason = Buffer.from(reason).subarray(0, 123).toString()
        }
        this.__termination = terminate
        const ws = this.__ws
        if (ws) {
            ws.closeTimeout = setTimeout(() => {
                ws.close(code, reason)
            }, 5000)
            if (ws.readyState === WebSocket.CONNECTING) {
                ws.removeAllListeners('open')
                ws.on('open', () => {
                    ws.close(code, reason)
                })
            } else if (ws.readyState === WebSocket.OPEN) {
                ws.close(code, reason)
            } else if (ws.readyState === WebSocket.CLOSED) {
                this.__closeAndInvalidate(ws, code, reason)
            }
        }
    }

    /**
     * @protected
     * @returns {WebSocket.WebSocket}
     */
    __assignListeners() {
        return this.__ws
            .addListener('close', (code, reason) => this.__onClose(code, reason))
            .addListener('error', (error) => this.__onError(error))
            .addListener('message', async (message) => await this.__onMessage(message))
            .addListener('pong', () => this.__onPong())
    }

    __pingTimeout

    __pongTimeout

    /**
     * Number of consecutive pong timeouts since last proof-of-life.
     * Reset whenever a pong or any application message arrives.
     * @type {number}
     */
    __missedPongs = 0

    /**
     * Timestamp (ms) of the most recent inbound pong or application message.
     * Read by the domain layer via Node.isFresh() so silent channels can be
     * excluded from the connected-nodes set without coupling ws-server to
     * the domain layer.
     * @type {number}
     */
    __lastMessageAt = 0

    /**
     * @param {number} staleThresholdMs - max age in ms for this channel to count as fresh
     * @returns {boolean}
     */
    isFresh(staleThresholdMs) {
        return Date.now() - this.__lastMessageAt <= staleThresholdMs
    }

    __onPong() {
        this.__onProofOfLife()
    }

    /**
     * Treat an inbound pong or application message as proof of peer liveness:
     * clear the in-flight pong timer, reset the missed-pong counter, ensure
     * the next ping is scheduled, and stamp the channel's last-message time.
     * Called from both __onPong and __onMessage so a steady stream of gossip
     * does not silently halt the keepalive cycle when a single pong is lost.
     * @protected
     */
    __onProofOfLife() {
        this.__missedPongs = 0
        this.__lastMessageAt = Date.now()
        if (this.__pongTimeout) {
            clearTimeout(this.__pongTimeout)
            this.__pongTimeout = null
        }
        this.__pingTimeout = this.__pingTimeout || setTimeout(() => {
            this.__pingTimeout = null
            this.__startPingPong()
        }, 10000)
    }

    __startPingPong() {
        if (this.__ws?.readyState !== WebSocket.OPEN) {
            this.close(1001, `Connection closed due to state ${this.__ws?.readyState}`, this.isIncoming)
            return
        }

        //10s/attempt tolerates event-loop blocks, TCP retransmits and head-of-line
        //blocking behind larger gossip frames. Three consecutive misses (~30s total
        //silence) indicates a genuinely unresponsive peer.
        const timeout = isDebugging() ? 60 * 1000 * 60 : 4000
        this.__pongTimeout = setTimeout(() => {
            this.__missedPongs += 1
            if (this.__missedPongs >= 3) {
                this.close(1001, `Connection closed after ${this.__missedPongs} missed pongs ${this.__getConnectionInfo(true)}`, this.isIncoming)
                return
            }
            this.__startPingPong()
        }, timeout)

        this.__ws.ping()
    }

    /**
     * @param {any} rawMessage - message from websocket
     * @protected
     */
    async __onMessage(rawMessage) {
        this.__onProofOfLife()
        try {
            const message = JSON.parse(rawMessage)
            let result = undefined
            if (message.type !== undefined
                && [MessageTypes.ERROR, MessageTypes.OK].indexOf(message.type) === -1
            ) //message requires handling
                try {
                    result = await container.handlersManager.handle(this, message) || {type: MessageTypes.OK, responseId: message.requestId}
                } catch (err) {
                    logger.debug({msg: 'Error occurred while handling message', err})
                    result = {
                        type: MessageTypes.ERROR,
                        error: err.message,
                        responseId: message.requestId
                    }
                }
            else
                result = message
            if (message.requestId) { //message requires response
                if (!result)
                    result = {type: MessageTypes.ERROR, error: 'No response'}
                else if (result.type === undefined)
                    result = {type: MessageTypes.OK, data: result}
                result.responseId = message.requestId
                await this.send(result)
                return
            }
            if (message.responseId) {
                const request = this.__requests[message.responseId]
                if (request) {
                    delete this.__requests[message.responseId]
                    clearTimeout(request.responseTimeout)
                    if (message.type === MessageTypes.ERROR)
                        request.reject(new Error(message.error))
                    else if (result.type === MessageTypes.ERROR) //the handler for the response frame threw
                        request.reject(new Error(result.error))
                    else
                        request.resolve(result.data) //resolve the promise with the result
                }
            }
        } catch (e) {
            this.__onError(e)
        }
    }

    __onClose(code, reason) {
        this.__pingTimeout && clearTimeout(this.__pingTimeout)
        this.__pongTimeout && clearTimeout(this.__pongTimeout)
        this.__pingTimeout = null
        this.__pongTimeout = null
        this.__closeAndInvalidate(this.__ws, code, reason)
    }

    __closeAndInvalidate(ws, code, reason) {
        if (!ws)
            return
        ws.closeTimeout && clearTimeout(ws.closeTimeout)
        if (ws.readyState !== WebSocket.CLOSED) {
            logger.warn({msg: `Connection was not closed properly. Terminating...`, ...this.__getConnectionInfo(), state: ws.readyState})
            try {
                ws.terminate()
            } catch (err) {
                logger.error({msg: 'Error occurred while terminating websocket', err})
            }
        }
        if (this.__ws === ws) {
            this.__ws = null
            this.__isValidated = false
        }
        logger.debug({msg: 'Connection closed.', ...this.__getConnectionInfo(), code, reason: reason || 'abnormal'})
    }

    __onError(error) {
        logger.trace({msg: 'Websocket error.', ...this.__getConnectionInfo(), code: error.code || error.message})
        if (error.code === 'ECONNREFUSED' || error.code === 'EAI_AGAIN' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
            if (error.connectionAttempts !== undefined && error.connectionAttempts % 100 === 0)
                logger.debug({msg: 'Websocket error.', ...this.__getConnectionInfo(), code: error.code, connectionAttempts: error.connectionAttempts})
        } else {
            logger.debug({msg: 'Websocket error.', ...this.__getConnectionInfo(), err: error})
        }
    }

    __getConnectionInfo(toString = false) {
        const info = {
            pubkey: this.type === ChannelTypes.ORCHESTRATOR ? 'Orchestrator' : this.pubkey,
            type: this.type,
            id: this.__ws?.id || 'N/A'
        }
        return toString ? `${info.pubkey} ${info.type} ${info.id}` : info
    }

    get isIncoming() {
        return this.type === ChannelTypes.INCOMING
    }
}

module.exports = ChannelBase
const {
    buildSubscriptionTriggerTransaction,
    buildSubscriptionsInitTransaction,
    getContractState,
    buildSubscriptionChargeTransaction,
    sortObjectKeys,
    normalizeTimestamp,
    ContractTypes
} = require('@reflector/reflector-shared')
const container = require('../container')
const logger = require('../../logger')
const {getAccount, withDeadline} = require('../../utils')
const {addManager, getManager, removeManager} = require('../subscriptions/subscriptions-data-manager')
const {makeRequest, loggableHost, maxValidatedBodySize} = require('../../utils/requests-helper')
const {gatewayRequest} = require('../../utils/gateway-request')
const gatewayModes = require('../gateway-modes')
const {validateSubscriberWebhookUrl} = require('../../utils/ssrf-validator')
const statisticsManager = require('../statistics-manager')
const nodesManager = require('../nodes/nodes-manager')
const MessageTypes = require('../../ws-server/handlers/message-types')
const SubscriptionProcessor = require('../subscriptions/subscriptions-processor')
const {checkSyncMessage} = require('../subscriptions/sync-message-size')
const {roundSyncDelay} = require('../sync-delays')
const RunnerBase = require('./runner-base')
const {withPreBuildDeadline, dataNotHeldCode} = RunnerBase

const subscriptionEventsTimeoutMessage = 'Subscription events load timed out.'
//a node that lacks data of the round reads it again this long after the round's sync (T + 20 s), so at T + 45, 50 and
//55 s on every node. The next round starts at T + 80 s: the last read leaves 25 s for the trigger, the charge and the
//webhooks
const lackingReadOffsets = [25_000, 30_000, 35_000]
//how long a look at the chain may take before it counts as "not landed"
const roundOnChainTimeout = 5_000

/**
 * @typedef {import('../subscriptions/subscriptions-sync-data')} SubscriptionsSyncData
 */

/**
 * @param {string} contractId - contract id
 * @param {SubscriptionsSyncData} data - sync data
 */
async function __broadcastSyncData(contractId, data) {
    const plainObject = data.toPlainObject()
    const message = {
        type: MessageTypes.SYNC,
        data: {
            type: ContractTypes.SUBSCRIPTIONS,
            contractId,
            ...plainObject
        }
    }
    if (!checkSyncMessage(contractId, message))
        return
    await nodesManager.broadcast(message)
    logger.debug({msg: 'Sync data broadcasted', contract: contractId, hash: data.hashBase64})
}

function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        const temp = array[i]
        array[i] = array[j]
        array[j] = temp
    }
    return array
}

//what a gateway does with a webhook that answers with a redirect, done here for a node that posts directly
const webhookTimeout = 5000
const maxWebhookRedirects = 2
const repostStatuses = [301, 302, 307, 308]

/**
 * Posts one notification to a subscriber's webhook, and to where up to 2 redirects lead. The same body is posted again
 * after a 301, 302, 307 or 308; an HTTP client would turn the first two into a GET, which delivers nothing, and a 303
 * asks for one, so it is not followed. A target is chosen by the subscriber's host: it is held to what a subscription
 * may name, and then resolved, checked and pinned like the first url. All of it shares the time of one post.
 * @param {string} url - webhook url
 * @param {any} data - notification to post
 * @returns {Promise<any>} the answer of the last request
 */
async function postWebhook(url, data) {
    const started = Date.now()
    for (let redirects = 0; ; redirects++) {
        try {
            return await makeRequest(url, {
                method: 'POST',
                data,
                timeout: Math.max(1, webhookTimeout - (Date.now() - started)),
                validateSsrf: true
            })
        } catch (e) {
            const location = e.response?.headers?.location
            if (redirects === maxWebhookRedirects || !repostStatuses.includes(e.response?.status) || !location)
                throw e
            url = validateSubscriberWebhookUrl(new URL(location, url).href).href
        }
    }
}

/**
 * The notifications of a tick that fit one gateway request, from the first one on. The tick is cut and not split into
 * several requests: every webhook body carries the tick's whole `events` list, so what a gateway sends for one tick
 * grows with the square of its size, and the request limit is the only thing that bounds it.
 * @param {any[]} notifications - notifications of the tick
 * @param {number} envelopeBytes - size of the request body with no notification in it
 * @returns {any[]} the leading notifications whose request body is at most maxValidatedBodySize
 */
function fitToRequest(notifications, envelopeBytes) {
    let size = envelopeBytes
    let count = 0
    for (const notification of notifications) {
        size += Buffer.byteLength(JSON.stringify(notification)) + (count > 0 ? 1 : 0) //and the comma before it
        if (size > maxValidatedBodySize)
            break
        count++
    }
    return count === notifications.length ? notifications : notifications.slice(0, count)
}

class SubscriptionsRunner extends RunnerBase {
    constructor(contractId) {
        if (!contractId)
            throw new Error('contractId is required')
        super(contractId)
        this.__subscriptionsManager = addManager(contractId)
        this.__subscriptionsProcessor = new SubscriptionProcessor(contractId, this.__subscriptionsManager)
    }

    async __workerFn(timestamp) {
        const contractConfig = this.__getCurrentContract()

        const {settingsManager} = container

        const {admin, fee: baseFee} = contractConfig

        //cluster network data
        const {networkPassphrase: network, sorobanRpc} = settingsManager.getBlockchainConnectorSettings()

        //get account info and contract state under one shared budget; the array keeps them sequential
        const [sourceAccount, contractState] = await withPreBuildDeadline((async () => [
            await getAccount(admin, sorobanRpc),
            await getContractState(this.contractId, sorobanRpc)
        ])())

        //get contract manager
        const subscriptionsContractManager = getManager(this.contractId)
        this.broadcastSyncData()

        logger.trace({msg: 'Contract state', lastSubscriptionsId: Number(contractState.lastSubscriptionsId), initialized: contractState.isInitialized, ...this.__contractInfo})
        statisticsManager.setLastSubscriptionData(
            this.contractId,
            Number(contractState.lastSubscriptionsId),
            contractState.isInitialized,
            subscriptionsContractManager.lastSyncData?.hashBase64 || null
        )

        let updateTxBuilder = null
        if (!contractState.isInitialized) {
            updateTxBuilder = async (account, fee, maxTime) => await buildSubscriptionsInitTransaction({
                account,
                network,
                sorobanRpc,
                config: contractConfig,
                fee,
                maxTime
            })
            await this.__buildAndSubmitTransaction(updateTxBuilder, sourceAccount, baseFee, timestamp, this.__delay)
            return true
        }

        const actions = await this.__subscriptionsProcessor.getSubscriptionActions( //get actions for the completed timeframe
            timestamp,
            //the event reads of a normal tick get their own pre-build budget; they write the subscriptions manager only
            //after it resolves, so a read abandoned here does not change the manager when it answers late: the manager
            //keeps the result, and the next tick that asks for the same start ledger applies it. A full reload is
            //exempt from the budget, and the tick that makes one builds nothing (N-1)
            reads => withPreBuildDeadline(reads, subscriptionEventsTimeoutMessage),
            read => this.__readHeldData(read, timestamp, admin, sourceAccount, sorobanRpc)
        )
        if (actions === false) //a transaction of the round landed while this node read its data again
            return false
        if (!actions) {
            logger.info({msg: 'Subscriptions reloaded from the contract; this tick builds nothing', ...this.__contractInfo, timestamp})
            return false
        }
        const {events, charges, eventHexHashes, syncData, root, rootHex} = actions

        let chargeTimestamp = timestamp

        if (events.length > 0) {
            this.__processTriggerData(events, eventHexHashes, rootHex, timestamp)

            statisticsManager.setSubscriptionTriggerTimestamp(
                this.contractId,
                timestamp
            )

            updateTxBuilder = async (account, fee, maxTime) => await buildSubscriptionTriggerTransaction({
                account,
                network,
                sorobanRpc,
                admin,
                triggerHash: root,
                timestamp,
                contractId: this.contractId,
                fee,
                maxTime
            })

            const {response: txResponse} = await this.__buildAndSubmitTransaction(
                updateTxBuilder,
                sourceAccount,
                baseFee,
                timestamp,
                this.__delay
            )

            chargeTimestamp = normalizeTimestamp(txResponse.createdAt * 1000 + 5000 - 1, 5000) //round to 5 seconds

            //increment sequence number for changes
            sourceAccount.incrementSequenceNumber()

            //set notification timestamp for processed events
            subscriptionsContractManager.trySetSyncData(syncData, settingsManager.appConfig.publicKey)

            //broadcast sync data without waiting
            __broadcastSyncData(this.contractId, syncData)
        }

        if (charges.length > 0) {
            updateTxBuilder = async (account, fee, maxTime) => await buildSubscriptionChargeTransaction({
                account,
                network,
                sorobanRpc,
                admin,
                ids: charges.slice(0, Math.min(15, charges.length)),
                timestamp,
                contractId: this.contractId,
                fee,
                maxTime
            })

            await this.__buildAndSubmitTransaction(updateTxBuilder, sourceAccount, baseFee, chargeTimestamp, 0)
        }
        return true
    }

    /**
     * Reads the round's price data. A node that lacks data of the chosen set writes the warning and reads again at the
     * times of lackingReadOffsets, the same on every node: its own slow fetch, or a report a peer sent late, can still
     * give it the data. Before
     * each later read it looks at the chain, and it stops when a transaction of the round has landed. A transaction this
     * node builds then could not land anyway: it would carry the sequence number already used
     * @param {function(): Promise<Map>} read - the read of the round's data
     * @param {number} timestamp - the round's timestamp
     * @param {string} admin - the contract's admin account, the source of the round's transactions
     * @param {Account} sourceAccount - that account as the round read it at its start
     * @param {string[]} sorobanRpc - soroban rpc urls
     * @returns {Promise<Map|null>} the data; null when a transaction of the round landed while this node read again
     * @throws {Error} the last error with the code dataNotHeldCode when no read held the data, and any other read error
     * at once
     */
    async __readHeldData(read, timestamp, admin, sourceAccount, sorobanRpc) {
        let lastError
        try {
            return await read()
        } catch (err) {
            if (err?.code !== dataNotHeldCode)
                throw err
            this.__warnDataNotHeld(timestamp, err)
            lastError = err
        }
        for (const offset of lackingReadOffsets) {
            const readTime = timestamp + this.__delay + offset
            if (readTime < Date.now())
                continue
            await new Promise(resolve => setTimeout(resolve, readTime - Date.now()))
            if (!this.isRunning)
                break
            if (await this.__hasRoundLanded(timestamp, admin, sourceAccount, sorobanRpc)) {
                logger.debug({msg: 'A transaction of the round is on chain; this node does not read its data again', ...this.__contractInfo, timestamp})
                return null
            }
            try {
                const data = await read()
                logger.info({msg: 'Subscription data found on a later read', ...this.__contractInfo, timestamp, readTime})
                return data
            } catch (err) {
                if (err?.code !== dataNotHeldCode)
                    throw err
                lastError = err
            }
        }
        throw lastError
    }

    /**
     * Looks at the admin account for at most roundOnChainTimeout. Its sequence number moves on with every transaction of
     * the contract, so a number past the one the round read at its start means a transaction of the round landed
     * @param {number} timestamp - the round's timestamp
     * @param {string} admin - the contract's admin account
     * @param {Account} sourceAccount - that account as the round read it at its start
     * @param {string[]} sorobanRpc - soroban rpc urls
     * @returns {Promise<boolean>} true only when the account moved on; an error or no answer gives false
     */
    async __hasRoundLanded(timestamp, admin, sourceAccount, sorobanRpc) {
        try {
            const account = await withDeadline(getAccount(admin, sorobanRpc), roundOnChainTimeout, 'The chain did not answer in time.')
            return BigInt(account.sequenceNumber()) > BigInt(sourceAccount.sequenceNumber())
        } catch (err) {
            logger.debug({msg: 'The chain gave no answer about the round', ...this.__contractInfo, timestamp, reason: err?.message})
            return false
        }
    }

    /**
     * Sends the last processed sync data to one peer only.
     * @param {string} pubkey - the peer
     * @returns {void}
     */
    sendSyncDataTo(pubkey) {
        const lastSyncData = getManager(this.contractId).lastSyncData
        if (!lastSyncData)
            return
        const message = {
            type: MessageTypes.SYNC,
            data: {
                type: ContractTypes.SUBSCRIPTIONS,
                contractId: this.contractId,
                ...lastSyncData.toPlainObject()
            }
        }
        if (checkSyncMessage(this.contractId, message))
            nodesManager.sendTo(pubkey, message)
    }

    async broadcastSyncData() {
        const subscriptionsContractManager = getManager(this.contractId)
        //broadcast last processed data if available
        if (subscriptionsContractManager.lastSyncData)
            await __broadcastSyncData(this.contractId, subscriptionsContractManager.lastSyncData)
    }


    /**
     * @param {any} event - trigger item data
     * @param {string[]} events - trigger event hashes
     * @param {string} root - composed trigger events hash
     * @returns {{urls: string[], data: any} | null} - webhook data
     */
    __processSingleTriggerDataItem(event, events, root) {
        try {
            const {webhook} = event
            if (webhook && webhook.length > 0) {
                const update = {
                    contract: this.contractId,
                    events,
                    event: event.update,
                    root
                }
                const signature = Buffer.from(container.settingsManager.appConfig.keypair.sign(Buffer.from(JSON.stringify(sortObjectKeys(update))))).toString('base64')
                //delete fields that can be restored by the gateway
                delete update.events
                delete update.root
                delete update.contract
                const envelope = {
                    update,
                    signature
                }
                //get 3 first webhooks
                const urls = webhook.slice(0, 3).map(w => w.url)
                return {urls, data: envelope}
            }
        } catch (err) {
            logger.error({err, msg: `Failed to process trigger event`, eventId: event.id, ...this.__contractInfo})
        }
        return null
    }

    /**
     * @param {any[]} eventItems - array of trigger items
     * @param {string[]} events - trigger event hashes
     * @param {string} root - composed trigger events hash
     * @param {number} timestamp - timestamp
     */
    async __processTriggerData(eventItems, events, root, timestamp) {
        try {
            if (!(await this.__payloadMajorityData.promise)) {
                logger.debug({msg: 'Payload not approved. Skipping webhook data', contract: this.contractId, timestamp})
                return
            }

            logger.debug({msg: 'Payload approved. Sending webhook data', contract: this.contractId, timestamp})
            const {settingsManager} = container
            const {urls} = settingsManager.gateways
            const notifications = []
            for (let i = 0; i < eventItems.length; i++) {
                const eventItem = eventItems[i]
                const webhookData = this.__processSingleTriggerDataItem(eventItem, events, root)
                if (webhookData)
                    notifications.push(webhookData)
            }
            if (urls === null) { //no gateways configured at all - a direct post is the only route there is
                this.__postNotifications(notifications, events, root)
            } else if (urls.length > 0) {
                this.__postNotificationsViaGateway(urls, notifications, events, root)
            } else {
                //gateways are configured and none of them is usable. Posting directly here would reveal the node
                //address to the subscriber's endpoint, which is what the gateways exist to prevent, so the tick's
                //notifications are dropped instead
                logger.error({msg: 'Gateways are configured but none is usable; webhook notifications dropped rather than sent directly', contract: this.contractId, timestamp, notificationsCount: notifications.length})
                return
            }
            logger.debug({msg: 'Webhook data sent', contract: this.contractId, notificationsCount: notifications.length})
        } catch (err) {
            logger.error({err, msg: 'Failed to process trigger data', contract: this.contractId})
        }
    }

    /**
     * Posts the tick's notifications to gateways in random order until two have taken them. Each gateway is asked once,
     * the way its mode says; one that refused or whose answer could not be verified may still have delivered the batch,
     * so it is passed over and the next gateway is tried.
     * @param {string[]} gateways - usable gateway urls
     * @param {any[]} notifications - notifications of the tick
     * @param {string[]} events - trigger event hashes
     * @param {string} root - composed trigger events hash
     */
    async __postNotificationsViaGateway(gateways, notifications, events, root) {

        const verifier = container.settingsManager.appConfig.publicKey
        const contract = this.contractId

        //a body over the limit is refused before it is sent, on every gateway, and the whole tick would be lost
        const total = notifications.length
        const envelopeBytes = Buffer.byteLength(JSON.stringify({notifications: [], events, root, verifier, contract}))
        notifications = fitToRequest(notifications, envelopeBytes)
        if (notifications.length < total) {
            logger.error({
                msg: 'Webhook notifications left out: the tick does not fit one gateway request',
                contract: this.contractId,
                notificationsCount: total,
                leftOut: total - notifications.length
            })
            if (notifications.length === 0)
                return
        }

        //a gateway below the minimum version cannot read an encrypted batch
        const capable = gateways.filter(url => gatewayModes.takesBatches(url))
        if (capable.length === 0) {
            logger.error({msg: 'Webhook notifications dropped: no gateway of the list takes webhook batches', contract: this.contractId, notificationsCount: notifications.length})
            return
        }
        const unusedGateways = shuffleArray(capable) //a new array, shuffled

        //hosts only, here and below: a gateway url can carry a token in its path
        logger.debug({msg: 'Sending webhook data to gateways', hosts: unusedGateways.map(loggableHost), contract: this.contractId, notificationsCount: notifications.length})

        const successfulGateways = []
        while (successfulGateways.length < 2 && unusedGateways.length > 0) {
            const currentGateway = unusedGateways.shift() //get the first gateway from the shuffled array
            try {
                //signed, or with key 1 in the header, by the gateway's mode; resolved, checked and pinned like a
                //subscriber webhook, as config-time validation only sees the url, not what its host resolves to
                await gatewayRequest(currentGateway, '/notifications', {
                    method: 'POST',
                    encrypted: true,
                    data: {
                        notifications,
                        events,
                        root,
                        verifier,
                        contract
                    }
                })
                successfulGateways.push(currentGateway)
            } catch (e) {
                logger.debug({msg: 'Failed to send webhook data to gateway', host: loggableHost(currentGateway), err: e.safeMessage || e.message})
            }
        }
        if (successfulGateways.length === 0)
            logger.error({msg: 'Failed to send webhook data to gateways', contract: this.contractId, notificationsCount: notifications.length})
        else
            logger.debug({msg: 'Webhook data sent to gateways', hosts: successfulGateways.map(loggableHost), contract: this.contractId, notificationsCount: notifications.length})
    }

    async __postNotifications(notifications, events, root) {
        logger.debug({msg: 'Sending webhook data to webhooks', contract: this.contractId, notificationsCount: notifications.length})

        const verifier = container.settingsManager.appConfig.publicKey
        const contract = this.contractId
        for (let i = 0; i < notifications.length; i++) {
            const {urls, data} = notifications[i]
            data.update = {...data.update, events, root, contract}
            data.verifier = verifier
            for (let j = 0; j < urls.length; j++) {
                try {
                    await postWebhook(urls[j], data)
                } catch (e) {
                    //only the host: the url is the subscriber's and may carry credentials or a token, and a response
                    //body is never logged
                    logger.debug({msg: 'Failed to send webhook data', host: loggableHost(urls[j]), err: e.safeMessage || e.message})
                }
            }
        }
    }

    get __timeframe() {
        return 60000
    }

    /**
     * The next tick, one timeframe on. A worker that overran by more than a timeframe - a full reload after boot can
     * take minutes (N-1) - resumes at the latest tick whose start time has already passed, instead of replaying every
     * tick it missed back to back
     * @param {number} currentTimestamp - tick that just ran
     * @returns {number}
     */
    __getNextTimestamp(currentTimestamp) {
        const latestStarted = normalizeTimestamp(Date.now() - this.__delay, this.__timeframe)
        return Math.max(currentTimestamp + this.__timeframe, latestStarted)
    }

    get __delay() {
        //the oracle's delay: the trigger round's timebounds count from it, so it is the same on every node
        return roundSyncDelay
    }

    stop() {
        super.stop()
        removeManager(this.contractId)
    }

    get __contractType() {
        return ContractTypes.SUBSCRIPTIONS
    }
}

module.exports = SubscriptionsRunner
const {sortObjectKeys} = require('@reflector/reflector-shared')
const {sha256} = require('../../utils/crypto-helper')
const logger = require('../../logger')
const container = require('../container')
const {getPricesForPair, readSidesData} = require('../prices/price-manager')
const {logSubscriptionPrice} = require('../prices/price-trail')
const {getPriceDiff} = require('../../utils/price-utils')
const dataSourcesManager = require('../data-sources-manager')
const SubscriptionsSyncData = require('./subscriptions-sync-data')
const {getServedAssets, isServed, resolveSide, explainUnserved} = require('./served-assets')

/**
 * @typedef {import('./served-assets').ServedAssets} ServedAssets
 * @typedef {import('@reflector/reflector-shared').OracleConfig} OracleConfig
 * @typedef {import('./subscriptions-data-manager').SubscriptionContractManager} SubscriptionContractManager
 */

/**
 * @typedef {Object} PriceData
 * @property {OracleConfig} contract - contract
 * @property {BigInt[]} prices - prices
 */

/**
 * @typedef {Object} Subscription
 * @property {BigInt} id - subscription id
 * @property {BigInt} balance - balance
 * @property {number} threshold - threshold
 * @property {BigInt} lastPrice - last price
 * @property {number} lastNotification - last notification
 * @property {number} lastCharge - last charge
 * @property {{source: string, asset: Asset}} base - base asset
 * @property {{source: string, asset: Asset}} quote - quote asset
 * @property {number} heartbeat - heartbeat
 * @property {number} status - status
 * @property {BigInt} owner - owner
 * @property {{url: string}[]} webhook - webhook
 */

class TriggerEvent {
    constructor(id, base, quote, decimals, price, prevPrice, timestamp, webhook) {
        this.id = id
        this.webhook = webhook
        this.update = {
            subscription: this.id.toString(),
            base: assetToEventData(base),
            quote: assetToEventData(quote),
            decimals,
            price: price.toString(),
            prevPrice: prevPrice.toString(),
            timestamp
        }
    }

    async computeHash() {
        this.hash = Buffer.from(await sha256(Buffer.from(JSON.stringify(sortObjectKeys(this.update)))))
    }
}

class EventsContainer {

    constructor(contractId, timestamp, syncData) {
        this.contractId = contractId
        this.timestamp = timestamp
        this.syncData = syncData
        this.events = []
        this.charges = []
    }

    async addEvent(id, base, quote, decimals, price, prevPrice, timestamp, webhook) {
        const event = new TriggerEvent(id, base, quote, decimals, price, prevPrice, timestamp, webhook)
        await event.computeHash()
        this.events.push(event)
    }

    addCharge(id) {
        this.charges.push(id)
    }

    async finish() {
        //sort events by id and compute hashes
        this.events.sort((a, b) => a.id < b.id ? -1 : 1)
        this.eventHashes = this.events.map(t => t.hash)
        this.eventHexHashes = this.eventHashes.map(h => h.toString('base64'))
        this.root = Buffer.from(await sha256(Buffer.concat(this.eventHashes)))
        this.rootHex = this.root.toString('base64')

        //sign and add sync data
        this.syncData = new SubscriptionsSyncData({syncData: this.syncData, timestamp: this.timestamp})
        await this.syncData.calculateHash()
        this.syncData.sign(container.settingsManager.appConfig.keypair)
    }
}


function assetToEventData(asset) {
    return {
        source: asset.source,
        asset: asset.asset.code
    }
}

const day = 24 * 60 * 60 * 1000

class SubscriptionProcessor {

    /**
     * @param {string} contractId - contract id
     * @param {SubscriptionContractManager} subscriptionManager - subscription manager
     */
    constructor(contractId, subscriptionManager) {
        if (!contractId)
            throw new Error('contractId is required')
        if (!subscriptionManager)
            throw new Error('subscriptionManager is required')
        this.contractId = contractId
        this.__subscriptionManager = subscriptionManager
        //ids of the subscriptions that were active and not served in the last round
        this.__notServed = new Set()
    }

    /**
     * @param {Subscription[]} subscriptions - subscriptions in the order the manager gives them
     * @param {ServedAssets} servedAssets - what the config of this round serves
     * @returns {Subscription[]} the active subscriptions the config serves, in the given order
     */
    __getServed(subscriptions, servedAssets) {
        const served = []
        const notServed = new Set()
        for (const subscription of subscriptions) {
            if (subscription.status !== 0) //only active subscriptions
                continue
            if (isServed(servedAssets, subscription)) {
                served.push(subscription)
                continue
            }
            const key = subscription.id.toString()
            notServed.add(key)
            if (this.__notServed.has(key))
                continue
            logger.info({msg: 'Subscription is not served', contract: this.contractId, subscriptionId: key, ...explainUnserved(servedAssets, subscription)})
        }
        this.__notServed = notServed
        return served
    }

    /**
     * @param {number} timestamp - timestamp
     * @param {Function} [bound] - bounds the rpc reads behind the event processing
     * @param {function(function(): Promise<Map>): Promise<Map|null>} [readData] - runs the read of the round's price
     * data, which it may repeat; it resolves null when this node builds nothing in the round. Without it the data is
     * read once
     * @returns {Promise<EventsContainer|null|false>} null on a tick that had to reload every subscription, false when
     * readData gave null: neither builds anything
     */
    async getSubscriptionActions(timestamp, bound, readData = read => read()) {
        //process last events; a tick that made the full reload abstains, because its reads were not bounded (N-1)
        if (await this.__subscriptionManager.processLastEvents(bound))
            return null

        //get the active subscriptions the config of this round serves
        const servedAssets = getServedAssets(container.settingsManager.config, source => dataSourcesManager.getNetwork(source))
        const subscriptions = this.__getServed(this.__subscriptionManager?.subscriptions || [], servedAssets)
        //only a served subscription is decrypted
        await this.__subscriptionManager.ensureWebhooksDecrypted(subscriptions)

        //one transaction covers every subscription, so the data of all their sides is read with one choice. Only this
        //read is repeated when this node lacks data: the events above are read once, so the subscriptions stay the ones
        //the other nodes priced. It is outside the try below: a node that still lacks data of the chosen set ends the
        //tick before any charge or sync data
        const sides = subscriptions.flatMap(({base, quote}) => [resolveSide(servedAssets, base), resolveSide(servedAssets, quote)])
        const sidesData = subscriptions.length > 0 ? await readData(() => readSidesData(sides, timestamp)) : new Map()
        if (!sidesData)
            return false

        //get last sync data copy
        const syncData = this.__subscriptionManager.lastSyncData?.getSyncDataCopy() || {}
        //keep the entries of the subscriptions active in the contract only. The set does not depend on this node's data
        //sources or on what the config serves, so every node prunes the same entries; an active subscription that is
        //not served keeps its entry
        const activeIds = this.__subscriptionManager.activeSubscriptionIds
        for (const id of Object.keys(syncData)) {
            if (!activeIds.has(id))
                delete syncData[id]
        }

        const eventsContainer = new EventsContainer(this.contractId, timestamp, syncData)
        for (const subscription of subscriptions) {
            try {
                const {
                    id,
                    base,
                    quote,
                    heartbeat,
                    threshold,
                    lastCharge,
                    webhook
                } = subscription

                if (timestamp - lastCharge >= day)
                    eventsContainer.addCharge(subscription.id)

                //get price for the pair from the last minute; each side is priced as the asset the config holds
                const priceData = await getPricesForPair(
                    resolveSide(servedAssets, base), resolveSide(servedAssets, quote), timestamp, sidesData)
                //get last price and last notification timestamp from sync data
                const lastPrice = BigInt(eventsContainer.syncData[id]?.lastPrice || 0)
                const lastNotification = eventsContainer.syncData[id]?.lastNotification || 0

                logger.debug({id, price: priceData.price, lastPrice, lastNotification}, `Processing subscription ${subscription.id}`)

                const diff = getPriceDiff(lastPrice, priceData.price)
                if (diff >= threshold || timestamp - lastNotification >= heartbeat * 60 * 1000) {
                    const price = priceData.price || lastPrice //if triggered by heartbeat, price could be 0 at the current timestamp
                    //a subscription that has had no price yet is not notified with 0. Nothing is stored for the round,
                    //so its heartbeat stays due and the first round that has a price for it sends its first notification
                    if (!price)
                        continue
                    await eventsContainer.addEvent(
                        id,
                        base,
                        quote,
                        priceData.decimals,
                        price,
                        lastPrice,
                        timestamp,
                        webhook
                    )
                    eventsContainer.syncData[id] = {lastNotification: timestamp, lastPrice: price.toString()}
                    logger.debug({id, price: priceData.price, lastPrice, diff}, `Added event for subscription ${subscription.id}`)
                    //log only, after the sync data: a failed record cannot stand between a notification and its state
                    logSubscriptionPrice({
                        contractId: this.contractId,
                        subscriptionId: id,
                        timestamp,
                        price,
                        calculated: priceData.price,
                        trail: priceData.trail
                    })
                }
            } catch (err) {
                logger.error({err}, `Error processing subscription ${subscription.id}`)
            }
        }

        //finish events container
        await eventsContainer.finish()
        return eventsContainer
    }
}

module.exports = SubscriptionProcessor
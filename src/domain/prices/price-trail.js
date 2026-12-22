const logger = require('../../logger')

/**
 * Fixed message text of every price trail record, so the records can be filtered
 * @type {string}
 */
const priceTrailMessage = 'Price trail'

/**
 * Fixed message text of the warning written when a record could not be built or written
 * @type {string}
 */
const priceTrailFailedMessage = 'Price trail record failed'

/**
 * The fields of one exchange (or provider) entry of a trail entry, in the order they are written
 * @type {string[]}
 */
const exchangeFields = ['source', 'volume', 'quoteVolume', 'price', 'share', 'voted', 'kept']

/**
 * @typedef {Object} SubscriptionNotification
 * @property {string} contractId - subscriptions contract
 * @property {(bigint|string)} subscriptionId - subscription
 * @property {number} timestamp - the tick's timestamp
 * @property {bigint} price - what the notification carries
 * @property {bigint} calculated - what this minute gave (0n: nothing)
 * @property {(object|undefined)} trail - where each side came from, {base, quote}
 */

/**
 * @param {*} value - a value of a trail entry
 * @returns {*} a BigInt as a decimal string, anything else as it is
 */
function amount(value) {
    return typeof value === 'bigint' ? value.toString() : value
}

/**
 * @param {object} exchange - one exchange of a trail entry
 * @returns {object} the fields it has, its amounts as strings
 */
function exchangeRecord(exchange) {
    const record = {}
    for (const field of exchangeFields) {
        const value = exchange?.[field]
        if (value !== undefined)
            record[field] = amount(value)
    }
    return record
}

/**
 * @param {object} entry - trail entry of one asset
 * @returns {object} how the price was reached after its rule, its amounts as strings
 */
function calculationRecord(entry) {
    return {
        median: amount(entry.median),
        guard: entry.guard,
        exchanges: Array.isArray(entry.sources) ? entry.sources.map(exchangeRecord) : undefined,
        notAgreed: entry.notAgreed
    }
}

/**
 * @param {bigint} calculated - the price calculated in the round (0n: none)
 * @param {bigint} published - the price that goes into the update (0n: not published)
 * @returns {string} where the published price came from
 */
function feedOrigin(calculated, published) {
    if (!calculated)
        return published ? 'last on-chain price' : 'no price'
    if (!published)
        return 'below threshold'
    //a published price that differs from the calculated one was moved to the step from the last price on chain
    return published === calculated ? 'calculated' : 'capped'
}

/**
 * Writes the warning for a record that could not be built or written. The records are log only, so nothing here may
 * reach the caller: a failure of the warning itself is dropped.
 * @param {*} err - what was thrown
 * @param {function(): object} describe - the contract, subscription and timestamp of the record
 */
function warnRecordFailed(err, describe) {
    try {
        logger.warn({msg: priceTrailFailedMessage, ...describe(), error: err instanceof Error ? err.message : String(err)})
    } catch {
        //nothing more can be logged
    }
}

/**
 * @param {string} contractId - oracle contract
 * @param {number} timestamp - the round's timestamp
 * @param {object} entry - trail entry of one asset
 * @param {bigint} calculatedPrice - the price calculated in this round (0n: none)
 * @param {bigint} publishedPrice - the price that goes into the update (0n: not published)
 * @param {bigint} [lastPrice] - the last price on chain (0n or undefined: none); written for the origin capped only
 * @returns {object} the feed record
 */
function feedRecord(contractId, timestamp, entry, calculatedPrice, publishedPrice, lastPrice) {
    const origin = feedOrigin(calculatedPrice, publishedPrice)
    return {
        msg: priceTrailMessage,
        contract: contractId,
        timestamp,
        asset: entry.asset,
        source: entry.source,
        price: amount(publishedPrice),
        calculated: amount(calculatedPrice),
        origin,
        ...(origin === 'capped' && lastPrice ? {last: amount(lastPrice)} : {}),
        rule: entry.rule,
        ...calculationRecord(entry)
    }
}

/**
 * One record per asset of a feed round, at info. Never throws: a record that fails is a warning, and the other
 * assets' records are still written.
 * @param {string} contractId - oracle contract
 * @param {number} timestamp - the round's timestamp
 * @param {Array<object|null|undefined>} trail - per asset, from getPricesForContract; no record for an empty entry
 * @param {bigint[]} calculated - the prices calculated in this round (0n: none)
 * @param {bigint[]} published - the prices that go into the update (0n: not published)
 * @param {bigint[]} [last] - the last prices on chain (0n: none)
 */
function logFeedPrices(contractId, timestamp, trail, calculated, published, last) {
    if (!Array.isArray(trail))
        return
    for (let i = 0; i < trail.length; i++) {
        try {
            const entry = trail[i]
            if (entry)
                logger.info(feedRecord(contractId, timestamp, entry, calculated?.[i], published?.[i], last?.[i]))
        } catch (err) {
            warnRecordFailed(err, () => ({contract: contractId, timestamp, assetIndex: i}))
        }
    }
}

/**
 * @param {object} [side] - trail of one side of a pair
 * @returns {(object|undefined)} the fixed asset, or the side's calculation with its amounts as strings
 */
function sideRecord(side) {
    if (!side)
        return undefined
    if (side.fixed)
        return {fixed: true, asset: side.asset}
    return {
        asset: side.asset,
        source: side.source,
        rule: side.rule,
        price: amount(side.price),
        ...calculationRecord(side)
    }
}

/**
 * @param {SubscriptionNotification} notification - the notification
 * @returns {object} the subscription record
 */
function subscriptionRecord(notification) {
    const {contractId, subscriptionId, timestamp, price, calculated, trail} = notification || {}
    return {
        msg: priceTrailMessage,
        contract: contractId,
        subscription: String(subscriptionId),
        timestamp,
        price: amount(price),
        calculated: amount(calculated),
        origin: calculated ? 'calculated' : 'previous price',
        base: sideRecord(trail?.base),
        quote: sideRecord(trail?.quote)
    }
}

/**
 * One record for a subscription notification, at info. Never throws: a record that fails is a warning.
 * @param {SubscriptionNotification} notification - `price` is what the notification carries, `calculated` what this
 * minute gave (0n: nothing)
 */
function logSubscriptionPrice(notification) {
    try {
        logger.info(subscriptionRecord(notification))
    } catch (err) {
        warnRecordFailed(err, () => ({
            contract: notification?.contractId,
            subscription: String(notification?.subscriptionId),
            timestamp: notification?.timestamp
        }))
    }
}

module.exports = {priceTrailMessage, logFeedPrices, logSubscriptionPrice}

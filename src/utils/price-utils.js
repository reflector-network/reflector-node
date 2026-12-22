/**
 * Get сross price
 * @param {BigInt} quoteAssetPrice - quote asset price
 * @param {BigInt} baseAssetPrice - base asset price
 * @param {number} decimals - number of decimals
 * @returns {BigInt}
 */
function calcCrossPrice(quoteAssetPrice, baseAssetPrice, decimals) {
    if (quoteAssetPrice === BigInt(0) || baseAssetPrice === BigInt(0))
        return BigInt(0)
    //check if price is BigInt
    if (typeof quoteAssetPrice !== 'bigint' || typeof baseAssetPrice !== 'bigint')
        throw new TypeError('Price should be expressed as BigInt')
    const price = (quoteAssetPrice * (10n ** BigInt(decimals))) / baseAssetPrice
    return price
}

/**
 * Convert value to BigInt with specified number of decimals
 * @param {BigInt} value - value
 * @param {number} decimals - number of decimals
 * @returns {BigInt}
 */
function getPreciseValue(value, decimals) {
    if (typeof value !== 'bigint')
        throw new Error('value should be expressed as BigInt')
    if (typeof decimals !== 'number' || isNaN(decimals))
        throw new Error('decimals should be expressed as Number')
    if (value === 0n)
        return 0n
    return value * (10n ** BigInt(decimals))
}

/**
 * Calculate price from volume and quote volume
 * @param {BigInt} volume - volume
 * @param {BigInt} quoteVolume - quote volume
 * @param {number} decimals - number of decimals
 * @returns {BigInt}
 */
function getVWAP(volume, quoteVolume, decimals) {
    if (typeof volume !== 'bigint')
        throw new Error('volume should be expressed as BigInt')
    if (typeof quoteVolume !== 'bigint')
        throw new Error('quoteVolume should be expressed as BigInt')
    if (typeof decimals !== 'number' || isNaN(decimals))
        throw new Error('decimals should be expressed as Number')
    const scaledtotalVolume = volume * (10n ** BigInt(decimals)) //multiply decimals by 10^decimals to get correct price
    if (quoteVolume === 0n || scaledtotalVolume === 0n)
        return 0n
    return scaledtotalVolume / quoteVolume
}

/**
 * @param {BigInt[]} range - list of prices
 * @return {BigInt}
 */
function getMedianPrice(range) {
    function median(range) { //calculates median value from the range of values
        const middle = Math.floor(range.length / 2)
        if (range.length % 2)
            return range[middle]
        return (range[middle - 1] + range[middle]) / 2n
    }

    //skip zeros
    range = range.filter(value => value > 0n)
    //store current range size
    const {length} = range
    //check if there's data to process
    if (!length)
        return null
    //sort array before applying median function
    range.sort((a, b) => Number(a - b))
    //calculate the median price
    let res = median(range)
    //filter out all outliers that deviate more than 4% from the median value
    range = range.filter(value => {
        let scaledRatio = 100n - 100n * value / res
        if (scaledRatio < 0n) {
            scaledRatio = -scaledRatio
        }
        return scaledRatio <= 4n
    })
    //recalculate the median if any outliers found
    if (range.length !== length && range.length > 1n) {
        res = median(range)
    }
    return res
}

/**
 * @typedef {Object} PriceSource
 * @property {string} source - exchange
 * @property {bigint} volume - its dollars
 * @property {bigint} quoteVolume - its coins
 * @property {bigint} price - its own price
 * @property {number} share - its part of all the coins, in hundredths of a percent
 * @property {boolean} voted - whether it voted for the median
 * @property {boolean} kept - whether it is in the sum
 */

/**
 * @typedef {Object} VolumeWeightedPrice
 * @property {bigint} price - the price
 * @property {bigint} median - median of the voters' own prices
 * @property {'none'|'kept all'|'left out'|'cannot tell'} guard - what the guard did
 * @property {PriceSource[]} sources - the exchanges with dollars and coins, in the order given
 */

/**
 * One price for an asset from every exchange's dollars and coins of the window: the guard, then the sum.
 * @param {{source: string, volume: bigint, quoteVolume: bigint}[]} samples - one per exchange: its dollars (volume)
 * and its coins (quoteVolume), summed over the window
 * @param {number} decimals - decimals of the price
 * @param {number} [guardLimit] - how far an exchange's own price may be from the median before the guard leaves it
 * out, in whole percent
 * @returns {VolumeWeightedPrice}
 */
function getVolumeWeightedPrice(samples, decimals, guardLimit = 4) {
    //drop the exchanges without dollars or without coins
    const usable = samples.filter(({volume, quoteVolume}) => volume !== 0n && quoteVolume !== 0n)
    if (!usable.length)
        return {price: 0n, median: 0n, guard: 'none', sources: []}
    const allCoins = usable.reduce((sum, s) => sum + s.quoteVolume, 0n)
    //every exchange votes
    const sources = usable.map(({source, volume, quoteVolume}) => ({
        source,
        volume,
        quoteVolume,
        price: getVWAP(volume, quoteVolume, decimals),
        share: Number(quoteVolume * 10000n / allCoins),
        voted: true,
        kept: true
    }))
    if (sources.length === 1)
        return {price: sources[0].price, median: sources[0].price, guard: 'none', sources}

    //median of the voters' own prices
    const sorted = sources.filter(s => s.voted).map(s => s.price).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const middle = sorted.length >> 1
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2n

    //an exchange is outside when it is more than the limit away from the median
    const limit = BigInt(guardLimit)
    const outside = sources.map(s => (s.price > median ? s.price - median : median - s.price) * 100n > median * limit)
    //when every voter is outside, nothing is left out
    const cannotTell = sources.every((s, i) => !s.voted || outside[i])
    let guard = cannotTell ? 'cannot tell' : 'kept all'
    if (!cannotTell) {
        sources.forEach((s, i) => {
            if (outside[i]) {
                s.kept = false
                guard = 'left out'
            }
        })
    }
    let volume = 0n
    let quoteVolume = 0n
    for (const s of sources) {
        if (!s.kept)
            continue
        volume += s.volume
        quoteVolume += s.quoteVolume
    }
    return {price: getVWAP(volume, quoteVolume, decimals), median, guard, sources}
}

/**
 * @param {BigInt} oldPrice - old price
 * @param {BigInt} newPrice - new price
 * @returns {number} - unsigned diff in integer per-mille, the unit of beam asset thresholds and subscription thresholds
 */
function getPriceDiff(oldPrice, newPrice) {
    //if old price is 0 and new price is 0, or both 0 - skip the diff
    if (
        (oldPrice > 0n && newPrice === 0n)
        || (oldPrice === 0n && newPrice === 0n)
    )
        return 0
    //if old price is 0 and new price is not 0, return 100% diff
    else if (oldPrice === 0n && newPrice > 0n)
        return 1000

    const absDiff = oldPrice > newPrice ? oldPrice - newPrice : newPrice - oldPrice
    const percentageDiff = (absDiff * 1000n) / oldPrice

    return Number(percentageDiff)
}

/**
 * How far a published price may move from the last price on chain: this many percent of it for each minute of the
 * timeframe. A whole number; docs/how-it-works.md states the same number
 * @type {bigint}
 */
const priceStepPercentPerMinute = 2n

/**
 * One minute in milliseconds, times 100 for the percent
 * @type {bigint}
 */
const priceStepDivisor = 60_000n * 100n

/**
 * A published price moves at most one step from the last price on chain: priceStepPercentPerMinute percent of it for
 * each minute of the timeframe.
 * @param {bigint|null|undefined} lastPrice - the last price on chain; 0n, null or undefined when there is none
 * @param {bigint} calculatedPrice - the price calculated in the round; 0n when there is none
 * @param {number} timeframe - contract timeframe in milliseconds
 * @returns {bigint} the price to publish
 */
function limitPriceStep(lastPrice, calculatedPrice, timeframe) {
    if (!Number.isSafeInteger(timeframe) || timeframe <= 0)
        throw new TypeError('timeframe should be a positive integer')
    if (typeof calculatedPrice !== 'bigint')
        throw new TypeError('Price should be expressed as BigInt')
    if (lastPrice === null || lastPrice === undefined || lastPrice === 0n)
        return calculatedPrice
    if (typeof lastPrice !== 'bigint')
        throw new TypeError('Price should be expressed as BigInt')
    if (calculatedPrice === 0n)
        return 0n
    let step = lastPrice * BigInt(timeframe) * priceStepPercentPerMinute / priceStepDivisor
    if (step < 1n) { //a very small price can still move
        step = 1n
    }
    if (calculatedPrice > lastPrice + step)
        return lastPrice + step
    if (calculatedPrice < lastPrice - step)
        return lastPrice - step
    return calculatedPrice
}

module.exports = {
    getPreciseValue,
    calcCrossPrice,
    getVWAP,
    getMedianPrice,
    getVolumeWeightedPrice,
    getPriceDiff,
    limitPriceStep
}
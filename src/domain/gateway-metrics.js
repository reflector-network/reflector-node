/**
 * @param {*} value - any value
 * @return {boolean}
 */
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {*} value - any value
 * @return {number}
 */
function toCount(value) {
    return Number.isFinite(value) ? value : 0
}

/**
 * Merge the entries of one host into the single "*" entry a gateway from 1.2.0 on records.
 * @param {object[]} entries - plain-object entries
 * @return {object}
 */
function mergeEntries(entries) {
    let count = 0
    let slowResponseCount = 0
    let weightedTime = 0
    const codes = new Map()
    for (const entry of entries) {
        const entryCount = toCount(entry.count)
        count += entryCount
        slowResponseCount += toCount(entry.slowResponseCount)
        weightedTime += toCount(entry.avgResponseTime) * entryCount
        if (isPlainObject(entry.statusCodes))
            for (const [code, value] of Object.entries(entry.statusCodes))
                codes.set(code, (codes.get(code) || 0) + toCount(value))
    }
    return {
        count,
        avgResponseTime: count > 0 ? Math.floor(weightedTime / count) : 0,
        slowResponseCount,
        //fromEntries keeps a code named __proto__ as an own key
        statusCodes: Object.fromEntries(codes)
    }
}

function toLoggedHost(host) {
    const entries = isPlainObject(host.urls) ? Object.values(host.urls).filter(isPlainObject) : []
    return {...host, urls: entries.length ? {'*': mergeEntries(entries)} : {}}
}

/**
 * The form of a gateway's metrics answer that goes to the metrics log: webhooks by host only, as a gateway from 1.2.0
 * on records them, and the error texts replaced by their number. The input is not changed.
 * @param {object} answer - a plain object
 * @return {object}
 */
function toLoggedMetrics(answer) {
    //spread and fromEntries define own keys, so a key named __proto__ never reaches a prototype
    const result = {...answer}
    if ('errors' in result) {
        const {errors} = result
        delete result.errors
        result.errorCount = isPlainObject(errors) ?
            Object.values(errors).reduce((sum, value) => sum + (Number.isFinite(value) && value >= 0 ? value : 0), 0) :
            0
    }
    if ('webhooks' in result) {
        const {webhooks} = result
        if (isPlainObject(webhooks))
            result.webhooks = Object.fromEntries(Object.entries(webhooks)
                .filter(([, host]) => isPlainObject(host))
                .map(([name, host]) => [name, toLoggedHost(host)]))
        else
            delete result.webhooks
    }
    return result
}

module.exports = {toLoggedMetrics}

const logger = require('../../logger')

/**
 * @typedef {'ok'|'failed'|'skipped'} FetchOutcome
 */

/**
 * @typedef {Object} FetchRecord
 * @property {number} timestamp - the price runner's tick, in milliseconds
 * @property {FetchOutcome} outcome - how the fetch of the tick went
 * @property {number} [duration] - milliseconds from the start of the tick's wait or load until it settled; a skipped
 * tick has none
 */

/**
 * How each per-minute price fetch went, kept per source and base asset for the statistics. The records come from the
 * node's own clock and are read by the statistics only: nothing here reaches a transaction payload. Writing a record
 * never throws, because it is written from the fetch path.
 */
class FetchRecords {
    /**
     * The newest records kept per key
     * @type {number}
     */
    maxRecordsPerKey = 5

    /**
     * Records by key, each list sorted by timestamp
     * @type {Map<string, {source: string, baseAsset: string, records: FetchRecord[]}>}
     * @private
     */
    __entries = new Map()

    /**
     * Writes the record of a tick for the key of an assets map. A second record for the same key and tick replaces
     * the first
     * @param {{source: string, baseAsset: {code: string}}} assetsMap - the fetched assets map
     * @param {number} timestamp - the price runner's tick, in milliseconds
     * @param {FetchOutcome} outcome - how the fetch went
     * @param {number} [duration] - milliseconds the fetch took; ignored for a skipped tick
     */
    add(assetsMap, timestamp, outcome, duration) {
        try {
            const source = assetsMap.source
            const baseAsset = assetsMap.baseAsset.code
            const key = formatKey(source, baseAsset)
            let entry = this.__entries.get(key)
            if (!entry) {
                entry = {source, baseAsset, records: []}
                this.__entries.set(key, entry)
            }
            const record = {timestamp, outcome}
            if (outcome !== 'skipped')
                record.duration = Math.round(duration)
            const records = entry.records.filter(r => r.timestamp !== timestamp)
            records.push(record)
            records.sort((a, b) => a.timestamp - b.timestamp)
            entry.records = records.slice(-this.maxRecordsPerKey)
        } catch (err) {
            warnFailed('Failed to write a price fetch record', err)
        }
    }

    /**
     * Drops the records of every key that is not among the given maps
     * @param {{source: string, baseAsset: {code: string}}[]} assetsMaps - the maps the node fetches
     */
    retain(assetsMaps) {
        try {
            const keys = new Set(assetsMaps.map(assetsMap => formatKey(assetsMap.source, assetsMap.baseAsset.code)))
            for (const key of [...this.__entries.keys()])
                if (!keys.has(key))
                    this.__entries.delete(key)
        } catch (err) {
            warnFailed('Failed to drop the price fetch records of keys no longer fetched', err)
        }
    }

    /**
     * @returns {{source: string, baseAsset: string, records: FetchRecord[]}[]} copies of the records of every key
     */
    getAll() {
        return [...this.__entries.values()].map(({source, baseAsset, records}) => ({
            source,
            baseAsset,
            records: records.map(record => ({...record}))
        }))
    }

    /**
     * Drops every record
     */
    clear() {
        this.__entries.clear()
    }
}

/**
 * @param {string} source - data source name
 * @param {string} baseAsset - base asset code
 * @returns {string}
 */
function formatKey(source, baseAsset) {
    return `${source}_${baseAsset}`
}

/**
 * Writes the warning for a write to the store that failed. Nothing here may reach the fetch path: a failure of the
 * warning itself is dropped
 * @param {string} msg - what failed
 * @param {*} err - what was thrown
 */
function warnFailed(msg, err) {
    try {
        logger.warn({msg, error: err instanceof Error ? err.message : String(err)})
    } catch {
        //nothing more can be logged
    }
}

module.exports = new FetchRecords()

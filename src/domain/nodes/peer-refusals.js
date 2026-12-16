const logger = require('../../logger')

const summaryInterval = 60 * 1000
const maxTextLength = 64
//the node's own reason texts are longer than a peer's key, so a reason has its own cut
const maxReasonLength = 160

/**
 * Pending refusals per sender: the counts since the last line, the first reason and the timer of the next line.
 * @type {Map<string, {frames: number, keys: number, entries: number, readyFrames: number, first: object, timer: *}>}
 */
const pending = new Map()

/**
 * @param {*} value - text that a peer chose
 * @param {number} [length] - longest text to keep
 * @returns {string|undefined} a copy of the text cut to the length, or undefined when there is none
 */
function cut(value, length = maxTextLength) {
    if (value === undefined || value === null)
        return undefined
    //a slice points into its parent string and keeps all of it in memory, so the cut text is copied
    return Buffer.from(String(value).slice(0, length), 'utf8').toString('utf8')
}

function writeSummary(pubkey) {
    const record = pending.get(pubkey)
    if (!record)
        return
    pending.delete(pubkey)
    const {frames, keys, entries, readyFrames, first} = record
    logger.debug({
        msg: 'Refused peer data',
        node: pubkey,
        frames,
        keys,
        entries,
        readyFrames,
        reason: first.reason,
        key: first.key,
        timestamp: first.timestamp
    })
}

/**
 * Counts what a sender's message lost. No line is written at once: the first line comes a minute after the first
 * refusal and later lines at most once a minute, so a sender cannot make the log grow with its message rate.
 * @param {string} pubkey - sender
 * @param {{frames?: number, keys?: number, entries?: number, readyFrames?: number}} counts - what to add
 * @param {{reason?: string, key?: string, timestamp?: *}} [first] - kept only when nothing is held for the sender yet
 */
function countRefusal(pubkey, counts, first = {}) {
    let record = pending.get(pubkey)
    if (!record) {
        //cut when stored: a peer's key can be 1 MiB, and it is held for up to a minute
        const kept = {reason: cut(first.reason, maxReasonLength), key: cut(first.key), timestamp: cut(first.timestamp)}
        record = {frames: 0, keys: 0, entries: 0, readyFrames: 0, first: kept, timer: null}
        record.timer = setTimeout(() => writeSummary(pubkey), summaryInterval)
        record.timer.unref?.()
        pending.set(pubkey, record)
    }
    record.frames += counts.frames || 0
    record.keys += counts.keys || 0
    record.entries += counts.entries || 0
    record.readyFrames += counts.readyFrames || 0
}

/**
 * Forgets every sender that is not in the list, with its timer
 * @param {string[]} pubkeys - senders to keep
 */
function retainPeers(pubkeys) {
    const keep = new Set(pubkeys)
    for (const [pubkey, record] of pending.entries()) {
        if (keep.has(pubkey))
            continue
        clearTimeout(record.timer)
        pending.delete(pubkey)
    }
}

/**
 * Drops everything pending; for tests
 */
function resetPeerRefusals() {
    for (const record of pending.values())
        clearTimeout(record.timer)
    pending.clear()
}

module.exports = {countRefusal, retainPeers, resetPeerRefusals}

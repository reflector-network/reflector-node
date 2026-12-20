const logger = require('../../logger')
const constants = require('../../ws-server/contstants')

//ChannelBase.send (ws-server/channels/channel-base.js) adds a requestId, a uuid of 36 characters, before it serializes the
//message, so the size is measured with a placeholder of the same length
const wireRequestId = '00000000-0000-0000-0000-000000000000'
const logInterval = 60 * 60 * 1000 //each line at most once an hour per contract and level

/**
 * When each line was last written, by level and contract
 * @type {Map<string, number>}
 */
const writtenAt = new Map()

/**
 * @param {'warn'|'error'} level - log level
 * @param {string} contractId - contract id
 * @param {object} entry - log entry
 */
function logOncePerHour(level, contractId, entry) {
    const key = `${level}:${contractId}`
    const now = Date.now()
    const last = writtenAt.get(key)
    if (last !== undefined && now - last < logInterval)
        return
    writtenAt.set(key, now)
    logger[level](entry)
}

/**
 * Measures a SYNC message as it goes out. A message over the frame limit is not sent
 * @param {string} contractId - contract id
 * @param {object} message - the SYNC message
 * @returns {boolean} true when the message is to be sent
 */
function checkSyncMessage(contractId, message) {
    const bytes = Buffer.byteLength(JSON.stringify({...message, requestId: wireRequestId}))
    if (bytes <= constants.maxPayload / 2)
        return true
    const syncData = message?.data?.data?.syncData
    const entries = syncData && typeof syncData === 'object' ? Object.keys(syncData).length : 0
    if (bytes > constants.maxPayload) {
        logOncePerHour('error', contractId, {msg: 'Subscription sync data is too large to send; it is not sent', contract: contractId, bytes, entries})
        return false
    }
    logOncePerHour('warn', contractId, {msg: 'Subscription sync data is over half the frame limit', contract: contractId, bytes, entries})
    return true
}

module.exports = {checkSyncMessage}

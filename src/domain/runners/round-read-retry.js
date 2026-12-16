//a round's price read is repeated on a grid counted from the round's sync, so every node reads at the same times
const firstRetryDelay = 25_000
const retryStep = 5_000
//a read later than this before the end of the last attempt leaves no room for a transaction
const roomForTransaction = 15_000

/**
 * @param {number} syncTimestamp - the round's tick plus the runner's sync delay, in ms
 * @param {number} roundLength - the round length in ms; the last attempt ends at syncTimestamp + roundLength
 * @returns {number[]} the times at which a round that found no data reads again; depends on the inputs only
 */
function getRetryTimes(syncTimestamp, roundLength) {
    const times = []
    const last = syncTimestamp + roundLength - roomForTransaction
    for (let time = syncTimestamp + firstRetryDelay; time <= last; time += retryStep)
        times.push(time)
    return times
}

module.exports = {getRetryTimes}

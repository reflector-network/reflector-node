const isDebugging = () => {
    const isDebug = process.env.DEBUG === 'true'
    return isDebug
}

/**
 * Rejects when the promise has not settled within the budget. The underlying promise keeps running; its result is
 * discarded and a late rejection is swallowed, so it cannot surface as an unhandled rejection.
 * @param {Promise<any>|any} promise - promise to bound; a plain value counts as already settled
 * @param {number} timeout - budget in milliseconds
 * @param {string} message - error message used when the budget is exhausted
 * @returns {Promise<any>}
 */
function withDeadline(promise, timeout, message) {
    const bounded = Promise.resolve(promise)
    //this runs before the zero-budget guard on purpose: the caller's promise is already in flight either way, and an
    //unobserved rejection from it would take the process down under --unhandled-rejections=throw. It is not a
    //swallowed error - the race below is what reports the failure to the caller
    bounded.catch(() => {})
    if (!(timeout > 0))
        return Promise.reject(new Error(message))
    let timeoutId = null
    const deadline = new Promise((resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error(message)), timeout)
    })
    //cleared on every outcome, so a read that answered in time leaves no live timer behind
    return Promise.race([bounded, deadline]).finally(() => clearTimeout(timeoutId))
}

/**
 * @param {any} version - version text
 * @returns {number[]|null} its first three numbers, or null when it does not start with three
 */
function versionNumbers(version) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '')
    return match ? match.slice(1).map(Number) : null
}

/**
 * Compares the first three numbers of two versions, so `1.1.0-rc.1` counts as `1.1.0`.
 * @param {any} version - version reported by another program
 * @param {string} minimum - lowest acceptable version
 * @returns {boolean} true when the version is lower than the minimum, or cannot be read
 */
function isVersionBelow(version, minimum) {
    const actual = versionNumbers(version)
    const required = versionNumbers(minimum)
    if (!actual)
        return true
    for (let i = 0; i < 3; i++) {
        if (actual[i] !== required[i])
            return actual[i] < required[i]
    }
    return false
}

module.exports = {
    isDebugging,
    withDeadline,
    isVersionBelow
}

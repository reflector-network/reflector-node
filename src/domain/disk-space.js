const fs = require('fs')
const logger = require('../logger')

//the node's logs can still grow by about 285 MB (combined.log 120 MB, error.log and metrics.log 42 MB each, the
//container's console logs 80 MB), and a new image needs room when the node is updated
const lowSpaceBytes = 500 * 1024 * 1024
const checkIntervalMs = 10 * 60 * 1000
const mb = 1024 * 1024

/**
 * Watches the free space of the disk that holds the node's home directory. In the image the home is a folder of the
 * host, so this is the host disk's free space. While it is low, the node statistics list it as an issue, which the
 * orchestrator raises for the node and the dashboard shows
 */
class DiskSpace {
    /**
     * @type {string|null}
     */
    __dir = null

    /**
     * Free bytes of the last successful read; null before it and after a failed read
     * @type {number|null}
     */
    __freeBytes = null

    __readFailed = false

    __timer = null

    //a start or stop makes the checks of an earlier start end
    __generation = 0

    /**
     * Checks at once, then every checkIntervalMs. A second start replaces the first
     * @param {string} dir - the node's home directory
     */
    start(dir) {
        this.stop()
        this.__dir = dir
        this.__loop(this.__generation)
    }

    /**
     * Ends the checks
     */
    stop() {
        this.__generation++
        if (this.__timer) {
            clearTimeout(this.__timer)
            this.__timer = null
        }
    }

    __loop(generation) {
        this.check().finally(() => {
            if (generation !== this.__generation)
                return
            //unref: a housekeeping timer must not keep the process alive
            this.__timer = setTimeout(() => this.__loop(generation), checkIntervalMs)
            this.__timer.unref()
        })
    }

    /**
     * Reads the free space once
     * @returns {Promise<void>}
     */
    async check() {
        if (!this.__dir)
            return
        let stats = null
        try {
            stats = await fs.promises.statfs(this.__dir)
        } catch (err) {
            this.__freeBytes = null
            if (!this.__readFailed) {
                this.__readFailed = true
                logger.warn({msg: 'The free space of the node\'s home disk cannot be read', err: err.message})
            }
            return
        }
        this.__readFailed = false
        const wasLow = this.__isLow()
        this.__freeBytes = Number(stats.bavail) * Number(stats.bsize)
        const freeMb = Math.floor(this.__freeBytes / mb)
        if (this.__isLow() && !wasLow)
            logger.warn({msg: 'Low disk space on the node\'s home disk', freeMb})
        else if (!this.__isLow() && wasLow)
            logger.info({msg: 'Disk space on the node\'s home disk is back above 500 MB', freeMb})
    }

    /**
     * @returns {string[]} the low disk space issue, or nothing
     */
    getIssues() {
        if (!this.__isLow())
            return []
        return [`Low disk space: ${Math.floor(this.__freeBytes / mb)} MB free on the node's home disk`]
    }

    __isLow() {
        return this.__freeBytes !== null && this.__freeBytes < lowSpaceBytes
    }
}

module.exports = new DiskSpace()
module.exports.lowSpaceBytes = lowSpaceBytes
module.exports.checkIntervalMs = checkIntervalMs

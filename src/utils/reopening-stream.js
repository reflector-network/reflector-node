const defaultReopenDelayMs = 60 * 1000

/**
 * Wraps a log file stream so a failed write never stops the process. A Node.js stream is closed after an error, and an
 * error with no listener ends the process, so the error is taken here: the file's lines are dropped and counted until
 * the file is opened again, which is tried at most once per reopenDelayMs. A file opens even on a full disk, so the
 * count is reported only once the first line after a new open has reached the file. Lines the stream held in its own
 * buffer when it failed are lost without being counted
 * @param {string} name - file name, for the stderr line
 * @param {Function} open - opens the file stream (a Writable) and returns it; may throw
 * @param {Function} onRecovered - called with the number of lines dropped meanwhile, after a failed stream was opened
 * again and took a line
 * @param {{reopenDelayMs: number, now: Function}} [options] - reopenDelayMs defaults to 60000, now to Date.now
 * @returns {{write: Function}} what pino writes to: write(chunk) never throws
 */
function createReopeningStream(name, open, onRecovered, options = {}) {
    const reopenDelayMs = options.reopenDelayMs ?? defaultReopenDelayMs
    const now = options.now || (() => Date.now())
    let current = null
    let failedAt = null
    let dropped = 0

    const fail = reason => {
        current = null
        failedAt = now()
        //the log file itself is what failed, so the line goes to the process's stderr
        process.stderr.write(`Log file ${name} cannot be written (${reason}); its lines are dropped until it can be opened again\n`)
    }

    const tryOpen = () => {
        try {
            const stream = open()
            const onFailure = reason => {
                if (stream === current)
                    fail(reason)
            }
            stream.on('error', err => onFailure(err?.code || err?.message))
            //a stream that closes without an error is gone as well; after an error it is no longer current
            stream.on('close', () => onFailure('closed'))
            current = stream
            failedAt = null
            return true
        } catch (err) {
            fail(err?.code || err?.message)
            return false
        }
    }

    tryOpen()

    return {
        write(chunk) {
            if (current) {
                //a stream that failed is closed before its error event comes: the line is lost
                if (current.destroyed)
                    dropped++
                else
                    current.write(chunk)
                return
            }
            if (now() - failedAt < reopenDelayMs || !tryOpen()) {
                dropped++
                return
            }
            const stream = current
            const lost = dropped
            stream.write(chunk, err => {
                if (err) {
                    dropped++
                    return
                }
                if (stream !== current)
                    return
                dropped -= lost
                onRecovered(lost)
            })
        }
    }
}

module.exports = {createReopeningStream}

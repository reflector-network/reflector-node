/*eslint-disable no-undef */
jest.unmock('../src/logger')

//as tests/logger-redaction.test.js does: the file layer is swapped for memory sinks and logger.js runs as it ships
const mockSinks = []
jest.mock('rotating-file-stream', () => ({
    createStream: (name, options) => {
        const sink = {
            name,
            options,
            chunks: [],
            write(chunk, callback) {
                sink.chunks.push(chunk.toString())
                if (callback)
                    callback()
            },
            on(event, listener) {
                if (event === 'error')
                    sink.fail = listener
                return sink
            }
        }
        mockSinks.push(sink)
        return sink
    }
}))

const logger = require('../src/logger')

const combinedLog = () => mockSinks.find(sink => sink.name === 'combined.log')
const errorLog = () => mockSinks.find(sink => sink.name === 'error.log')
const metricsLog = () => mockSinks.find(sink => sink.name === 'metrics.log')

test('trace and debug lines reach the combined log from the first line, before any settings are loaded', () => {
    expect(logger.level).toBe('trace')
    logger.trace('first trace line')
    logger.debug('first debug line')
    const written = combinedLog().chunks.join('')
    expect(written).toContain('first trace line')
    expect(written).toContain('first debug line')
    const errors = errorLog().chunks.join('')
    expect(errors).not.toContain('first trace line')
    expect(errors).not.toContain('first debug line')
})

test('an error line reaches error.log and the combined log', () => {
    logger.error('first error line')
    expect(errorLog().chunks.join('')).toContain('first error line')
    expect(combinedLog().chunks.join('')).toContain('first error line')
})

test('the logger has no switch for its level', () => {
    expect(logger.init).toBeUndefined()
    expect(logger.setTrace).toBeUndefined()
})

test('combined.log keeps 5 files of 20 MB, error.log and metrics.log 20 files of 2 MB', () => {
    expect(combinedLog().options).toEqual(expect.objectContaining({size: '20M', maxFiles: 5, interval: '7d'}))
    expect(errorLog().options).toEqual(expect.objectContaining({size: '2M', maxFiles: 20, interval: '7d'}))
    expect(metricsLog().options).toEqual(expect.objectContaining({size: '2M', maxFiles: 20, interval: '7d'}))
    expect(mockSinks.map(sink => sink.name)).toEqual(['error.log', 'combined.log', 'metrics.log'])
})

//last in this file: it opens combined.log a second time, which the file limits test above would count
test('a log file that cannot be written drops its lines, and once it can again a warning says how many', () => {
    jest.useFakeTimers({now: new Date('2026-12-19T00:00:00Z')})
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
        const failed = combinedLog()
        failed.fail(Object.assign(new Error('no space left on device'), {code: 'ENOSPC'}))
        logger.info('dropped line 1')
        logger.info('dropped line 2')
        jest.advanceTimersByTime(60 * 1000)
        logger.info('first line after the disk has room')
        jest.runOnlyPendingTimers()
        const reopened = mockSinks.filter(sink => sink.name === 'combined.log').pop()
        expect(reopened).not.toBe(failed)
        const written = reopened.chunks.join('')
        expect(written).toContain('first line after the disk has room')
        const warning = reopened.chunks.find(chunk => chunk.includes('Log lines were dropped while the log file could not be written'))
        expect(warning).toContain('"level":"warn"')
        expect(warning).toContain('"file":"combined.log"')
        expect(warning).toContain('"dropped":2')
        expect(failed.chunks.join('')).not.toContain('dropped line')
    } finally {
        stderr.mockRestore()
        jest.useRealTimers()
    }
})

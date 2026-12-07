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
            write(chunk) {
                sink.chunks.push(chunk.toString())
            }
        }
        mockSinks.push(sink)
        return sink
    }
}))

const logger = require('../src/logger')

const combinedLog = () => mockSinks.find(sink => sink.name === 'combined.log')
const errorLog = () => mockSinks.find(sink => sink.name === 'error.log')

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

test('the file limits are as before: 20 files of 2 MB', () => {
    expect(combinedLog().options).toEqual(expect.objectContaining({size: '2M', maxFiles: 20, interval: '7d'}))
    expect(mockSinks.map(sink => sink.name)).toEqual(['error.log', 'combined.log', 'metrics.log'])
})

/*eslint-disable no-undef */
const {EventEmitter} = require('events')
const {createReopeningStream} = require('../../src/utils/reopening-stream')

const minute = 60 * 1000

const noSpace = () => Object.assign(new Error('no space left on device'), {code: 'ENOSPC'})

/**
 * @param {boolean} [failsWrites] - every write fails, as a file opened on a full disk: the write callback gets the
 * error, the stream is closed and then emits it
 * @returns {EventEmitter} a stand-in for a file stream that records the lines it took in `chunks`
 */
function fakeStream(failsWrites = false) {
    const stream = new EventEmitter()
    stream.chunks = []
    stream.destroyed = false
    stream.write = (chunk, callback) => {
        if (failsWrites) {
            stream.destroyed = true
            if (callback)
                callback(noSpace())
            stream.emit('error', noSpace())
            return false
        }
        stream.chunks.push(chunk)
        if (callback)
            callback()
        return true
    }
    return stream
}

describe('a log file stream that is opened again after a failure', () => {
    let clock
    let streams
    let open
    let onRecovered
    let stderr
    let failingOpens

    beforeEach(() => {
        clock = 1_000_000
        streams = []
        failingOpens = 0
        open = jest.fn(() => {
            const stream = fakeStream(failingOpens > 0)
            if (failingOpens > 0)
                failingOpens--
            streams.push(stream)
            return stream
        })
        onRecovered = jest.fn()
        stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    })

    afterEach(() => {
        stderr.mockRestore()
    })

    const create = () => createReopeningStream('combined.log', open, onRecovered, {now: () => clock})
    const writeAt = (stream, at, chunk) => {
        clock = at
        stream.write(chunk)
    }

    test('lines go to the stream while it works', () => {
        const stream = create()
        stream.write('a\n')
        stream.write('b\n')
        expect(open).toHaveBeenCalledTimes(1)
        expect(streams[0].chunks).toEqual(['a\n', 'b\n'])
    })

    test('after an error lines are dropped and counted, and one stderr line names the file', () => {
        const stream = create()
        const start = clock
        streams[0].emit('error', noSpace())
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + 2000, 'b\n')
        writeAt(stream, start + 3000, 'c\n')
        expect(streams[0].chunks).toEqual([])
        expect(open).toHaveBeenCalledTimes(1)
        expect(stderr).toHaveBeenCalledTimes(1)
        expect(stderr.mock.calls[0][0]).toContain('combined.log')
        expect(stderr.mock.calls[0][0]).toContain('ENOSPC')
    })

    test('a failed stream is opened again after a minute, takes the line, and reports what was dropped', () => {
        const stream = create()
        const start = clock
        streams[0].emit('error', noSpace())
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + 59 * 1000, 'b\n')
        expect(open).toHaveBeenCalledTimes(1)
        writeAt(stream, start + minute, 'c\n')
        expect(open).toHaveBeenCalledTimes(2)
        expect(streams[1].chunks).toEqual(['c\n'])
        expect(onRecovered).toHaveBeenCalledTimes(1)
        expect(onRecovered).toHaveBeenCalledWith(2)
    })

    test('a stream that keeps failing is tried at most once a minute, and write never throws', () => {
        const stream = create()
        open.mockImplementation(() => {
            throw noSpace()
        })
        const start = clock
        streams[0].emit('error', noSpace())
        for (let second = 1; second <= 180; second++)
            expect(() => writeAt(stream, start + second * 1000, 'x\n')).not.toThrow()
        //the first open, then one try a minute
        expect(open).toHaveBeenCalledTimes(4)
        //one line for the stream's error and one for each failed try
        expect(stderr).toHaveBeenCalledTimes(4)
        expect(onRecovered).not.toHaveBeenCalled()
    })

    test('a stream that fails again at once starts a new count', () => {
        const stream = create()
        const start = clock
        streams[0].emit('error', noSpace())
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + 2000, 'b\n')
        writeAt(stream, start + minute, 'c\n')
        streams[1].emit('error', noSpace())
        writeAt(stream, start + minute + 1000, 'd\n')
        writeAt(stream, start + minute + 2000, 'e\n')
        writeAt(stream, start + 2 * minute, 'f\n')
        expect(onRecovered.mock.calls).toEqual([[2], [2]])
        expect(streams[2].chunks).toEqual(['f\n'])
    })

    test('a file that opens but cannot take a line, as on a full disk, reports nothing and keeps the count', () => {
        const stream = create()
        const start = clock
        streams[0].emit('error', noSpace())
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + 2000, 'b\n')
        failingOpens = 2
        //two minutes on a full disk: each try opens the file, its first line fails
        writeAt(stream, start + minute, 'c\n')
        writeAt(stream, start + minute + 1000, 'd\n')
        writeAt(stream, start + 2 * minute + 1000, 'e\n')
        expect(onRecovered).not.toHaveBeenCalled()
        //room again: every line lost since the first failure is reported once
        writeAt(stream, start + 3 * minute + 2000, 'f\n')
        expect(streams[3].chunks).toEqual(['f\n'])
        expect(onRecovered.mock.calls).toEqual([[5]])
    })

    test('lines written after a stream failed but before its error event are counted', () => {
        const stream = create()
        const start = clock
        streams[0].destroyed = true
        stream.write('a\n')
        stream.write('b\n')
        streams[0].emit('error', noSpace())
        writeAt(stream, start + minute, 'c\n')
        expect(streams[0].chunks).toEqual([])
        expect(onRecovered.mock.calls).toEqual([[2]])
    })

    test('a stream that closes without an error is opened again after a minute', () => {
        const stream = create()
        const start = clock
        streams[0].destroyed = true
        streams[0].emit('close')
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + minute, 'b\n')
        expect(open).toHaveBeenCalledTimes(2)
        expect(streams[1].chunks).toEqual(['b\n'])
        expect(onRecovered.mock.calls).toEqual([[1]])
        expect(stderr).toHaveBeenCalledTimes(1)
    })

    test('an error from a stream that was replaced is ignored', () => {
        const stream = create()
        const start = clock
        streams[0].emit('error', noSpace())
        writeAt(stream, start + 1000, 'a\n')
        writeAt(stream, start + minute, 'b\n')
        streams[0].emit('error', noSpace())
        writeAt(stream, start + minute + 1000, 'c\n')
        expect(streams[1].chunks).toEqual(['b\n', 'c\n'])
        expect(stderr).toHaveBeenCalledTimes(1)
    })
})

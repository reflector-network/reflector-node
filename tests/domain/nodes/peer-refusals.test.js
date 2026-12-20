/*eslint-disable no-undef */
const v8 = require('v8')
const vm = require('vm')
const logger = require('../../../src/logger')
const {countRefusal, retainPeers, resetPeerRefusals} = require('../../../src/domain/nodes/peer-refusals')

const minute = 60 * 1000

const summaries = () => logger.debug.mock.calls.map(call => call[0]).filter(line => line?.msg === 'Refused peer data')

beforeEach(() => {
    jest.useFakeTimers()
    logger.debug.mockClear()
})

afterEach(() => {
    resetPeerRefusals()
    jest.useRealTimers()
})

test('one frame with a 1 MiB key and 123 entries: no line at once, one line after a minute, the key cut to 64 characters, the line under 2,000 characters', () => {
    const hugeKey = 'k'.repeat(1024 * 1024)
    countRefusal('peer-A', {frames: 1, entries: 123}, {reason: 'bad item', key: hugeKey, timestamp: 'ts'})
    expect(summaries()).toHaveLength(0)
    jest.advanceTimersByTime(minute - 1)
    expect(summaries()).toHaveLength(0)
    jest.advanceTimersByTime(1)
    const lines = summaries()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({node: 'peer-A', frames: 1, keys: 0, entries: 123, readyFrames: 0, reason: 'bad item', timestamp: 'ts'})
    expect(lines[0].key).toHaveLength(64)
    expect(JSON.stringify(lines[0]).length).toBeLessThan(2000)
})

test('1,000 refused frames from one peer within a minute: one line with the counts of frames, keys and entries', () => {
    for (let i = 0; i < 1000; i++)
        countRefusal('peer-A', {frames: 1, keys: 2, entries: 3, readyFrames: 1}, {reason: `reason ${i}`})
    jest.advanceTimersByTime(minute)
    const lines = summaries()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({frames: 1000, keys: 2000, entries: 3000, readyFrames: 1000, reason: 'reason 0'})
    //counts start again, and the next line comes a minute after the next refusal
    countRefusal('peer-A', {frames: 1}, {reason: 'later'})
    jest.advanceTimersByTime(minute)
    expect(summaries()).toHaveLength(2)
    expect(summaries()[1]).toMatchObject({frames: 1, reason: 'later'})
})

test('two peers: one line each', () => {
    countRefusal('peer-A', {frames: 1}, {reason: 'a'})
    countRefusal('peer-B', {keys: 1}, {reason: 'b'})
    jest.advanceTimersByTime(minute)
    const lines = summaries()
    expect(lines).toHaveLength(2)
    expect(lines.map(line => line.node).sort()).toEqual(['peer-A', 'peer-B'])
})

test('a sender that leaves the node list is dropped with its timer', () => {
    countRefusal('peer-A', {frames: 1}, {reason: 'a'})
    countRefusal('peer-B', {frames: 1}, {reason: 'b'})
    retainPeers(['peer-B'])
    jest.advanceTimersByTime(minute)
    expect(summaries().map(line => line.node)).toEqual(['peer-B'])
})

test('the node\'s own validator reason is written whole, and a reason is cut at 160 characters while key and timestamp stay at 64', () => {
    const reason = 'source and base asset are not those of an oracle or beam of the current config'
    expect(reason.length).toBeGreaterThan(64)
    countRefusal('peer-A', {entries: 1}, {reason, key: 'k'.repeat(100), timestamp: 't'.repeat(100)})
    jest.advanceTimersByTime(minute)
    expect(summaries()[0].reason).toBe(reason)
    expect(summaries()[0].key).toHaveLength(64)
    expect(summaries()[0].timestamp).toHaveLength(64)
    countRefusal('peer-B', {entries: 1}, {reason: 'r'.repeat(500)})
    jest.advanceTimersByTime(minute)
    expect(summaries()[1].reason).toHaveLength(160)
})

test('the first key and timestamp are cut to 64 characters when they are stored, not when the line is written', () => {
    const held = {
        text: 'k'.repeat(1024 * 1024),
        toString() {
            return this.text
        }
    }
    countRefusal('peer-A', {keys: 1}, {reason: 'r', key: held, timestamp: held})
    //a copy of the whole key kept until the line would show in this read of the object a minute later
    held.text = 'CHANGED'
    jest.advanceTimersByTime(minute)
    const line = summaries()[0]
    expect(line.key).toBe('k'.repeat(64))
    expect(line.timestamp).toBe('k'.repeat(64))
})

test('a stored key and timestamp keep no hold on the peer\'s whole text: 40 senders with a 1 MiB key and timestamp each leave under 8 MiB behind', () => {
    //a slice of a long string points into its parent, so the 64 characters kept for the line would keep the whole 1 MiB
    //in memory until the line is written
    v8.setFlagsFromString('--expose-gc')
    const collectGarbage = vm.runInNewContext('gc')
    collectGarbage()
    const before = process.memoryUsage().heapUsed
    for (let i = 0; i < 40; i++)
        countRefusal(`peer-${i}`, {keys: 1}, {reason: 'r', key: `${i}`.padEnd(1024 * 1024, 'k'), timestamp: `${i}`.padEnd(1024 * 1024, 't')})
    collectGarbage()
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(8 * 1024 * 1024)
    jest.advanceTimersByTime(minute)
    expect(summaries()).toHaveLength(40)
    expect(summaries()[0].key).toBe('0'.padEnd(64, 'k'))
})

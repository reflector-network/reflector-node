/*eslint-disable no-undef */
const logger = require('../../../src/logger')
const constants = require('../../../src/ws-server/contstants')
const {checkSyncMessage} = require('../../../src/domain/subscriptions/sync-message-size')

/**
 * @param {number} bytes - size the message has once it is serialized
 * @returns {object} a sync message of exactly that size
 */
function messageOfSize(bytes) {
    //the size as it goes out: the channel adds a requestId of 36 characters
    const message = {type: 1, data: {contractId: 'C1', data: {syncData: {1: {lastNotification: 1, lastPrice: '1'}}, timestamp: 1}, pad: ''}}
    const base = Buffer.byteLength(JSON.stringify({...message, requestId: wireId}))
    message.data.pad = 'x'.repeat(bytes - base)
    expect(Buffer.byteLength(JSON.stringify({...message, requestId: wireId}))).toBe(bytes)
    return message
}

const wireId = '00000000-0000-0000-0000-000000000000'
let nowSpy
beforeEach(() => {
    jest.clearAllMocks()
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
})
afterEach(() => nowSpy.mockRestore())

test('a message over the frame limit is not sent, and the error is written once an hour', () => {
    const message = messageOfSize(constants.maxPayload + 1)
    expect(checkSyncMessage('C1', message)).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith({
        msg: 'Subscription sync data is too large to send; it is not sent',
        contract: 'C1',
        bytes: constants.maxPayload + 1,
        entries: 1
    })
    expect(checkSyncMessage('C1', message)).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(1)
    //another contract has its own allowance
    expect(checkSyncMessage('C2', message)).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(2)
    //an hour later it is written again
    nowSpy.mockReturnValue(1_700_000_000_000 + 60 * 60 * 1000)
    expect(checkSyncMessage('C1', message)).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(3)
})

test('a message that is exactly the frame limit with its requestId is sent, one byte more is not', () => {
    expect(checkSyncMessage('C1', messageOfSize(constants.maxPayload))).toBe(true)
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(checkSyncMessage('C6', messageOfSize(constants.maxPayload + 1))).toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(1)
})

test('a message under the limit without its requestId, and over it with one, is not sent', () => {
    const message = messageOfSize(constants.maxPayload + 1)
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(constants.maxPayload)
    expect(checkSyncMessage('C5', message)).toBe(false)
})

test('a message of 600 KB is sent, with the warning once an hour', () => {
    const message = messageOfSize(600 * 1024)
    expect(checkSyncMessage('C3', message)).toBe(true)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith({
        msg: 'Subscription sync data is over half the frame limit',
        contract: 'C3',
        bytes: 600 * 1024,
        entries: 1
    })
    expect(logger.error).not.toHaveBeenCalled()
    expect(checkSyncMessage('C3', message)).toBe(true)
    expect(logger.warn).toHaveBeenCalledTimes(1)
})

test('a message of 100 KB is sent with neither line', () => {
    expect(checkSyncMessage('C4', messageOfSize(100 * 1024))).toBe(true)
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
})

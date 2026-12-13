/*eslint-disable no-undef */
jest.mock('../../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(), sendTo: jest.fn()}))
jest.mock('../../../src/domain/statistics-manager', () => ({setLastProcessedTimestamp: jest.fn()}))
jest.mock('../../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))
jest.mock('../../../src/domain/subscriptions/subscriptions-data-manager', () => ({
    addManager: jest.fn(),
    getManager: jest.fn(),
    removeManager: jest.fn(),
    getAllSubscriptions: jest.fn(() => [])
}))

const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')
const {makeRequest, maxValidatedBodySize} = require('../../../src/utils/requests-helper')
const SubscriptionsRunner = require('../../../src/domain/runners/subscriptions-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const VERIFIER = 'GDCOZYKHZXOJANHK3ASICJYEFGYUBSEP3YQKEXXLAGV3BBPLOFLGBAZX'
const GATEWAY = 'https://gw.example.com'
const MIB = 1024 * 1024

function makeRunner() {
    container.settingsManager = {
        appConfig: {publicKey: VERIFIER},
        gateways: {urls: [GATEWAY], configuredUrls: [GATEWAY], challenge: 'c', gatewayValidationKey: 'k'}
    }
    const runner = Object.create(SubscriptionsRunner.prototype)
    runner.contractId = CONTRACT_ID
    return runner
}

/**
 * @param {number} index - position in the tick
 * @param {number} padding - characters added to the signature, to give the notification a size
 * @returns {{urls: string[], data: object}}
 */
function notification(index, padding = 300) {
    return {urls: [`https://subscriber${index}.example.com/hook`], data: {update: {event: `event-${index}`}, signature: 's'.repeat(padding)}}
}

const sizeOf = body => Buffer.byteLength(JSON.stringify(body))
const sentBody = () => makeRequest.mock.calls[0][1].data

beforeEach(() => {
    logger.error.mockClear()
    makeRequest.mockReset()
    makeRequest.mockResolvedValue({status: 200})
})

describe('a tick too large for one gateway request', () => {
    test('a tick that fits is sent whole and nothing is reported', async () => {
        const notifications = Array.from({length: 50}, (_, i) => notification(i))
        await makeRunner().__postNotificationsViaGateway([GATEWAY], notifications, ['e'], 'root')
        expect(sentBody().notifications).toEqual(notifications)
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('sends the notifications that fit 1 MiB, in order, and says how many were left out', async () => {
        const notifications = Array.from({length: 3000}, (_, i) => notification(i))
        const events = Array.from({length: 3000}, (_, i) => `event-hash-${i}`)
        await makeRunner().__postNotificationsViaGateway([GATEWAY], notifications, events, 'root')
        expect(makeRequest).toHaveBeenCalledTimes(1)
        const body = sentBody()
        expect(sizeOf(body)).toBeLessThanOrEqual(MIB)
        const sent = body.notifications.length
        expect(sent).toBeGreaterThan(0)
        expect(sent).toBeLessThan(3000)
        expect(body.notifications).toEqual(notifications.slice(0, sent))
        //the next one would not have fitted
        expect(sizeOf({...body, notifications: notifications.slice(0, sent + 1)})).toBeGreaterThan(MIB)
        expect(body.events).toBe(events)
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect(logger.error).toHaveBeenCalledWith({
            msg: 'Webhook notifications left out: the tick does not fit one gateway request',
            contract: CONTRACT_ID,
            notificationsCount: 3000,
            leftOut: 3000 - sent
        })
    })

    test('a body of exactly 1 MiB is sent whole; one byte more leaves the last notification out', async () => {
        const envelope = {notifications: [], events: ['e'], root: 'root', verifier: VERIFIER, contract: CONTRACT_ID}
        const first = notification(0, 500000)
        const room = MIB - sizeOf({...envelope, notifications: [first, notification(1, 0)]})
        const exact = [first, notification(1, room)]
        expect(sizeOf({...envelope, notifications: exact})).toBe(MIB)
        await makeRunner().__postNotificationsViaGateway([GATEWAY], exact, ['e'], 'root')
        expect(sentBody().notifications).toHaveLength(2)
        expect(logger.error).not.toHaveBeenCalled()

        makeRequest.mockClear()
        await makeRunner().__postNotificationsViaGateway([GATEWAY], [first, notification(1, room + 1)], ['e'], 'root')
        expect(sentBody().notifications).toEqual([first])
        expect(logger.error.mock.calls[0][0]).toMatchObject({notificationsCount: 2, leftOut: 1})
    })

    test('the cut is the one it always was: a tick whose JSON is exactly maxValidatedBodySize keeps every notification', async () => {
        const envelope = {notifications: [], events: ['e'], root: 'root', verifier: VERIFIER, contract: CONTRACT_ID}
        const first = notification(0, 1000)
        const room = maxValidatedBodySize - sizeOf({...envelope, notifications: [first, notification(1, 0)]})
        const exact = [first, notification(1, room)]
        expect(sizeOf({...envelope, notifications: exact})).toBe(maxValidatedBodySize)
        await makeRunner().__postNotificationsViaGateway([GATEWAY], exact, ['e'], 'root')
        expect(sentBody().notifications).toEqual(exact)
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('when not even the first notification fits, nothing is requested', async () => {
        const events = Array.from({length: 30000}, (_, i) => `event-hash-${i}-${'x'.repeat(30)}`)
        await makeRunner().__postNotificationsViaGateway([GATEWAY], [notification(0)], events, 'root')
        expect(makeRequest).not.toHaveBeenCalled()
        expect(logger.error.mock.calls[0][0]).toMatchObject({notificationsCount: 1, leftOut: 1})
    })
})

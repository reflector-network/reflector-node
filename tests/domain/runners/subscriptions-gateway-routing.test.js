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
jest.mock('../../../src/domain/gateway-modes', () => ({getMode: jest.fn(), noteRefusal: jest.fn(), noteProof: jest.fn(), takesBatches: jest.fn()}))
//the real request, recorded: it reads the mode and the keys, and sends through makeRequest
jest.mock('../../../src/utils/gateway-request', () => {
    const {gatewayRequest} = jest.requireActual('../../../src/utils/gateway-request')
    return {gatewayRequest: jest.fn(gatewayRequest)}
})

const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')
const {makeRequest, loggableHost} = require('../../../src/utils/requests-helper')
const gatewayModes = require('../../../src/domain/gateway-modes')
const {gatewayRequest} = require('../../../src/utils/gateway-request')
const SubscriptionsRunner = require('../../../src/domain/runners/subscriptions-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const VERIFIER = 'GDCOZYKHZXOJANHK3ASICJYEFGYUBSEP3YQKEXXLAGV3BBPLOFLGBAZX'
const keys = {gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'}

/**
 * @param {string[]|null} urls - the routing set to install on settingsManager.gateways
 * @returns {SubscriptionsRunner} a runner with both post paths stubbed
 */
function makeRunner(urls) {
    container.settingsManager = {
        appConfig: {publicKey: VERIFIER},
        gateways: {urls, configuredUrls: urls || [], challenge: 'c', ...keys}
    }
    const runner = Object.create(SubscriptionsRunner.prototype)
    runner.contractId = CONTRACT_ID
    runner.__payloadMajorityData = {promise: Promise.resolve(true)}
    runner.__processSingleTriggerDataItem = () => ({urls: ['https://subscriber.example.com/hook'], data: {}})
    runner.__postNotificationsViaGateway = jest.fn()
    runner.__postNotifications = jest.fn()
    return runner
}

beforeEach(() => {
    logger.error.mockClear()
    logger.debug.mockClear()
    makeRequest.mockReset()
    gatewayModes.getMode.mockReset()
    gatewayModes.getMode.mockReturnValue('signed')
    gatewayModes.noteRefusal.mockClear()
    gatewayModes.takesBatches.mockReset()
    gatewayModes.takesBatches.mockReturnValue(true)
    gatewayRequest.mockClear()
})

describe('webhook routing across the three gateway states', () => {
    test('no gateways configured posts directly', async () => {
        const runner = makeRunner(null)
        await runner.__processTriggerData([{}], ['e'], 'root', 1_700_000_000_000)
        expect(runner.__postNotifications).toHaveBeenCalledTimes(1)
        expect(runner.__postNotificationsViaGateway).not.toHaveBeenCalled()
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.debug.mock.calls.map(([entry]) => entry.msg)).toContain('Webhook data sent')
    })

    test('a usable gateway routes through the gateway', async () => {
        const runner = makeRunner(['https://gw.example.com'])
        await runner.__processTriggerData([{}], ['e'], 'root', 1_700_000_000_000)
        expect(runner.__postNotificationsViaGateway).toHaveBeenCalledTimes(1)
        //no key goes with the batch: the request to each gateway reads its own
        expect(runner.__postNotificationsViaGateway.mock.calls[0]).toEqual([
            ['https://gw.example.com'],
            [{urls: ['https://subscriber.example.com/hook'], data: {}}],
            ['e'],
            'root'
        ])
        expect(runner.__postNotifications).not.toHaveBeenCalled()
    })

    test('configured but none usable posts nothing at all - never directly', async () => {
        const runner = makeRunner([])
        await runner.__processTriggerData([{}], ['e'], 'root', 1_700_000_000_000)
        expect(runner.__postNotifications).not.toHaveBeenCalled()
        expect(runner.__postNotificationsViaGateway).not.toHaveBeenCalled()
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect(logger.error).toHaveBeenCalledWith({
            msg: 'Gateways are configured but none is usable; webhook notifications dropped rather than sent directly',
            contract: CONTRACT_ID,
            timestamp: 1_700_000_000_000,
            notificationsCount: 1
        })
        //the routing returns after its error: nothing may claim afterwards that webhook data was sent
        expect(logger.debug.mock.calls.map(([entry]) => entry.msg)).not.toContain('Webhook data sent')
    })
})

/**
 * @returns {SubscriptionsRunner} a runner whose real gateway post path is under test
 */
function makeGatewayRunner() {
    container.settingsManager = {appConfig: {publicKey: VERIFIER}, gateways: {urls: [], configuredUrls: [], challenge: 'c', ...keys}}
    const runner = Object.create(SubscriptionsRunner.prototype)
    runner.contractId = CONTRACT_ID
    return runner
}

describe('the gateway POST', () => {
    const gateway = 'https://gw.example.com:8443/t0ken-path'

    test('goes through the validated path, signed for a gateway in signed mode, and carries the batch and nothing else', async () => {
        makeRequest.mockResolvedValue({status: 200})
        const runner = makeGatewayRunner()
        const notifications = [{urls: ['https://subscriber.example.com/hook'], data: {}}]
        await runner.__postNotificationsViaGateway([gateway], notifications, ['e'], 'root')
        const data = {notifications, events: ['e'], root: 'root', verifier: VERIFIER, contract: CONTRACT_ID}
        expect(gatewayRequest.mock.calls).toEqual([[gateway, '/notifications', {method: 'POST', encrypted: true, data}]])
        //signed over the path below the gateway's base url; no key travels with it
        expect(makeRequest.mock.calls).toEqual([[`${gateway}/notifications`, {
            method: 'POST',
            data,
            timeout: 5000,
            validateSsrf: true,
            gatewaySignature: {key: 'key-2', target: '/notifications', encryptBody: true}
        }]])
    })

    test('logs only the gateway host, never its path', async () => {
        const error = new Error('SSRF blocked: gw.example.com resolved to private IP 10.0.0.1')
        error.safeMessage = 'Host resolves to a private address'
        makeRequest.mockRejectedValue(error)
        const runner = makeGatewayRunner()
        await runner.__postNotificationsViaGateway([gateway], [], ['e'], 'root')
        const failure = logger.debug.mock.calls.map(([entry]) => entry).find(entry => entry.msg === 'Failed to send webhook data to gateway')
        expect(failure).toEqual({msg: 'Failed to send webhook data to gateway', host: 'gw.example.com:8443', err: 'Host resolves to a private address'})
        const sending = logger.debug.mock.calls.map(([entry]) => entry).find(entry => entry.msg === 'Sending webhook data to gateways')
        expect(sending.hosts).toEqual(['gw.example.com:8443'])
        const logged = JSON.stringify([logger.debug.mock.calls, logger.error.mock.calls])
        expect(logged).not.toContain('t0ken-path')
    })

    test('a successful gateway is logged by host only', async () => {
        makeRequest.mockResolvedValue({status: 200})
        const runner = makeGatewayRunner()
        await runner.__postNotificationsViaGateway([gateway], [], ['e'], 'root')
        const sent = logger.debug.mock.calls.map(([entry]) => entry).find(entry => entry.msg === 'Webhook data sent to gateways')
        expect(sent.hosts).toEqual(['gw.example.com:8443'])
        expect(JSON.stringify(logger.debug.mock.calls)).not.toContain('t0ken-path')
    })
})

describe('a batch and the modes of the gateways', () => {
    const notifications = [{urls: ['https://subscriber.example.com/hook'], data: {}}]
    const data = {notifications, events: ['e'], root: 'root', verifier: VERIFIER, contract: CONTRACT_ID}
    const sentLines = () => logger.debug.mock.calls.map(([entry]) => entry).filter(entry => entry.msg === 'Webhook data sent to gateways')

    test('a batch goes to two gateways, each by its mode', async () => {
        const oldGateway = 'http://203.0.114.1:8080'
        const newGateway = 'http://203.0.114.2:8080'
        gatewayModes.getMode.mockImplementation(url => (url === oldGateway ? 'key' : 'signed'))
        makeRequest.mockResolvedValue({status: 200})

        await makeGatewayRunner().__postNotificationsViaGateway([oldGateway, newGateway], notifications, ['e'], 'root')

        expect(gatewayRequest).toHaveBeenCalledTimes(2)
        expect(gatewayRequest).toHaveBeenCalledWith(oldGateway, '/notifications', {method: 'POST', encrypted: true, data})
        expect(gatewayRequest).toHaveBeenCalledWith(newGateway, '/notifications', {method: 'POST', encrypted: true, data})
        //key 1 in the header to the gateway in key mode only, a signature and no key to the other
        expect(makeRequest).toHaveBeenCalledTimes(2)
        expect(makeRequest).toHaveBeenCalledWith(`${oldGateway}/notifications`,
            {method: 'POST', data, timeout: 5000, validateSsrf: true, headers: {'x-gateway-validation': 'key-1'}})
        expect(makeRequest).toHaveBeenCalledWith(`${newGateway}/notifications`,
            {method: 'POST', data, timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target: '/notifications', encryptBody: true}})
        expect(sentLines()).toHaveLength(1)
        const [sent] = sentLines()
        expect({...sent, hosts: [...sent.hosts].sort()}).toEqual({
            msg: 'Webhook data sent to gateways',
            hosts: ['203.0.114.1:8080', '203.0.114.2:8080'],
            contract: CONTRACT_ID,
            notificationsCount: 1
        })
    })

    test('a gateway whose answer could not be verified is passed over; the batch is not sent to it again', async () => {
        const urls = ['http://203.0.114.1:8080', 'http://203.0.114.2:8080', 'http://203.0.114.3:8080']
        //whichever gateway the random order puts first answers without a valid signature: it may have delivered the batch
        const unverified = Object.assign(new Error('Unverified gateway answer with status 200'), {gatewayStatus: 200, safeMessage: 'Gateway answer is not signed'})
        makeRequest.mockRejectedValueOnce(unverified).mockResolvedValue({status: 200})

        await makeGatewayRunner().__postNotificationsViaGateway(urls, notifications, ['e'], 'root')

        const asked = gatewayRequest.mock.calls.map(([url]) => url)
        expect(asked).toHaveLength(3)
        expect([...asked].sort()).toEqual(urls)
        expect(makeRequest).toHaveBeenCalledTimes(3)
        //noted for a probe, and never sent the batch with key 1
        expect(gatewayModes.noteRefusal.mock.calls).toEqual([[asked[0]]])
        expect(JSON.stringify(makeRequest.mock.calls)).not.toContain('key-1')
        expect(sentLines()).toHaveLength(1)
        expect(sentLines()[0].hosts).toEqual(asked.slice(1).map(loggableHost))
    })

    test('a gateway that takes no batches is never asked', async () => {
        const old = 'http://203.0.114.1:8080'
        const current = 'http://203.0.114.2:8080'
        gatewayModes.takesBatches.mockImplementation(url => url !== old)
        makeRequest.mockResolvedValue({status: 200})

        await makeGatewayRunner().__postNotificationsViaGateway([old, current], notifications, ['e'], 'root')

        expect(gatewayRequest.mock.calls.map(([url]) => url)).toEqual([current])
        expect(sentLines()[0].hosts).toEqual(['203.0.114.2:8080'])
    })

    test('every batch is asked for encrypted', async () => {
        makeRequest.mockResolvedValue({status: 200})

        await makeGatewayRunner().__postNotificationsViaGateway(['http://203.0.114.1:8080', 'http://203.0.114.2:8080'], notifications, ['e'], 'root')

        expect(gatewayRequest).toHaveBeenCalledTimes(2)
        for (const [, path, options] of gatewayRequest.mock.calls) {
            expect(path).toBe('/notifications')
            expect(options.encrypted).toBe(true)
        }
    })

    test('when no gateway takes batches nothing is sent and one error is logged', async () => {
        gatewayModes.takesBatches.mockReturnValue(false)

        await makeGatewayRunner().__postNotificationsViaGateway(['http://203.0.114.1:8080', 'http://203.0.114.2:8080'], notifications, ['e'], 'root')

        expect(gatewayRequest).not.toHaveBeenCalled()
        expect(makeRequest).not.toHaveBeenCalled()
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect(logger.error).toHaveBeenCalledWith({
            msg: 'Webhook notifications dropped: no gateway of the list takes webhook batches',
            contract: CONTRACT_ID,
            notificationsCount: 1
        })
    })
})

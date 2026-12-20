/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../src/domain/gateway-modes', () => ({getMode: jest.fn(), noteRefusal: jest.fn(), noteProof: jest.fn()}))
jest.mock('../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))

const container = require('../../src/domain/container')
const gatewayModes = require('../../src/domain/gateway-modes')
const {makeRequest} = require('../../src/utils/requests-helper')
const {gatewayRequest} = require('../../src/utils/gateway-request')

const gateway = 'http://203.0.114.1:8080'

const refusal = status => Object.assign(new Error('unverified'), {gatewayStatus: status, safeMessage: 'Gateway refused the signed request'})
const plain407 = () => Object.assign(new Error('407'), {response: {status: 407}})
const noAnswer = () => Object.assign(new Error('timeout'), {safeMessage: 'Request timed out'})

/**
 * @param {string} [challenge] - gateway challenge
 * @param {string[]} [urls] - gateway urls
 * @returns {object} the gateways object the settings manager holds
 */
function setGateways(challenge = 'challenge', urls = [gateway]) {
    const gateways = {urls, configuredUrls: urls, challenge, gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'}
    container.settingsManager = {gateways}
    return gateways
}

beforeEach(() => {
    makeRequest.mockReset()
    gatewayModes.getMode.mockReset()
    gatewayModes.noteRefusal.mockClear()
    gatewayModes.noteProof.mockClear()
    setGateways()
})

describe('gatewayRequest', () => {
    test('with signedOnly an encrypted post in key mode is signed and encrypted and carries no key', async () => {
        container.settingsManager.gateways.signedOnly = true
        gatewayModes.getMode.mockReturnValue('key')
        makeRequest.mockResolvedValue({status: 200, data: {}})

        await gatewayRequest(gateway, '/notifications', {method: 'POST', data: {a: 1}, encrypted: true})

        const [, options] = makeRequest.mock.calls[0]
        expect(options.gatewaySignature).toEqual({key: 'key-2', target: '/notifications', encryptBody: true})
        expect(options.headers).toBeUndefined()
        expect(options.method).toBe('POST')
    })

    test('with signedOnly a gateway in key mode gets a signed request', async () => {
        container.settingsManager.gateways.signedOnly = true
        gatewayModes.getMode.mockReturnValue('key')
        makeRequest.mockResolvedValue({status: 200, data: {}})

        await gatewayRequest(gateway, '/metrics')

        expect(makeRequest.mock.calls).toStrictEqual([
            ['http://203.0.114.1:8080/metrics', {timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target: '/metrics'}}]
        ])
    })

    test('signed mode: the request is signed over the path and carries no key', async () => {
        gatewayModes.getMode.mockReturnValue('signed')
        const response = {status: 200, data: {requests: 5}}
        makeRequest.mockResolvedValue(response)

        await expect(gatewayRequest(gateway, '/metrics')).resolves.toBe(response)

        expect(gatewayModes.getMode).toHaveBeenCalledWith(gateway)
        expect(makeRequest.mock.calls).toStrictEqual([
            ['http://203.0.114.1:8080/metrics', {timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target: '/metrics'}}]
        ])
    })

    test('key mode: the request carries key 1 and no signature', async () => {
        gatewayModes.getMode.mockReturnValue('key')
        const response = {status: 200, data: {requests: 5}}
        makeRequest.mockResolvedValue(response)

        await expect(gatewayRequest(gateway, '/metrics')).resolves.toBe(response)

        expect(makeRequest.mock.calls).toStrictEqual([
            ['http://203.0.114.1:8080/metrics', {timeout: 5000, validateSsrf: true, headers: {'x-gateway-validation': 'key-1'}}]
        ])
    })

    test('a POST passes its method and data on in both modes', async () => {
        const data = {notifications: [{webhook: 'w'}], root: 'r', contract: 'C'}
        makeRequest.mockResolvedValue({status: 200, data: {}})

        gatewayModes.getMode.mockReturnValue('signed')
        await gatewayRequest(gateway, '/notifications', {method: 'POST', data})
        gatewayModes.getMode.mockReturnValue('key')
        await gatewayRequest(gateway, '/notifications', {method: 'POST', data})

        expect(makeRequest.mock.calls).toStrictEqual([
            ['http://203.0.114.1:8080/notifications', {
                timeout: 5000, validateSsrf: true, method: 'POST', data,
                gatewaySignature: {key: 'key-2', target: '/notifications'}
            }],
            ['http://203.0.114.1:8080/notifications', {
                timeout: 5000, validateSsrf: true, method: 'POST', data,
                headers: {'x-gateway-validation': 'key-1'}
            }]
        ])
    })

    test('encrypted asks for an encrypted body in signed mode only', async () => {
        const data = {notifications: []}
        makeRequest.mockResolvedValue({status: 200, data: {}})

        gatewayModes.getMode.mockReturnValue('signed')
        await gatewayRequest(gateway, '/notifications', {method: 'POST', data, encrypted: true})
        await gatewayRequest(gateway, '/notifications', {method: 'POST', data})
        gatewayModes.getMode.mockReturnValue('key')
        await gatewayRequest(gateway, '/notifications', {method: 'POST', data, encrypted: true})

        expect(makeRequest.mock.calls).toStrictEqual([
            ['http://203.0.114.1:8080/notifications', {
                timeout: 5000, validateSsrf: true, method: 'POST', data,
                gatewaySignature: {key: 'key-2', target: '/notifications', encryptBody: true}
            }],
            ['http://203.0.114.1:8080/notifications', {
                timeout: 5000, validateSsrf: true, method: 'POST', data,
                gatewaySignature: {key: 'key-2', target: '/notifications'}
            }],
            ['http://203.0.114.1:8080/notifications', {
                timeout: 5000, validateSsrf: true, method: 'POST', data,
                headers: {'x-gateway-validation': 'key-1'}
            }]
        ])
    })

    test('a refusal is noted and thrown; the request is not sent again', async () => {
        const cases = [['signed', refusal(407)], ['signed', refusal(200)], ['key', plain407()]]
        for (const [mode, error] of cases) {
            makeRequest.mockReset()
            gatewayModes.noteRefusal.mockClear()
            gatewayModes.getMode.mockReturnValue(mode)
            //a second send would succeed, so a retry would show as a resolved request
            makeRequest.mockRejectedValueOnce(error).mockResolvedValue({status: 200, data: {}})

            await expect(gatewayRequest(gateway, '/metrics')).rejects.toBe(error)

            expect(gatewayModes.noteRefusal.mock.calls).toEqual([[gateway]])
            expect(makeRequest).toHaveBeenCalledTimes(1)
            expect(gatewayModes.noteProof).not.toHaveBeenCalled()
        }
    })

    test('a signed request that resolves is noted as proof; a key-mode one is not', async () => {
        makeRequest.mockResolvedValue({status: 200, data: {}})

        gatewayModes.getMode.mockReturnValue('signed')
        await gatewayRequest(gateway, '/metrics')
        gatewayModes.getMode.mockReturnValue('key')
        await gatewayRequest(gateway, '/metrics')

        expect(gatewayModes.noteProof.mock.calls).toEqual([[gateway]])
        expect(makeRequest.mock.calls[0][1].gatewaySignature).toEqual({key: 'key-2', target: '/metrics'})
        expect(makeRequest.mock.calls[1][1].gatewaySignature).toBeUndefined()
        expect(gatewayModes.noteRefusal).not.toHaveBeenCalled()
    })

    test('a verified answer that arrives after a list change is proof under the same challenge, and not under another', async () => {
        gatewayModes.getMode.mockReturnValue('signed')
        let settle
        makeRequest.mockImplementation(() => new Promise(resolve => {
            settle = resolve
        }))

        //the list changes, the challenge stays: key 2 is the same, so the answer proves it
        const sameChallenge = gatewayRequest(gateway, '/metrics')
        setGateways('challenge', [gateway, 'http://203.0.114.1:8081'])
        settle({status: 200, data: {}})
        await sameChallenge
        expect(gatewayModes.noteProof.mock.calls).toEqual([[gateway]])

        //the challenge changes: the answer was signed with the old key 2
        const otherChallenge = gatewayRequest(gateway, '/metrics')
        setGateways('another challenge')
        settle({status: 200, data: {}})
        await otherChallenge

        expect(makeRequest).toHaveBeenCalledTimes(2)
        expect(gatewayModes.noteProof).toHaveBeenCalledTimes(1)
    })

    test('without a settings manager or its gateways object nothing is sent and the request fails', async () => {
        makeRequest.mockResolvedValue({status: 200, data: {}})
        for (const mode of ['signed', 'key']) {
            gatewayModes.getMode.mockReturnValue(mode)
            for (const settingsManager of [undefined, {gateways: undefined}]) {
                container.settingsManager = settingsManager

                await expect(gatewayRequest(gateway, '/metrics')).rejects.toMatchObject({safeMessage: 'Gateway settings are not loaded'})
            }
        }
        expect(makeRequest).not.toHaveBeenCalled()
        expect(gatewayModes.noteRefusal).not.toHaveBeenCalled()
        expect(gatewayModes.noteProof).not.toHaveBeenCalled()
    })

    test('a timeout is thrown and not noted', async () => {
        for (const mode of ['signed', 'key']) {
            makeRequest.mockReset()
            gatewayModes.getMode.mockReturnValue(mode)
            const error = noAnswer()
            makeRequest.mockRejectedValueOnce(error).mockResolvedValue({status: 200, data: {}})

            await expect(gatewayRequest(gateway, '/metrics')).rejects.toBe(error)

            expect(makeRequest).toHaveBeenCalledTimes(1)
        }
        expect(gatewayModes.noteRefusal).not.toHaveBeenCalled()
        expect(gatewayModes.noteProof).not.toHaveBeenCalled()
    })
})

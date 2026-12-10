/*eslint-disable no-undef */
//A metrics round with the real modes and the real gateway request: a gateway that refuses a request of a round is
//settled at once, not in the round after it
jest.mock('../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../src/domain/data-sources-manager', () => ({setGateways: jest.fn()}))
jest.mock('../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))

const container = require('../../src/domain/container')
const dataSourceManager = require('../../src/domain/data-sources-manager')
const {makeRequest} = require('../../src/utils/requests-helper')
const gatewayModes = require('../../src/domain/gateway-modes')
const statisticsManager = require('../../src/domain/statistics-manager')

const gateway = 'http://203.0.114.1:8080'

const refusal = status => Object.assign(new Error('unverified'), {gatewayStatus: status, safeMessage: 'Gateway refused the signed request'})
const plain407 = () => Object.assign(new Error('Request failed with status code 407'), {response: {status: 407}})
const noAnswer = () => Object.assign(new Error('timeout'), {safeMessage: 'Request timed out'})

//the requests of a probe (the root path) and of a metrics poll, signed or with key 1 in the header
const signed = target => [gateway + target, {timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target}}]
const withKey = target => [gateway + target, {timeout: 5000, validateSsrf: true, headers: {'x-gateway-validation': 'key-1'}}]

/**
 * What an old gateway answers: it refuses a signed request and takes key 1
 * @param {string} url - requested url
 * @param {object} options - request options
 * @returns {Promise<object>}
 */
function oldGateway(url, options) {
    if (options.gatewaySignature)
        return Promise.reject(refusal(407))
    return Promise.resolve({status: 200, data: url.endsWith('/metrics') ? {} : {version: '1.0.7'}})
}

/**
 * What a new gateway answers: it refuses key 1 and gives a signed answer to a signed request
 * @param {string} url - requested url
 * @param {object} options - request options
 * @returns {Promise<object>}
 */
function newGateway(url, options) {
    if (!options.gatewaySignature)
        return Promise.reject(plain407())
    return Promise.resolve({status: 200, data: url.endsWith('/metrics') ? {} : {version: '1.1.0'}})
}

/**
 * Applies a one-gateway list the way the settings manager does, without settling it
 * @param {string} challenge - gateway challenge
 * @returns {object} the gateways object
 */
function install(challenge) {
    const gateways = {urls: [gateway], configuredUrls: [gateway], challenge, gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'}
    container.settingsManager = {gateways}
    gatewayModes.setGateways(gateways)
    return gateways
}

/**
 * Runs one metrics round, stops the timer it arms for the next, and lets whatever it started finish
 * @returns {Promise<void>}
 */
async function metricsRound() {
    await statisticsManager.__metricsWorker()
    clearTimeout(statisticsManager.__metricsTimeout)
    for (let i = 0; i < 10; i++)
        await new Promise(resolve => setImmediate(resolve))
}

beforeAll(async () => {
    //the round the statistics manager starts when it loads finds no settings; only the test runs rounds after it
    for (let i = 0; i < 20 && !statisticsManager.__metricsTimeout; i++)
        await new Promise(resolve => setImmediate(resolve))
    clearTimeout(statisticsManager.__metricsTimeout)
})

beforeEach(() => {
    makeRequest.mockReset()
    dataSourceManager.setGateways.mockReset()
})

afterAll(() => {
    clearTimeout(statisticsManager.__metricsTimeout)
    container.settingsManager = null
})

describe('a refusal in a metrics round', () => {
    test('an old gateway that was down at start is settled before the next round', async () => {
        const gateways = install('down at start')
        //down while the round settles the modes, then back as an old gateway
        makeRequest.mockImplementationOnce(() => Promise.reject(noAnswer())).mockImplementation(oldGateway)

        await metricsRound()

        //the refused poll is followed at once by the probe, which finds an old gateway
        expect(makeRequest.mock.calls).toStrictEqual([signed('/'), signed('/metrics'), signed('/'), withKey('/')])
        expect(gatewayModes.getMode(gateway)).toBe('key')
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, []]])
    })

    test('an old gateway replaced by a new one at the same address is settled before the next round', async () => {
        const gateways = install('replaced')
        makeRequest.mockImplementation(oldGateway)
        await metricsRound()
        expect(gatewayModes.getMode(gateway)).toBe('key')
        makeRequest.mockReset()
        dataSourceManager.setGateways.mockReset()

        //the old container is removed and a new gateway runs at the same address
        makeRequest.mockImplementation(newGateway)
        await metricsRound()

        expect(makeRequest.mock.calls).toStrictEqual([withKey('/metrics'), signed('/')])
        expect(gatewayModes.getMode(gateway)).toBe('signed')
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gateway]]])
    })
})

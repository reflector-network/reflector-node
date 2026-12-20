/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))
jest.mock('../../src/domain/gateway-modes', () => ({probeDue: jest.fn(), getMode: jest.fn(), noteRefusal: jest.fn(), noteProof: jest.fn()}))
//the real request, recorded: it reads the mode and the keys, and sends through makeRequest
jest.mock('../../src/utils/gateway-request', () => {
    const {gatewayRequest} = jest.requireActual('../../src/utils/gateway-request')
    return {gatewayRequest: jest.fn(gatewayRequest)}
})

const fs = require('fs')
const path = require('path')
const logger = require('../../src/logger')
const container = require('../../src/domain/container')
const {makeRequest} = require('../../src/utils/requests-helper')
const gatewayModes = require('../../src/domain/gateway-modes')
const {gatewayRequest} = require('../../src/utils/gateway-request')
const fetchRecords = require('../../src/domain/prices/fetch-records')
const statisticsManager = require('../../src/domain/statistics-manager')

const keys = {gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'}
const signedMetrics = {timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target: '/metrics'}}
const keyMetrics = {timeout: 5000, validateSsrf: true, headers: {'x-gateway-validation': 'key-1'}}

beforeEach(() => {
    gatewayModes.probeDue.mockReset()
    gatewayModes.probeDue.mockResolvedValue()
    gatewayModes.getMode.mockReset()
    gatewayModes.getMode.mockReturnValue('signed')
    gatewayRequest.mockClear()
})

describe('StatisticsManager metrics worker', () => {
    test('the re-armed metrics timer never keeps the process alive on its own', async () => {
        //the worker is async and arms its timer in finally, after the (empty) gateway round
        for (let i = 0; i < 20 && !statisticsManager.__metricsTimeout; i++)
            await new Promise(resolve => setImmediate(resolve))

        expect(statisticsManager.__metricsTimeout).toBeTruthy()
        expect(statisticsManager.__metricsTimeout.hasRef()).toBe(false)
    })
})

describe('StatisticsManager gateway metrics', () => {
    beforeEach(() => {
        makeRequest.mockReset()
        logger.error.mockClear()
        logger.warn.mockClear()
        logger.addMetrics.mockClear()
    })

    afterEach(() => {
        clearTimeout(statisticsManager.__metricsTimeout)
        container.settingsManager = null
    })

    test('no gateways configured (urls null) requests nothing and reports zero gateways', async () => {
        container.settingsManager = {gateways: {urls: null, configuredUrls: [], challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        expect(gatewayRequest).not.toHaveBeenCalled()
        expect(makeRequest).not.toHaveBeenCalled()
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.addMetrics).toHaveBeenCalledTimes(1)
        expect(logger.addMetrics.mock.calls[0][0].gatewaysCount).toBe(0)
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual([])
    })

    test('the metrics request goes through the validated path, and a failure logs the host only', async () => {
        const error = new Error('SSRF blocked: gw.example.com resolved to private IP 10.0.0.1')
        error.safeMessage = 'Host resolves to a private address'
        makeRequest.mockRejectedValue(error)
        container.settingsManager = {gateways: {urls: ['https://gw.example.com:8443/t0ken-path'], challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        expect(gatewayRequest.mock.calls).toEqual([['https://gw.example.com:8443/t0ken-path', '/metrics']])
        //signed over the path below the gateway's base url, and validated; no key travels with it
        expect(makeRequest.mock.calls).toEqual([['https://gw.example.com:8443/t0ken-path/metrics', signedMetrics]])
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Failed to send metrics data', host: 'gw.example.com:8443', err: 'Host resolves to a private address'})
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('t0ken-path')
        expect(logger.addMetrics.mock.calls[0][0].gatewaysCount).toBe(1)
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual(['n/a'])
    })

    test('a failed metrics read is logged by its safe message and the host only, and written as n/a', async () => {
        const error = new Error('Unsupported state or unable to authenticate data')
        error.safeMessage = 'Gateway metrics answer could not be decrypted'
        makeRequest.mockRejectedValue(error)
        container.settingsManager = {gateways: {urls: ['https://gw.example.com:8443/t0ken-path'], challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Failed to send metrics data', host: 'gw.example.com:8443', err: 'Gateway metrics answer could not be decrypted'})
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('t0ken-path')
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual(['n/a'])
    })

    test('a metrics answer that is not a JSON object is a failed read: n/a, the host and the safe message only, not answering', async () => {
        const urls = ['https://gw1.example.com/t0ken-path', 'https://gw2.example.com', 'https://gw3.example.com']
        //a string is what a changed content type gives
        const answers = {[urls[0]]: '{"totalCount":1}', [urls[1]]: null, [urls[2]]: {totalCount: 3}}
        makeRequest.mockImplementation(url => Promise.resolve({data: answers[url.slice(0, -'/metrics'.length)]}))
        container.settingsManager = {statistics: {connectionIssues: []}, gateways: {urls, configuredUrls: urls, challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        const notAnObject = 'Gateway metrics answer is not a JSON object'
        expect(logger.warn.mock.calls).toEqual([
            [{msg: 'Failed to send metrics data', host: 'gw1.example.com', err: notAnObject}],
            [{msg: 'Failed to send metrics data', host: 'gw2.example.com', err: notAnObject}]
        ])
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual(['n/a', 'n/a', {totalCount: 3}])
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 1, signedOnly: false})
    })

    test("a 1.0.7 gateway's webhook token never reaches the metrics log", async () => {
        const urls = ['https://gw.example.com']
        makeRequest.mockResolvedValue({
            data: {
                errors: {'connect ECONNREFUSED https://hooks.example.com/services/T000/B000/s3cr3t-token': 1},
                webhooks: {
                    'hooks.example.com': {
                        totalCount: 1,
                        urls: {'/services/T000/B000/s3cr3t-token': {count: 1, avgResponseTime: 12, slowResponseCount: 0, statusCodes: {200: 1}}}
                    }
                }
            }
        })
        container.settingsManager = {gateways: {urls, configuredUrls: urls, challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        const [{metrics}] = logger.addMetrics.mock.calls[0]
        expect(metrics[0].webhooks['hooks.example.com'].urls).toEqual({'*': {count: 1, avgResponseTime: 12, slowResponseCount: 0, statusCodes: {200: 1}}})
        expect(metrics[0].errorCount).toBe(1)
        expect(JSON.stringify(logger.addMetrics.mock.calls)).not.toContain('s3cr3t-token')
    })

    test('an array metrics answer is a failed read: n/a, and no webhook path is logged', async () => {
        const urls = ['https://gw.example.com']
        makeRequest.mockResolvedValue({data: [{webhooks: {'hooks.example.com': {urls: {'/services/T000/B000/arr4y-token': {count: 1}}}}}]})
        container.settingsManager = {gateways: {urls, configuredUrls: urls, challenge: 'c', ...keys}}
        await statisticsManager.__metricsWorker()
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual(['n/a'])
        expect(JSON.stringify(logger.addMetrics.mock.calls)).not.toContain('arr4y-token')
    })

    test('gateways are polled one at a time, so the two host lookups the node allows are enough for any number', async () => {
        //asked all at once, the third and later gateways named by a host were refused by the node's own lookup cap
        const urls = [1, 2, 3, 4].map(n => `https://gw${n}.example.com`)
        let inFlight = 0
        let peak = 0
        makeRequest.mockImplementation(async url => {
            peak = Math.max(peak, ++inFlight)
            await new Promise(resolve => setTimeout(resolve, 5))
            inFlight--
            if (url.startsWith(urls[1]))
                throw new Error('gateway down')
            return {data: {from: url}}
        })
        container.settingsManager = {gateways: {urls, gatewayValidationKey: 'k'}}
        await statisticsManager.__metricsWorker()
        expect(peak).toBe(1)
        expect(makeRequest.mock.calls.map(([url]) => url)).toEqual(urls.map(url => `${url}/metrics`))
        const [{gatewaysCount, metrics}] = logger.addMetrics.mock.calls[0]
        expect(gatewaysCount).toBe(4)
        //one failure costs that gateway's entry only
        expect(metrics).toEqual([{from: `${urls[0]}/metrics`}, 'n/a', {from: `${urls[2]}/metrics`}, {from: `${urls[3]}/metrics`}])
    })

    test('the answering count is kept when the gateways are polled one at a time', async () => {
        const urls = [1, 2, 3].map(n => `https://gw${n}.example.com`)
        let inFlight = 0
        let peak = 0
        makeRequest.mockImplementation(async url => {
            peak = Math.max(peak, ++inFlight)
            await new Promise(resolve => setTimeout(resolve, 5))
            inFlight--
            if (url.startsWith(urls[1]))
                throw new Error('gateway down')
            return {data: {}}
        })
        container.settingsManager = {statistics: {connectionIssues: []}, gateways: {urls, configuredUrls: urls, gatewayValidationKey: 'k'}}
        await statisticsManager.__metricsWorker()
        expect(peak).toBe(1)
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 2, signedOnly: false})
    })

    test('a metrics round settles the modes before it polls', async () => {
        const urls = ['http://203.0.114.1:8080', 'http://203.0.114.2:8080']
        let settle
        gatewayModes.probeDue.mockImplementation(() => new Promise(resolve => {
            settle = resolve
        }))
        makeRequest.mockResolvedValue({data: {}})
        container.settingsManager = {gateways: {urls, configuredUrls: urls, challenge: 'c', ...keys}}

        const round = statisticsManager.__metricsWorker()
        for (let i = 0; i < 10; i++)
            await new Promise(resolve => setImmediate(resolve))
        //the round waits for the modes: nothing is requested while a gateway's mode may still change
        expect(gatewayModes.probeDue).toHaveBeenCalledTimes(1)
        expect(gatewayRequest).not.toHaveBeenCalled()

        settle()
        await round
        expect(gatewayRequest.mock.calls).toEqual(urls.map(url => [url, '/metrics']))
    })
})

describe('StatisticsManager reports data fetches and gateway numbers', () => {
    const settings = gateways => ({statistics: {connectionIssues: []}, gateways})

    beforeEach(() => {
        makeRequest.mockReset()
        fetchRecords.clear()
        statisticsManager.__gateways = null
    })

    afterEach(() => {
        clearTimeout(statisticsManager.__metricsTimeout)
        container.settingsManager = null
    })

    test('how many gateways are configured and how many answered the last metrics request', async () => {
        makeRequest.mockImplementation(url => (url.startsWith('https://gw1.') ? Promise.resolve({data: {}}) : Promise.reject(new Error('down'))))
        container.settingsManager = settings({
            urls: ['https://gw1.example.com', 'https://gw2.example.com'],
            configuredUrls: ['https://gw1.example.com', 'https://gw2.example.com', 'ftp://gw3.example.com'],
            gatewayValidationKey: 'k'
        })
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 1, signedOnly: false})
    })

    test('the signedOnly flag of the gateway list is reported with the numbers', async () => {
        makeRequest.mockResolvedValue({data: {}})
        container.settingsManager = settings({urls: ['https://gw1.example.com'], configuredUrls: ['https://gw1.example.com'], signedOnly: true, gatewayValidationKey: 'k'})
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 1, answering: 1, signedOnly: true})
    })

    test('the answering count counts gateways in both modes', async () => {
        const [oldGateway, newGateway, downGateway] = ['http://203.0.114.1:8080', 'http://203.0.114.2:8080', 'http://203.0.114.3:8080']
        gatewayModes.getMode.mockImplementation(url => (url === oldGateway ? 'key' : 'signed'))
        makeRequest.mockImplementation(url => (url.startsWith(downGateway) ? Promise.reject(new Error('down')) : Promise.resolve({data: {}})))
        const urls = [oldGateway, newGateway, downGateway]
        container.settingsManager = settings({urls, configuredUrls: urls, challenge: 'c', ...keys})

        await statisticsManager.__metricsWorker()

        //key 1 in the header to the gateway in key mode, a signature to the others
        expect(makeRequest.mock.calls).toEqual([
            [`${oldGateway}/metrics`, keyMetrics],
            [`${newGateway}/metrics`, signedMetrics],
            [`${downGateway}/metrics`, signedMetrics]
        ])
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 2, signedOnly: false})
    })

    test('a failure to settle the modes does not cost the round', async () => {
        const urls = ['http://203.0.114.1:8080', 'http://203.0.114.2:8080']
        gatewayModes.probeDue.mockRejectedValue(new Error('connector failed'))
        makeRequest.mockResolvedValue({data: {}})
        logger.warn.mockClear()
        logger.error.mockClear()
        container.settingsManager = settings({urls, configuredUrls: urls, challenge: 'c', ...keys})

        await statisticsManager.__metricsWorker()

        expect(logger.warn).toHaveBeenCalledWith({msg: 'Gateway modes could not be settled; the next metrics round tries again', err: 'connector failed'})
        expect(logger.error).not.toHaveBeenCalled()
        expect(gatewayRequest.mock.calls).toEqual(urls.map(url => [url, '/metrics']))
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 2, answering: 2, signedOnly: false})
    })

    test('a round in which every gateway request fails reports answering 0', async () => {
        makeRequest.mockRejectedValue(new Error('down'))
        container.settingsManager = settings({
            urls: ['https://gw1.example.com', 'https://gw2.example.com'],
            configuredUrls: ['https://gw1.example.com', 'https://gw2.example.com'],
            gatewayValidationKey: 'k'
        })
        await statisticsManager.__metricsWorker()
        expect(makeRequest).toHaveBeenCalledTimes(2)
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 2, answering: 0, signedOnly: false})
    })

    test('a round without settings leaves the earlier gateway numbers as they are', async () => {
        makeRequest.mockResolvedValue({data: {}})
        const earlier = settings({urls: ['https://gw1.example.com'], configuredUrls: ['https://gw1.example.com'], gatewayValidationKey: 'k'})
        container.settingsManager = earlier
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 1, answering: 1, signedOnly: false})
        container.settingsManager = null
        await statisticsManager.__metricsWorker()
        container.settingsManager = earlier
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 1, answering: 1, signedOnly: false})
        expect(makeRequest).toHaveBeenCalledTimes(1) //the round without settings requested nothing
    })

    test('no gateways configured is zero of zero, and the numbers are null until a round has seen the settings', async () => {
        await statisticsManager.__metricsWorker()
        container.settingsManager = settings({urls: null, configuredUrls: []})
        expect(statisticsManager.getStatistics().dataFetch.gateways).toBeNull()
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 0, answering: 0, signedOnly: false})
    })

    test('the fetch records go out with every answer', () => {
        container.settingsManager = settings({urls: null, configuredUrls: []})
        fetchRecords.add({source: 'exchanges', baseAsset: {code: 'USD'}}, 60_000, 'ok', 6000)
        fetchRecords.add({source: 'exchanges', baseAsset: {code: 'USD'}}, 120_000, 'skipped')
        const expected = [{
            source: 'exchanges',
            baseAsset: 'USD',
            records: [{timestamp: 60_000, outcome: 'ok', duration: 6000}, {timestamp: 120_000, outcome: 'skipped'}]
        }]
        expect(statisticsManager.getStatistics().dataFetch.fetches).toEqual(expected)
        expect(JSON.parse(JSON.stringify(statisticsManager.getStatistics())).dataFetch).toEqual({fetches: expected, gateways: null})
    })

    test('the fetch records are written by the trades manager and read by the statistics, and by nothing else', () => {
        const src = path.resolve(__dirname, '../../src')
        //a path to the store in any quotes, with or without the .js suffix
        const namesStore = /fetch-records(?:\.js)?['"`]/
        for (const form of ['require(\'./fetch-records\')', 'require("./fetch-records")', 'require(\'./prices/fetch-records.js\')', 'require(`${dir}/fetch-records`)'])
            expect(namesStore.test(form)).toBe(true)
        const users = fs.readdirSync(src, {recursive: true})
            .map(file => file.split(path.sep).join('/'))
            .filter(file => file.endsWith('.js') && namesStore.test(fs.readFileSync(path.join(src, file), 'utf8')))
            .sort()
        expect(users).toEqual(['domain/prices/trades-manager.js', 'domain/statistics-manager.js'])
    })
})

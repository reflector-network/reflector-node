/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))

const fs = require('fs')
const path = require('path')
const logger = require('../../src/logger')
const container = require('../../src/domain/container')
const {makeRequest} = require('../../src/utils/requests-helper')
const fetchRecords = require('../../src/domain/prices/fetch-records')
const statisticsManager = require('../../src/domain/statistics-manager')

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
        container.settingsManager = {gateways: {urls: null, configuredUrls: [], challenge: 'c', gatewayValidationKey: 'k'}}
        await statisticsManager.__metricsWorker()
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
        container.settingsManager = {gateways: {urls: ['https://gw.example.com:8443/t0ken-path'], gatewayValidationKey: 'k'}}
        await statisticsManager.__metricsWorker()
        expect(makeRequest).toHaveBeenCalledTimes(1)
        expect(makeRequest.mock.calls[0]).toEqual(['https://gw.example.com:8443/t0ken-path/metrics', {
            headers: {'x-gateway-validation': 'k'},
            timeout: 5000,
            validateSsrf: true
        }])
        expect(logger.warn).toHaveBeenCalledWith({msg: 'Failed to send metrics data', host: 'gw.example.com:8443', err: 'Host resolves to a private address'})
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('t0ken-path')
        expect(logger.addMetrics.mock.calls[0][0].gatewaysCount).toBe(1)
        expect(logger.addMetrics.mock.calls[0][0].metrics).toEqual(['n/a'])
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
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 2})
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
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 3, answering: 1})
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
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 2, answering: 0})
    })

    test('a round without settings leaves the earlier gateway numbers as they are', async () => {
        makeRequest.mockResolvedValue({data: {}})
        const earlier = settings({urls: ['https://gw1.example.com'], configuredUrls: ['https://gw1.example.com'], gatewayValidationKey: 'k'})
        container.settingsManager = earlier
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 1, answering: 1})
        container.settingsManager = null
        await statisticsManager.__metricsWorker()
        container.settingsManager = earlier
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 1, answering: 1})
        expect(makeRequest).toHaveBeenCalledTimes(1) //the round without settings requested nothing
    })

    test('no gateways configured is zero of zero, and the numbers are null until a round has seen the settings', async () => {
        await statisticsManager.__metricsWorker()
        container.settingsManager = settings({urls: null, configuredUrls: []})
        expect(statisticsManager.getStatistics().dataFetch.gateways).toBeNull()
        await statisticsManager.__metricsWorker()
        expect(statisticsManager.getStatistics().dataFetch.gateways).toEqual({configured: 0, answering: 0})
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

/*eslint-disable no-undef */
jest.mock('../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../src/domain/data-sources-manager', () => ({setGateways: jest.fn()}))
jest.mock('../../src/utils/requests-helper', () => ({
    ...jest.requireActual('../../src/utils/requests-helper'),
    makeRequest: jest.fn()
}))
//dns is stubbed, so no name leaves the machine: only the test that runs the real request resolves one
let mockLookup = null
jest.mock('dns', () => {
    const actual = jest.requireActual('dns')
    return {...actual, promises: {...actual.promises, lookup: (...args) => mockLookup(...args)}}
})

const logger = require('../../src/logger')
const container = require('../../src/domain/container')
const dataSourceManager = require('../../src/domain/data-sources-manager')
const {makeRequest} = require('../../src/utils/requests-helper')
const gatewayModes = require('../../src/domain/gateway-modes')

const gw8080 = 'http://203.0.114.1:8080'
const gw8081 = 'http://203.0.114.1:8081'
const gw9090 = 'http://203.0.114.2:9090'
const gw3 = 'http://203.0.114.3:8080'
//a gateway named by a host name, which can resolve to a private address
const gwNamed = 'http://gw.example.com:8080'

const refusal = status => Object.assign(new Error('unverified'), {gatewayStatus: status, safeMessage: 'Gateway refused the signed request'})
const plain407 = () => Object.assign(new Error('407'), {response: {status: 407}})
const noAnswer = () => Object.assign(new Error('timeout'), {safeMessage: 'Request timed out'})
const signedError = status => Object.assign(new Error(String(status)), {response: {status}})
//what the node's own address rule throws before anything is sent (ssrf-validator.js)
const privateRefusal = () => Object.assign(new Error('SSRF blocked: gw.example.com resolved to private IP 10.0.0.7'), {safeMessage: 'Host resolves to a private address'})
const verified = () => ({status: 200, data: {version: '1.2.0'}})
const keyAccepted = (version = '1.0.7') => () => ({status: 200, data: {version}})

const modeMessage = 'Gateway mode'
const outdatedMessage = 'Gateway is outdated: create it again with the current script of the admin dashboard'
const refusesBothMessage = 'Gateway refuses both keys: wrong key, clock more than 2 minutes off, or not a gateway. A gateway started with the old key has to be created again with the current script of the admin dashboard'
const privateAddressMessage = 'Gateway is at a private address: the node cannot ask it, so it gets the key and serves exchange requests only'
const settleFailedMessage = 'Gateway modes could not be settled; the next metrics round tries again'

/**
 * Lets every answer that is ready be taken: the mocked requests answer at once, so a few turns are enough
 * @returns {Promise<void>}
 */
async function flush() {
    for (let i = 0; i < 10; i++)
        await new Promise(resolve => setImmediate(resolve))
}

//what a probe sends: signed over the root path with key 2, or with key 1 in the header
const signedOptions = {timeout: 5000, validateSsrf: true, gatewaySignature: {key: 'key-2', target: '/'}}
const keyOptions = {timeout: 5000, validateSsrf: true, headers: {'x-gateway-validation': 'key-1'}}
const signedProbe = url => [url + '/', signedOptions]
const keyProbe = url => [url + '/', keyOptions]

//how each gateway answers, by the url requested and by whether the request is signed
const answers = new Map()

/**
 * Sets how a gateway answers a probe
 * @param {string} url - gateway url
 * @param {Object} byKind - what each kind of request gets: a function that returns the response, a promise of it, or an
 * Error to reject with; a kind left out gets no answer
 * @param {Function} [byKind.signed] - the answer to a signed request
 * @param {Function} [byKind.key] - the answer to a request with key 1
 */
function answer(url, byKind) {
    answers.set(url + '/', byKind)
}

let challengeCount = 0

/**
 * Installs a gateway list the way the settings manager does
 * @param {string[]|null} urls - usable gateway urls
 * @param {string} [challenge] - gateway challenge; a new one by default, which forgets every mode
 * @param {boolean} [signedOnly] - whether the list asks for signed requests only
 * @returns {object} the installed gateways object
 */
function install(urls, challenge = `challenge-${++challengeCount}`, signedOnly = false) {
    const gateways = {urls, configuredUrls: urls || [], challenge, signedOnly, gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'}
    container.settingsManager = {gateways}
    gatewayModes.setGateways(gateways)
    return gateways
}

/**
 * @param {string} url - gateway url
 * @returns {Array[]} the makeRequest calls of the probes of this gateway
 */
function callsTo(url) {
    return makeRequest.mock.calls.filter(([requested]) => requested === url + '/')
}

/**
 * @param {string} level - logger method
 * @param {string} msg - log message
 * @returns {object[]} the entries written at this level with this message
 */
function logged(level, msg) {
    return logger[level].mock.calls.map(([entry]) => entry).filter(entry => entry?.msg === msg)
}

beforeEach(() => {
    answers.clear()
    makeRequest.mockReset()
    makeRequest.mockImplementation((url, options) => {
        const answerOf = answers.get(url)?.[options.gatewaySignature ? 'signed' : 'key']
        const result = answerOf ? answerOf() : noAnswer()
        if (result instanceof Error)
            return Promise.reject(result)
        return Promise.resolve(result)
    })
    dataSourceManager.setGateways.mockReset()
    logger.info.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()
    mockLookup = () => Promise.reject(new Error('no host is resolved in this test'))
})

describe('gateway modes', () => {
    test('a gateway nobody has asked yet is in signed mode', () => {
        install([gw8080])

        expect(gatewayModes.getMode('http://203.0.114.1:8080')).toBe('signed')
        //a url outside the list is in signed mode too
        expect(gatewayModes.getMode('http://203.0.114.9:7000')).toBe('signed')
        expect(gatewayModes.getSignedUrls()).toEqual([gw8080])
        expect(makeRequest).not.toHaveBeenCalled()
    })

    test('a verified answer keeps signed mode and no key is sent', async () => {
        answer(gw8080, {signed: verified, key: keyAccepted()})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([{msg: modeMessage, host: '203.0.114.1:8080', mode: 'signed'}])
    })

    test('a 407 to the signed request, then key 1 accepted: key mode', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        install([gw8080, gw8081])

        await gatewayModes.probeDue()

        expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(logged('info', modeMessage)).toContainEqual({msg: modeMessage, host: '203.0.114.1:8080', mode: 'key'})
        expect(gatewayModes.getSignedUrls()).toEqual([gw8081])
    })

    test('an unsigned 200 to the signed request, then key 1 accepted: key mode', async () => {
        answer(gw8080, {signed: () => refusal(200), key: () => ({data: {version: '1.0.7'}})})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.getSignedUrls()).toEqual([])
    })

    test('no answer to the signed request: nothing changes and key 1 is not sent', async () => {
        answer(gw8080, {signed: noAnswer, key: keyAccepted()})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([])
    })

    test('a signed error answer: nothing changes and key 1 is not sent', async () => {
        answer(gw8080, {signed: () => signedError(503), key: keyAccepted()})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([])
    })

    test('both keys refused: signed mode stays, one warning for two probes', async () => {
        answer(gw8080, {signed: () => refusal(407), key: plain407})
        install([gw8080])

        await gatewayModes.probeDue()
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080), signedProbe(gw8080), keyProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([])
        expect(logged('warn', refusesBothMessage)).toEqual([
            {msg: refusesBothMessage, host: '203.0.114.1:8080', reason: 'Gateway refused the signed request'}
        ])

        //once it takes key 1 it is out of that state, and getting into it again is warned about again
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        answer(gw8080, {signed: () => refusal(407), key: plain407})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()

        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(logged('warn', refusesBothMessage)).toHaveLength(2)
    })

    test('a gateway that proved key 2 is never sent key 1', async () => {
        answer(gw8080, {signed: verified, key: keyAccepted()})
        install([gw8080])
        await gatewayModes.probeDue()

        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        answer(gw8080, {signed: () => refusal(200), key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()

        //one call per probe, every one signed and none with a header
        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), signedProbe(gw8080), signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('warn', refusesBothMessage)).toEqual([])
    })

    test('a verified answer to a request of the node is proof too', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        install([gw8080])

        gatewayModes.noteProof(gw8080)
        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([{msg: modeMessage, host: '203.0.114.1:8080', mode: 'signed'}])
    })

    test('a key-mode gateway that was noted is asked again, signed first', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        install([gw8080])
        await gatewayModes.probeDue()
        expect(gatewayModes.getMode(gw8080)).toBe('key')

        //nothing is due until it is noted
        makeRequest.mockClear()
        await gatewayModes.probeDue()
        expect(makeRequest).not.toHaveBeenCalled()

        answer(gw8080, {signed: verified, key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([
            {msg: modeMessage, host: '203.0.114.1:8080', mode: 'key'},
            {msg: modeMessage, host: '203.0.114.1:8080', mode: 'signed'}
        ])
    })

    test('a key-mode gateway is asked again after 60 minutes, not before', async () => {
        jest.useFakeTimers()
        try {
            answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
            answer(gw8081, {signed: verified})
            install([gw8080, gw8081])
            await gatewayModes.probeDue()
            expect(gatewayModes.getMode(gw8080)).toBe('key')
            makeRequest.mockClear()

            jest.advanceTimersByTime(59 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(makeRequest).not.toHaveBeenCalled()

            jest.advanceTimersByTime(2 * 60 * 1000)
            await gatewayModes.probeDue()
            //signed first; a gateway in signed mode is not asked on the hour
            expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
            expect(callsTo(gw8081)).toEqual([])
        } finally {
            jest.useRealTimers()
        }
    })

    test('the same challenge keeps the modes of gateways that stay; another challenge forgets them', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw9090, {signed: verified, key: keyAccepted()})
        install([gw8080, gw8081, gw9090], 'kept')
        await gatewayModes.probeDue()
        expect([gw8080, gw8081, gw9090].map(url => gatewayModes.getMode(url))).toEqual(['key', 'key', 'signed'])

        //gw8081 leaves the list under the same challenge
        install([gw8080, gw9090], 'kept')
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.getSignedUrls()).toEqual([gw9090])

        //every url of the new list is probed, and the one that proved key 2 keeps its proof
        answer(gw9090, {signed: () => refusal(407), key: keyAccepted()})
        makeRequest.mockClear()
        await gatewayModes.probeDue()
        expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
        expect(callsTo(gw9090)).toStrictEqual([signedProbe(gw9090)])

        //gw8081 comes back forgotten
        install([gw8080, gw8081, gw9090], 'kept')
        expect([gw8080, gw8081, gw9090].map(url => gatewayModes.getMode(url))).toEqual(['key', 'signed', 'signed'])

        //another challenge forgets every mode and every proof
        install([gw8080, gw8081, gw9090], 'other')
        expect(gatewayModes.getSignedUrls()).toEqual([gw8080, gw8081, gw9090])
        makeRequest.mockClear()
        await gatewayModes.probe(gw9090)
        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw9090), keyProbe(gw9090)])
        expect(gatewayModes.getMode(gw9090)).toBe('key')
    })

    test('a probe that ends after the challenge changed records nothing', async () => {
        //a verified answer that arrives late is not a proof for the new challenge
        let settle
        answer(gw8080, {signed: () => new Promise(resolve => {
            settle = resolve
        })})
        install([gw8080])
        const round = gatewayModes.probeDue()
        expect(makeRequest).toHaveBeenCalledTimes(1)
        install([gw8080])
        settle(verified())
        await round

        expect(logged('info', modeMessage)).toEqual([])
        expect(dataSourceManager.setGateways).not.toHaveBeenCalled()
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        makeRequest.mockClear()
        await gatewayModes.probeDue()
        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])

        //a late refusal does not lead to key 1
        let reject
        answer(gw8080, {signed: () => new Promise((resolve, fail) => {
            reject = fail
        }), key: keyAccepted()})
        install([gw8080])
        makeRequest.mockClear()
        logger.info.mockClear()
        const second = gatewayModes.probeDue()
        install([gw8080])
        reject(refusal(407))
        await second

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('info', modeMessage)).toEqual([])
    })

    test('a verified answer that arrives after a list change under the same challenge is proof', async () => {
        //the first signed probe is in flight when the list changes and the gateway stays in it
        let settle
        answer(gw8080, {signed: () => new Promise(resolve => {
            settle = resolve
        }), key: keyAccepted()})
        install([gw8080], 'unchanged')
        const round = gatewayModes.probeDue()
        install([gw8080, gw8081], 'unchanged')
        settle(verified())
        await round

        //the next probes are refused, signed and unsigned: the gateway holds key 2 all the same
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        makeRequest.mockClear()
        await gatewayModes.probeDue()
        answer(gw8080, {signed: () => refusal(200), key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()

        expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), signedProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
    })

    test('two gateways on one host have a mode each', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified, key: keyAccepted()})
        install([gw8080, gw8081])

        await gatewayModes.probeDue()

        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.getMode(gw8081)).toBe('signed')
        expect(gatewayModes.getSignedUrls()).toEqual([gw8081])
        expect(logged('info', modeMessage)).toEqual([
            {msg: modeMessage, host: '203.0.114.1:8080', mode: 'key'},
            {msg: modeMessage, host: '203.0.114.1:8081', mode: 'signed'}
        ])
    })

    test('an old gateway is warned about with its version', async () => {
        answer(gw8080, {signed: () => refusal(200), key: keyAccepted('1.0.7')})
        answer(gw8081, {signed: () => refusal(200), key: keyAccepted('1.2.0')})
        answer(gw9090, {signed: () => refusal(200), key: keyAccepted(17)})
        answer(gw3, {signed: () => refusal(200), key: keyAccepted('x'.repeat(40))})
        install([gw8080, gw8081, gw9090, gw3])

        await gatewayModes.probeDue()

        expect(logged('warn', outdatedMessage)).toEqual([
            {msg: outdatedMessage, host: '203.0.114.1:8080', version: '1.0.7', required: '1.2.0'},
            {msg: outdatedMessage, host: '203.0.114.2:9090', version: 'unknown', required: '1.2.0'},
            {msg: outdatedMessage, host: '203.0.114.3:8080', version: 'x'.repeat(32), required: '1.2.0'}
        ])

        //each probe that ends in key mode with an old version warns again
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        expect(logged('warn', outdatedMessage)).toHaveLength(4)
        expect(logged('warn', outdatedMessage)[3]).toEqual({msg: outdatedMessage, host: '203.0.114.1:8080', version: '1.0.7', required: '1.2.0'})
    })

    test('a gateway that signs its answers and reports a version below 1.2.0 takes no batches', async () => {
        answer(gw8080, {signed: () => ({status: 200, data: {version: '1.0.7'}})})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(gatewayModes.takesBatches(gw8080)).toBe(false)
        expect(logged('warn', outdatedMessage)).toEqual([
            {msg: outdatedMessage, host: '203.0.114.1:8080', version: '1.0.7', required: '1.2.0'}
        ])
        //the same version again adds no warning
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        expect(logged('warn', outdatedMessage)).toHaveLength(1)
        //a changed version below the minimum is warned about again
        answer(gw8080, {signed: () => ({status: 200, data: {version: '1.0.99'}})})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        expect(logged('warn', outdatedMessage)).toHaveLength(2)
        expect(logged('warn', outdatedMessage)[1].version).toBe('1.0.99')
    })

    test('version 1.2.0 takes batches', async () => {
        answer(gw8080, {signed: verified})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(gatewayModes.takesBatches(gw8080)).toBe(true)
        expect(logged('warn', outdatedMessage)).toEqual([])
    })

    test('a signed answer with no version takes batches, and one with version abc does not', async () => {
        answer(gw8080, {signed: () => ({status: 200, data: {}})})
        answer(gw8081, {signed: () => ({status: 200, data: {version: 'abc'}})})
        install([gw8080, gw8081])

        await gatewayModes.probeDue()

        expect(gatewayModes.takesBatches(gw8080)).toBe(true)
        expect(gatewayModes.takesBatches(gw8081)).toBe(false)
        expect(logged('warn', outdatedMessage)).toHaveLength(1)
        expect(logged('warn', outdatedMessage)[0]).toMatchObject({host: '203.0.114.1:8081', version: 'abc'})
        //price requests go on
        expect(gatewayModes.getSignedUrls()).toContain(gw8081)
    })

    test('a gateway in key mode takes batches, and so does a url nothing is known about', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted('1.0.7')})
        install([gw8080])

        await gatewayModes.probeDue()

        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.takesBatches(gw8080)).toBe(true)
        expect(gatewayModes.takesBatches('http://203.0.114.9:1')).toBe(true)
    })

    test('a gateway that takes no batches is asked again on the hour, so one created again at the same address is found', async () => {
        jest.useFakeTimers()
        try {
            answer(gw8080, {signed: () => ({status: 200, data: {version: '1.0.7'}})})
            install([gw8080])
            await gatewayModes.probeDue()
            expect(gatewayModes.takesBatches(gw8080)).toBe(false)
            expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080)])

            //before the hour nothing is sent to it
            jest.advanceTimersByTime(59 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080)])
            expect(gatewayModes.takesBatches(gw8080)).toBe(false)

            //created again with the current script
            answer(gw8080, {signed: verified})
            jest.advanceTimersByTime(2 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), signedProbe(gw8080)])
            expect(gatewayModes.takesBatches(gw8080)).toBe(true)
        } finally {
            jest.useRealTimers()
        }
    })

    test('the connector is told when the signed set changes, and only then', async () => {
        answer(gw8080, {signed: noAnswer})
        answer(gw8081, {signed: verified})
        const gateways = install([gw8080, gw8081])
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways).not.toHaveBeenCalled()

        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        gatewayModes.noteRefusal(gw8080)
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8081]]])
        expect(dataSourceManager.setGateways.mock.calls[0][0]).toBe(gateways)

        //the same outcome again changes nothing
        gatewayModes.noteRefusal(gw8080)
        gatewayModes.noteRefusal(gw8081)
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways).toHaveBeenCalledTimes(1)
    })

    test('a connector that failed to take the signed set is told again in the next round', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        const gateways = install([gw8080, gw8081])
        dataSourceManager.setGateways.mockImplementation(() => {
            throw new Error('connector failed')
        })

        //told after the probe that changed the set, and again at the end of the round, which fails with it; the
        //failure does not stop the round from asking the next gateway
        await expect(gatewayModes.probeDue()).rejects.toThrow('connector failed')
        expect(callsTo(gw8081)).toStrictEqual([signedProbe(gw8081)])
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8081]], [gateways, [gw8081]], [gateways, [gw8081]]])
        //nothing is due any more; only the connector is behind
        dataSourceManager.setGateways.mockReset()
        makeRequest.mockClear()
        await gatewayModes.probeDue()

        expect(makeRequest).not.toHaveBeenCalled()
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8081]]])
        //once it took the set, a round with the same outcome does not tell it again
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways).toHaveBeenCalledTimes(1)
    })

    test('without a settings manager or its gateways object a round sends nothing and tells the connector nothing', async () => {
        //a round that probed would move this gateway to key mode and so change the signed set
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        for (const settingsManager of [undefined, {gateways: undefined}]) {
            install([gw8080])
            container.settingsManager = settingsManager
            makeRequest.mockClear()

            await expect(gatewayModes.probeDue()).resolves.toBeUndefined()

            expect(makeRequest).not.toHaveBeenCalled()
            expect(dataSourceManager.setGateways).not.toHaveBeenCalled()
            expect(gatewayModes.getMode(gw8080)).toBe('signed')
        }
    })

    test('key 2 is in no header of any call', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified, key: keyAccepted()})
        answer(gw9090, {signed: () => refusal(200), key: plain407})
        install([gw8080, gw8081, gw9090])
        await gatewayModes.probeDue()
        gatewayModes.noteRefusal(gw8080)
        gatewayModes.noteRefusal(gw9090)
        await gatewayModes.probeDue()

        //key 1 went out in headers, so the headers were there to be read
        expect(makeRequest.mock.calls.filter(([, options]) => options.headers?.['x-gateway-validation'] === 'key-1')).toHaveLength(4)
        for (const [url, options] of makeRequest.mock.calls) {
            expect(url).not.toContain('key-2')
            expect(JSON.stringify(options.headers || {})).not.toContain('key-2')
        }
        //nor in a log line
        const logs = ['trace', 'debug', 'info', 'warn', 'error'].map(level => logger[level].mock.calls)
        expect(JSON.stringify(logs)).not.toContain('key-2')
    })

    test('a key-1 step that gets no answer or a 500 changes nothing', async () => {
        const serverError = () => Object.assign(new Error('Request failed with status code 500'), {response: {status: 500}})
        for (const keyAnswer of [noAnswer, serverError]) {
            answer(gw8080, {signed: () => refusal(407), key: keyAnswer})
            install([gw8080])
            makeRequest.mockClear()

            await gatewayModes.probeDue()

            //no request after the key-1 step, no mode, no log line
            expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
            expect(gatewayModes.getMode(gw8080)).toBe('signed')
        }
        for (const level of ['info', 'warn', 'error'])
            expect(logger[level]).not.toHaveBeenCalled()
        expect(dataSourceManager.setGateways).not.toHaveBeenCalled()
    })
})

describe('a gateway the node may not ask for its address', () => {
    test('gets the key, with one warning, and is asked again on the hour', async () => {
        jest.useFakeTimers()
        try {
            answer(gwNamed, {signed: privateRefusal, key: privateRefusal})
            answer(gw8081, {signed: verified})
            const gateways = install([gwNamed, gw8081])

            await gatewayModes.probeDue()

            //nothing reached it, and key 1 is not tried: the node's own requests to it are refused before they are sent
            expect(callsTo(gwNamed)).toStrictEqual([signedProbe(gwNamed)])
            expect(gatewayModes.getMode(gwNamed)).toBe('key')
            //the connector sends it key 1, as a node before 0.14.0 did
            expect(gatewayModes.getSignedUrls()).toEqual([gw8081])
            expect(dataSourceManager.setGateways).toHaveBeenLastCalledWith(gateways, [gw8081])
            expect(logged('warn', privateAddressMessage)).toEqual([{msg: privateAddressMessage, host: 'gw.example.com:8080'}])
            expect(logged('warn', outdatedMessage)).toEqual([])
            expect(logged('warn', refusesBothMessage)).toEqual([])

            //asked again on the hour, like any gateway in key mode; still at a private address, it is not warned about again
            jest.advanceTimersByTime(61 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(callsTo(gwNamed)).toStrictEqual([signedProbe(gwNamed), signedProbe(gwNamed)])
            expect(gatewayModes.getMode(gwNamed)).toBe('key')
            expect(logged('warn', privateAddressMessage)).toHaveLength(1)

            //at a public address it is asked like any other gateway. It has proved nothing, so an old gateway that
            //refuses the signed request is sent key 1 and warned about as outdated
            answer(gwNamed, {signed: () => refusal(407), key: keyAccepted()})
            jest.advanceTimersByTime(61 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(callsTo(gwNamed).slice(2)).toStrictEqual([signedProbe(gwNamed), keyProbe(gwNamed)])
            expect(gatewayModes.getMode(gwNamed)).toBe('key')
            expect(logged('warn', outdatedMessage)).toEqual([{msg: outdatedMessage, host: 'gw.example.com:8080', version: '1.0.7', required: '1.2.0'}])

            //back at a private address, it is warned about once more
            answer(gwNamed, {signed: privateRefusal})
            jest.advanceTimersByTime(61 * 60 * 1000)
            await gatewayModes.probeDue()
            expect(logged('warn', privateAddressMessage)).toHaveLength(2)
        } finally {
            jest.useRealTimers()
        }
    })

    test('a new gateway that becomes reachable at a public address is found on the hour', async () => {
        jest.useFakeTimers()
        try {
            answer(gwNamed, {signed: privateRefusal})
            const gateways = install([gwNamed])
            await gatewayModes.probeDue()
            expect(gatewayModes.getMode(gwNamed)).toBe('key')

            answer(gwNamed, {signed: verified, key: keyAccepted()})
            jest.advanceTimersByTime(61 * 60 * 1000)
            await gatewayModes.probeDue()

            expect(callsTo(gwNamed)).toStrictEqual([signedProbe(gwNamed), signedProbe(gwNamed)])
            expect(gatewayModes.getMode(gwNamed)).toBe('signed')
            expect(dataSourceManager.setGateways).toHaveBeenLastCalledWith(gateways, [gwNamed])
        } finally {
            jest.useRealTimers()
        }
    })

    test('the refusal of a real request is told apart before anything is sent', async () => {
        //the request of the node itself, up to the connection, which it never reaches
        makeRequest.mockImplementation(jest.requireActual('../../src/utils/requests-helper').makeRequest)
        mockLookup = jest.fn(() => Promise.resolve({address: '10.0.0.7', family: 4}))
        install([gwNamed])

        await gatewayModes.probeDue()

        expect(mockLookup.mock.calls).toEqual([['gw.example.com', {family: 0}]])
        expect(makeRequest).toHaveBeenCalledTimes(1)
        expect(gatewayModes.getMode(gwNamed)).toBe('key')
        expect(logged('warn', privateAddressMessage)).toEqual([{msg: privateAddressMessage, host: 'gw.example.com:8080'}])
    })

    test('a timeout, a refused connection or a refused host lookup is not that refusal: nothing changes', async () => {
        const failures = [
            noAnswer,
            () => Object.assign(new Error('connect ECONNREFUSED 203.0.114.1:8080'), {code: 'ECONNREFUSED'}),
            () => Object.assign(new Error('Host lookup refused: too many lookups in flight'), {safeMessage: 'Too many host lookups in progress'})
        ]
        for (const failure of failures) {
            answer(gw8080, {signed: failure, key: keyAccepted()})
            install([gw8080])
            makeRequest.mockClear()

            await gatewayModes.probeDue()

            expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
            expect(gatewayModes.getMode(gw8080)).toBe('signed')
        }
        expect(logger.warn).not.toHaveBeenCalled()
        expect(logger.info).not.toHaveBeenCalled()
        expect(dataSourceManager.setGateways).not.toHaveBeenCalled()
    })

    test('a gateway that proved key 2 stays in signed mode when its address turns private', async () => {
        answer(gwNamed, {signed: verified})
        install([gwNamed], 'proved')
        await gatewayModes.probeDue()

        //the list is applied again under the same challenge, so the gateway is asked again
        answer(gwNamed, {signed: privateRefusal, key: keyAccepted()})
        install([gwNamed], 'proved')
        await gatewayModes.probeDue()

        expect(callsTo(gwNamed)).toStrictEqual([signedProbe(gwNamed), signedProbe(gwNamed)])
        expect(gatewayModes.getMode(gwNamed)).toBe('signed')
        expect(logged('warn', privateAddressMessage)).toEqual([])
    })
})

describe('a refusal is settled at once', () => {
    test('a refusal starts a probe of that gateway at once, one at a time', async () => {
        //at start the gateway did not answer, so the node knows nothing about it
        answer(gw8080, {signed: noAnswer})
        const gateways = install([gw8080])
        await gatewayModes.probeDue()
        expect(gatewayModes.getMode(gw8080)).toBe('signed')

        //it is back as an old gateway and refuses a request of the node
        let reject
        answer(gw8080, {signed: () => new Promise((resolve, fail) => {
            reject = fail
        }), key: keyAccepted()})
        makeRequest.mockClear()
        gatewayModes.noteRefusal(gw8080)
        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        //a second refusal while that probe runs starts no other
        gatewayModes.noteRefusal(gw8080)
        expect(makeRequest).toHaveBeenCalledTimes(1)

        reject(refusal(407))
        await flush()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, []]])
    })

    test('a round waits for a probe that is running instead of starting another', async () => {
        answer(gw8080, {signed: noAnswer})
        install([gw8080])
        await gatewayModes.probeDue()

        let settle
        answer(gw8080, {signed: () => new Promise(resolve => {
            settle = resolve
        })})
        makeRequest.mockClear()
        gatewayModes.noteRefusal(gw8080)
        let roundEnded = false
        const round = gatewayModes.probeDue().then(() => {
            roundEnded = true
        })
        await flush()
        expect(roundEnded).toBe(false)

        settle(verified())
        await round
        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080)])
        expect(logged('info', modeMessage)).toEqual([{msg: modeMessage, host: '203.0.114.1:8080', mode: 'signed'}])
    })

    test('a settling that cannot hand the list to the connector is logged, and the next round tells it again', async () => {
        answer(gw8080, {signed: noAnswer})
        const gateways = install([gw8080])
        await gatewayModes.probeDue()

        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        dataSourceManager.setGateways.mockImplementationOnce(() => {
            throw new Error('connector failed')
        })
        gatewayModes.noteRefusal(gw8080)
        await flush()

        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(logged('warn', settleFailedMessage)).toEqual([{msg: settleFailedMessage, err: 'connector failed'}])
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, []], [gateways, []]])
    })
})

describe('the connector learns the signed set as soon as it changes', () => {
    test('an old gateway settled early in a round is handed over before a slow probe ends', async () => {
        let settle
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: () => new Promise(resolve => {
            settle = resolve
        })})
        const gateways = install([gw8080, gw8081])

        const round = gatewayModes.probeDue()
        await flush()

        //the second gateway's probe is still running
        expect(callsTo(gw8081)).toStrictEqual([signedProbe(gw8081)])
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8081]]])

        settle(verified())
        await round
        expect(dataSourceManager.setGateways).toHaveBeenCalledTimes(1)
    })

    test('a gateway in key mode that proves key 2 in a round gets signed price requests before the round ends', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        install([gw8080, gw8081], 'replaced')
        await gatewayModes.probeDue()
        expect(gatewayModes.getSignedUrls()).toEqual([gw8081])
        dataSourceManager.setGateways.mockClear()

        //the old gateway was replaced by a new one at the same address; the list is applied again under the same
        //challenge, and the probe of the next gateway is slow
        let settle
        answer(gw8080, {signed: verified})
        answer(gw8081, {signed: () => new Promise(resolve => {
            settle = resolve
        })})
        const gateways = install([gw8080, gw8081], 'replaced')
        const round = gatewayModes.probeDue()
        await flush()

        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8080, gw8081]]])

        settle(verified())
        await round
        expect(dataSourceManager.setGateways).toHaveBeenCalledTimes(1)
    })

    test('a proof noted for a gateway in key mode is handed over at once', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        const gateways = install([gw8080, gw8081])
        await gatewayModes.probeDue()
        dataSourceManager.setGateways.mockClear()

        //a verified answer to a signed request the node sent before the gateway was moved to key mode
        gatewayModes.noteProof(gw8080)

        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(dataSourceManager.setGateways.mock.calls).toEqual([[gateways, [gw8080, gw8081]]])
    })

    test('a proof that cannot be handed over does not fail the request that brought it', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        const gateways = install([gw8080])
        await gatewayModes.probeDue()
        dataSourceManager.setGateways.mockImplementationOnce(() => {
            throw new Error('connector failed')
        })

        expect(() => gatewayModes.noteProof(gw8080)).not.toThrow()

        expect(logged('warn', settleFailedMessage)).toEqual([{msg: settleFailedMessage, err: 'connector failed'}])
        //the next round tells it
        await gatewayModes.probeDue()
        expect(dataSourceManager.setGateways.mock.calls.slice(-1)).toEqual([[gateways, [gw8080]]])
    })
})

describe('a gateway list with signedOnly', () => {
    const refusesSignedMessage = 'Gateway refuses signed requests: wrong key, clock more than 2 minutes off, or not a gateway of 1.2.0 or later. The gateway list is marked as updated, so the node sends it no key. Create the gateway again with the current script of the admin dashboard'
    const privateAddressSignedOnlyWarning = 'Gateway is at a private address: the node cannot ask it. The gateway list is marked as updated, so it gets no key and no webhook batches'
    const sentKey = () => makeRequest.mock.calls.filter(([, options]) => options.headers?.['x-gateway-validation'] !== undefined)

    test('a refused signed probe is not followed by key 1', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        const challenge = 'signed-only-refused'
        install([gw8080], challenge, true)

        await gatewayModes.probeDue()
        install([gw8080], challenge, true)
        await gatewayModes.probeDue()

        expect(makeRequest.mock.calls).toStrictEqual([signedProbe(gw8080), signedProbe(gw8080)])
        expect(sentKey()).toEqual([])
        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(logged('warn', refusesSignedMessage)).toHaveLength(1)
        expect(gatewayModes.getIssues()).toEqual(['Gateway 203.0.114.1:8080 refuses signed requests'])
    })

    test('a verified answer clears the refusal', async () => {
        answer(gw8080, {signed: () => refusal(407)})
        const challenge = 'signed-only-cleared'
        install([gw8080], challenge, true)
        await gatewayModes.probeDue()
        expect(gatewayModes.getIssues()).toHaveLength(1)

        answer(gw8080, {signed: verified})
        install([gw8080], challenge, true)
        await gatewayModes.probeDue()

        expect(gatewayModes.getIssues()).toEqual([])
        //refused again, it is reported again
        answer(gw8080, {signed: () => refusal(407)})
        gatewayModes.noteRefusal(gw8080)
        await flush()
        expect(logged('warn', refusesSignedMessage)).toHaveLength(2)
    })

    test('a state in key mode is signed again when a list with signedOnly arrives', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        const challenge = 'signed-only-switch'
        install([gw8080], challenge, false)
        await gatewayModes.probeDue()
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.getSignedUrls()).toEqual([])

        install([gw8080], challenge, true)

        expect(gatewayModes.getMode(gw8080)).toBe('signed')
        expect(gatewayModes.getSignedUrls()).toEqual([gw8080])
        //the version read through key 1 is dropped with the key mode
        expect(gatewayModes.takesBatches(gw8080)).toBe(true)

        //a refused signed probe is sent and recorded, sends no key 1 and leaves the gateway taking batches
        makeRequest.mockClear()
        await gatewayModes.probeDue()
        expect(makeRequest.mock.calls).toEqual([signedProbe(gw8080)])
        expect(sentKey()).toEqual([])
        expect(gatewayModes.getIssues()).toEqual(['Gateway 203.0.114.1:8080 refuses signed requests'])
        expect(gatewayModes.takesBatches(gw8080)).toBe(true)

        //the gateway created again answers a signed request: the issue is gone
        answer(gw8080, {signed: verified})
        gatewayModes.noteProof(gw8080)
        expect(gatewayModes.getIssues()).toEqual([])
        expect(gatewayModes.takesBatches(gw8080)).toBe(true)
    })

    test('the forced switch to signed mode is logged', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        const challenge = 'signed-only-switch-log'
        install([gw8080], challenge, false)
        await gatewayModes.probeDue()
        logger.info.mockClear()

        install([gw8080], challenge, true)

        expect(logged('info', modeMessage)).toEqual([{msg: modeMessage, host: '203.0.114.1:8080', mode: 'signed'}])
    })

    test('getSignedUrls returns every url', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gw8081, {signed: verified})
        answer(gwNamed, {signed: privateRefusal})
        install([gw8080, gw8081, gwNamed], 'signed-only-all', true)

        await gatewayModes.probeDue()

        expect(gatewayModes.getSignedUrls()).toEqual([gw8080, gw8081, gwNamed])
    })

    test('a private address stays in signed mode and is reported', async () => {
        answer(gwNamed, {signed: privateRefusal, key: keyAccepted()})
        const challenge = 'signed-only-private'
        install([gwNamed], challenge, true)

        await gatewayModes.probeDue()
        install([gwNamed], challenge, true)
        await gatewayModes.probeDue()

        expect(gatewayModes.getMode(gwNamed)).toBe('signed')
        expect(sentKey()).toEqual([])
        expect(logged('warn', privateAddressSignedOnlyWarning)).toEqual([{msg: privateAddressSignedOnlyWarning, host: 'gw.example.com:8080'}])
        expect(gatewayModes.getIssues()).toEqual(['Gateway gw.example.com:8080 is at a private address and gets no webhook batches'])
    })

    test('a gateway that does not answer gets no key 1', async () => {
        answer(gw8080, {key: keyAccepted()})
        const challenge = 'signed-only-silent'
        install([gw8080], challenge, true)

        await gatewayModes.probeDue()
        install([gw8080], challenge, true)
        await gatewayModes.probeDue()

        expect(sentKey()).toEqual([])
        expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), signedProbe(gw8080)])
    })

    test('with the flag off getIssues is empty and the probe flow is as before', async () => {
        answer(gw8080, {signed: () => refusal(407), key: keyAccepted()})
        answer(gwNamed, {signed: privateRefusal})
        install([gw8080, gwNamed], 'signed-only-off', false)

        await gatewayModes.probeDue()

        expect(callsTo(gw8080)).toStrictEqual([signedProbe(gw8080), keyProbe(gw8080)])
        expect(gatewayModes.getMode(gw8080)).toBe('key')
        expect(gatewayModes.getMode(gwNamed)).toBe('key')
        expect(gatewayModes.getSignedUrls()).toEqual([])
        expect(gatewayModes.getIssues()).toEqual([])
        expect(logged('warn', refusesSignedMessage)).toEqual([])
    })

    test('the flag turned on for the same list warns once that the private address gets no key', async () => {
        answer(gwNamed, {signed: privateRefusal})
        install([gwNamed], 'signed-only-flag-on', false)
        await gatewayModes.probeDue()
        expect(logged('warn', privateAddressMessage)).toHaveLength(1)

        install([gwNamed], 'signed-only-flag-on', true)
        await gatewayModes.probeDue()

        expect(logged('warn', privateAddressSignedOnlyWarning)).toEqual([{msg: privateAddressSignedOnlyWarning, host: 'gw.example.com:8080'}])
        expect(gatewayModes.getMode(gwNamed)).toBe('signed')
        expect(sentKey()).toEqual([])
    })

    test('the flag turned off for the same list warns once that the private address gets the key', async () => {
        answer(gwNamed, {signed: privateRefusal})
        install([gwNamed], 'signed-only-flag-off', true)
        await gatewayModes.probeDue()
        expect(logged('warn', privateAddressSignedOnlyWarning)).toHaveLength(1)

        install([gwNamed], 'signed-only-flag-off', false)
        await gatewayModes.probeDue()

        expect(logged('warn', privateAddressMessage)).toEqual([{msg: privateAddressMessage, host: 'gw.example.com:8080'}])
        expect(gatewayModes.getMode(gwNamed)).toBe('key')
    })
})

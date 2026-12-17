/*eslint-disable no-undef */
jest.mock('../../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(() => Promise.resolve()), sendTo: jest.fn()}))
jest.mock('../../../src/domain/statistics-manager', () => ({
    setLastProcessedTimestamp: jest.fn(),
    setLastSubscriptionData: jest.fn(),
    setSubscriptionTriggerTimestamp: jest.fn()
}))
jest.mock('../../../src/domain/subscriptions/subscriptions-data-manager', () => ({
    addManager: jest.fn(() => ({})), //the processor is replaced in makeRunner; the manager is never read
    getManager: jest.fn(() => ({lastSyncData: null})),
    removeManager: jest.fn()
}))
//the real utils, so the real withDeadline runs; only the account read is under the test's control
jest.mock('../../../src/utils', () => ({...jest.requireActual('../../../src/utils'), getAccount: jest.fn()}))
jest.mock('@reflector/reflector-shared', () => ({
    ...jest.requireActual('@reflector/reflector-shared'),
    getContractState: jest.fn()
}))

const {getContractState} = require('@reflector/reflector-shared')
const {getAccount} = require('../../../src/utils')
const container = require('../../../src/domain/container')
const logger = require('../../../src/logger')
const SubscriptionsRunner = require('../../../src/domain/runners/subscriptions-runner')
const {dataNotHeldCode} = require('../../../src/domain/runners/runner-base')
const {roundSyncDelay} = require('../../../src/domain/sync-delays')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const ADMIN = 'GDCOZYKHZXOJANHK3ASICJYEFGYUBSEP3YQKEXXLAGV3BBPLOFLGBAZX'
const TICK = 1_700_000_100_000 //a whole minute
const SYNC = TICK + roundSyncDelay
const lackingWarning = 'This node lacks data of the round and does not sign it'
const runners = []

/**
 * @returns {Error} what price-manager throws when this node lacks data of the chosen set
 */
function lackingError() {
    return Object.assign(new Error('This node does not hold 1 samples of the chosen set'), {code: dataNotHeldCode, lacking: 1})
}

/**
 * @param {string} sequence - sequence number of the admin account
 * @returns {object} the admin account as getAccount gives it
 */
function account(sequence) {
    return {accountId: () => ADMIN, sequenceNumber: () => sequence, incrementSequenceNumber: jest.fn()}
}

/**
 * @param {jest.Mock} read - the round's data read; resolves the data or rejects
 * @returns {SubscriptionsRunner} a running runner whose processor hands the read to the runner's reader, as the real one
 * does, and whose builds are recorded and land at once
 */
function makeRunner(read) {
    const runner = new SubscriptionsRunner(CONTRACT_ID)
    runner.isRunning = true
    runner.__subscriptionsProcessor = {
        getSubscriptionActions: jest.fn(async (timestamp, bound, readData) => {
            const data = await readData(read)
            if (!data)
                return false
            //one subscription due for a charge and none for a notification: the round builds one charge
            return {events: [], charges: [1n], eventHexHashes: [], syncData: null, root: null, rootHex: null}
        })
    }
    runner.__buildAndSubmitTransaction = jest.fn(() => Promise.resolve({response: {createdAt: 1}, tx: {}}))
    runners.push(runner)
    return runner
}

/**
 * @param {SubscriptionsRunner} runner - runner under test
 * @returns {{outcome: any}} live view of how the worker call ends
 */
function startWorker(runner) {
    const view = {outcome: 'pending'}
    runner.__workerFn(TICK).then(v => {
        view.outcome = v
    }, e => {
        view.outcome = e.message
    })
    return view
}

/**
 * @param {number} time - the time to run the fake clock to
 * @returns {Promise<void>}
 */
async function runTo(time) {
    await jest.advanceTimersByTimeAsync(time - Date.now())
}

/**
 * @param {string} msg - log message
 * @returns {number} how many times the message was written at warn level
 */
function warnings(msg) {
    return logger.warn.mock.calls.filter(([entry]) => entry?.msg === msg).length
}

/**
 * @param {jest.Mock} read - a read made by readGiving
 * @returns {number[]} the times of its calls, in seconds after the tick
 */
function readTimes(read) {
    return read.times
}

beforeEach(() => {
    jest.useFakeTimers({now: SYNC})
    jest.clearAllMocks()
    container.settingsManager = {
        appConfig: {publicKey: ADMIN},
        getContractConfig: () => ({contractId: CONTRACT_ID, admin: ADMIN, fee: 100}),
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['http://rpc.invalid']})
    }
    //the round builds from sequence 100; the admin account stays there unless a test lands a transaction
    getAccount.mockReset()
    getAccount.mockResolvedValue(account('100'))
    getContractState.mockResolvedValue({isInitialized: true, lastSubscriptionsId: 1n})
})

afterEach(() => {
    for (const runner of runners.splice(0))
        runner.isRunning = false
    jest.clearAllTimers()
    jest.useRealTimers()
})

/**
 * @param {...any} results - what the reads give in turn: an Error rejects, anything else resolves
 * @returns {jest.Mock} a read that records the time of each call, in seconds after the tick
 */
function readGiving(...results) {
    const times = []
    const read = jest.fn(() => {
        times.push((Date.now() - TICK) / 1000)
        const result = results.length > 1 ? results.shift() : results[0]
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
    })
    read.times = times
    return read
}

describe('a subscriptions round whose data this node lacks reads it again at T + 45, 50 and 55 s', () => {
    test('the data is there at T + 45 s: the node builds then, after one warning', async () => {
        const read = readGiving(lackingError(), new Map())
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC + 25_000 - 1)
        expect(view.outcome).toBe('pending')
        expect(readTimes(read)).toEqual([20])
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()

        await runTo(SYNC + 25_000)
        expect(view.outcome).toBe(true)
        expect(readTimes(read)).toEqual([20, 45])
        //the charge, on the round's own envelope: the same transaction the other nodes built at T + 20 s
        expect(runner.__buildAndSubmitTransaction).toHaveBeenCalledTimes(1)
        expect(runner.__buildAndSubmitTransaction.mock.calls[0].slice(1, 4)).toEqual([expect.anything(), 100, TICK])
        expect(runner.__buildAndSubmitTransaction.mock.calls[0][1].sequenceNumber()).toBe('100')
        expect(warnings(lackingWarning)).toBe(1)
        expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({msg: 'Subscription data found on a later read', timestamp: TICK, readTime: SYNC + 25_000}))
    })

    test('the data never comes and the round is not on chain: three more reads, then the error, and nothing is built', async () => {
        const lacking = lackingError()
        const read = readGiving(lacking)
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC + 35_000 - 1)
        expect(view.outcome).toBe('pending')
        await runTo(SYNC + 35_000)

        expect(view.outcome).toBe(lacking.message)
        expect(readTimes(read)).toEqual([20, 45, 50, 55])
        //the account read of the round, then one look at the chain before each later read
        expect(getAccount).toHaveBeenCalledTimes(4)
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()
        //the first warning only; RunnerBase.worker writes the second one from the error thrown here
        expect(warnings(lackingWarning)).toBe(1)
    })

    test('a transaction of the round lands before T + 50 s: the node stops quietly and builds nothing', async () => {
        const read = readGiving(lackingError())
        const runner = makeRunner(read)
        getAccount
            .mockResolvedValueOnce(account('100')) //the round's own read
            .mockResolvedValueOnce(account('100')) //T + 45 s: not landed yet
            .mockResolvedValue(account('101')) //T + 50 s: the trigger of the round landed

        const view = startWorker(runner)
        await runTo(SYNC + 30_000)

        expect(view.outcome).toBe(false)
        expect(readTimes(read)).toEqual([20, 45])
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()
        expect(warnings(lackingWarning)).toBe(1)
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.debug).toHaveBeenCalledWith(expect.objectContaining({msg: 'A transaction of the round is on chain; this node does not read its data again'}))
        //no later look and no later read
        await runTo(SYNC + 40_000)
        expect(readTimes(read)).toEqual([20, 45])
        expect(getAccount).toHaveBeenCalledTimes(3)
    })

    test('the first read holds the data: no wait, no look at the chain', async () => {
        const read = readGiving(new Map())
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC)

        expect(view.outcome).toBe(true)
        expect(readTimes(read)).toEqual([20])
        expect(getAccount).toHaveBeenCalledTimes(1)
        expect(runner.__buildAndSubmitTransaction).toHaveBeenCalledTimes(1)
        expect(warnings(lackingWarning)).toBe(0)
    })

    test('a first read that ends after T + 55 s reads no more', async () => {
        const lacking = lackingError()
        //the first read ends at T + 57 s
        const read = jest.fn(() => new Promise((resolve, reject) => setTimeout(() => reject(lacking), 37_000)))
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC + 37_000)

        expect(view.outcome).toBe(lacking.message)
        expect(read).toHaveBeenCalledTimes(1)
        expect(getAccount).toHaveBeenCalledTimes(1)
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()
    })

    test('a look at the chain that fails counts as not landed: the node reads again', async () => {
        const read = readGiving(lackingError(), new Map())
        const runner = makeRunner(read)
        getAccount
            .mockResolvedValueOnce(account('100'))
            .mockRejectedValue(new Error('rpc down'))

        const view = startWorker(runner)
        await runTo(SYNC + 25_000)

        expect(view.outcome).toBe(true)
        expect(readTimes(read)).toEqual([20, 45])
        expect(runner.__buildAndSubmitTransaction).toHaveBeenCalledTimes(1)
    })

    test('a look at the chain that gives no answer counts as not landed after 5 s', async () => {
        const read = readGiving(lackingError(), new Map())
        const runner = makeRunner(read)
        getAccount
            .mockResolvedValueOnce(account('100'))
            .mockImplementation(() => new Promise(() => {}))

        const view = startWorker(runner)
        await runTo(SYNC + 30_000 - 1)
        expect(view.outcome).toBe('pending')
        await runTo(SYNC + 30_000)

        expect(view.outcome).toBe(true)
        expect(readTimes(read)).toEqual([20, 50])
    })

    test('a read that fails for another reason is not read again', async () => {
        const failure = new Error('something else')
        const read = readGiving(failure)
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC)

        expect(view.outcome).toBe(failure.message)
        expect(read).toHaveBeenCalledTimes(1)
        expect(warnings(lackingWarning)).toBe(0)
    })

    test('a runner stopped during the wait reads no more', async () => {
        const lacking = lackingError()
        const read = readGiving(lacking)
        const runner = makeRunner(read)

        const view = startWorker(runner)
        await runTo(SYNC + 10_000)
        runner.isRunning = false
        await runTo(SYNC + 25_000)

        expect(view.outcome).toBe(lacking.message)
        expect(read).toHaveBeenCalledTimes(1)
        expect(getAccount).toHaveBeenCalledTimes(1)
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()
    })
})

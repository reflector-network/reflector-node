/*eslint-disable no-undef, class-methods-use-this, require-await */
const {createHash} = require('crypto')
const {Keypair} = require('@stellar/stellar-sdk')
const {PendingTransactionBase, PendingTransactionType} = require('@reflector/reflector-shared')

const mockSubmit = jest.fn(async () => ({envelopeXdr: 'AAAA', status: 'SUCCESS'}))

jest.mock('../../../src/domain/container', () => ({settingsManager: null}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(), sendTo: jest.fn()}))
jest.mock('../../../src/domain/statistics-manager', () => ({
    setLastProcessedTimestamp: jest.fn(),
    incSubmittedTransactions: jest.fn(),
    setProcessedTx: jest.fn()
}))
jest.mock('../../../src/utils', () => ({
    submitTransaction: (...args) => mockSubmit(...args),
    txTimeoutMessage: 'Tx timed out.',
    getAccount: jest.fn(),
    isDebugging: () => false,
    withDeadline: (...args) => jest.requireActual('../../../src/utils/utils').withDeadline(...args)
}))

jest.mock('@stellar/stellar-sdk', () => {
    const actual = jest.requireActual('@stellar/stellar-sdk')
    //a landed round re-parses the submitted envelope; this stands in for it
    class FakeTransaction {
        constructor() {
            this.signatures = [{hint: {equals: () => true}}]
        }

        hash() {
            return Buffer.alloc(32, 7)
        }
    }
    return {...actual, Transaction: FakeTransaction}
})

const {Account} = require('@stellar/stellar-sdk')
const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')
const RunnerBase = require('../../../src/domain/runners/runner-base')

const ownKp = Keypair.random()
const contractId = 'C'.repeat(56)
const T = 1_800_000_000_000 //on the minute
const roundLength = 300_000 //a five-minute round
const syncDelay = 20_000
const failed = 'Failed to submit transaction. See logs for details.'

class TestTransaction extends PendingTransactionBase {}

class TestRunner extends RunnerBase {
    get __timeframe() {
        return roundLength
    }

    __getNextTimestamp(current) {
        return current + roundLength
    }

    async __workerFn() {
        return false
    }
}

const built = () => 'built'

/**
 * Makes a build function that records its calls and does what the behaviours say, in turn
 * @param {Array<Function>} behaviours - networkFailure or built
 * @param {Array<Object>} builds - receives {at, fee, maxTime} of each call
 * @param {string} label - tells the builds of different functions apart
 * @returns {Function}
 */
function makeBuild(behaviours, builds, label) {
    let calls = 0
    return async (acc, fee, maxTime) => {
        builds.push({label, at: Date.now() - T, fee, maxTime})
        const behaviour = behaviours[Math.min(++calls, behaviours.length) - 1]
        const result = await behaviour()
        const hash = createHash('sha256').update(`${label}:${fee}:${maxTime}`).digest()
        return result === 'built'
            ? new TestTransaction({hash: () => hash, fee, toXdr: () => 'xdr'}, T, PendingTransactionType.ORACLE_PRICE_UPDATE)
            : result
    }
}

/**
 * Starts one round on a single-node cluster, where the node's own signature is a majority. The round's tick is T and
 * the sync timestamp T + 20 s
 * @param {Function|null} firstBuild - build function of attempt 1
 * @param {Function|null} prepareAttempt - what prepares the later attempts
 * @returns {{runner: TestRunner, outcome: Promise<Object>}} the outcome settles to {value} or {error}
 */
function startRound(firstBuild, prepareAttempt) {
    container.settingsManager = {
        appConfig: {keypair: ownKp, publicKey: ownKp.publicKey()},
        nodes: new Map([[ownKp.publicKey(), {pubkey: ownKp.publicKey()}]]),
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['http://rpc.invalid']})
    }
    const runner = new TestRunner(contractId)
    runner.isRunning = true
    runner.__payloadMajorityData = {resolve: jest.fn(), promise: Promise.resolve(true)}
    const account = new Account('GDCOZYKHZXOJANHK3ASICJYEFGYUBSEP3YQKEXXLAGV3BBPLOFLGBAZX', '1')
    const outcome = runner.__buildAndSubmitTransaction(firstBuild, account, 100, T, syncDelay, null, prepareAttempt)
        .then(value => ({value}), error => ({error}))
    return {runner, outcome}
}

describe('an attempt that is prepared again', () => {
    //attempt 1 ends at sync + 40 s = T + 60 s; attempt 2 ends at sync + 300 s = T + 320 s
    const attempt2Starts = 60_000
    const attempt2MaxTime = (T + syncDelay + roundLength) / 1000

    beforeEach(() => {
        jest.useFakeTimers({now: T + syncDelay})
        jest.spyOn(Math, 'random').mockReturnValue(0) //no submission jitter
        mockSubmit.mockClear()
        logger.warn.mockClear()
        logger.error.mockClear()
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    test('attempt 1 fails early: attempt 2 is prepared at sync + 40 s and builds with the new function', async () => {
        const builds = []
        const firstBuild = makeBuild([() => Promise.reject(new Error('Boom'))], builds, 'first')
        const secondBuild = makeBuild([built], builds, 'second')
        const prepareAttempt = jest.fn(async () => {
            builds.push({label: 'prepared', at: Date.now() - T})
            return secondBuild
        })
        //attempt 1's failed build is built again every 5 s until its window ends at T + 60 s
        const {outcome} = startRound(firstBuild, prepareAttempt)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay - 1)
        expect(prepareAttempt).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(2)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value.response).toEqual({envelopeXdr: 'AAAA', status: 'SUCCESS'})
        expect(prepareAttempt).toHaveBeenCalledTimes(1)
        expect(prepareAttempt).toHaveBeenCalledWith(1, false) //attempt 1 signed nothing
        expect(builds.filter(b => b.label === 'first').every(b => b.fee === 100)).toBe(true)
        expect(builds.filter(b => b.label !== 'first')).toEqual([
            {label: 'prepared', at: attempt2Starts},
            {label: 'second', at: attempt2Starts, fee: 800, maxTime: attempt2MaxTime}
        ])
        expect(mockSubmit).toHaveBeenCalledTimes(1)
    })

    test('no build function for attempt 1: nothing is built before sync + 40 s and no error is logged', async () => {
        const builds = []
        const prepareAttempt = jest.fn(async () => makeBuild([built], builds, 'second'))
        const {outcome} = startRound(null, prepareAttempt)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay - 1)
        expect(prepareAttempt).not.toHaveBeenCalled()
        expect(builds).toEqual([])
        await jest.advanceTimersByTimeAsync(2)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value.response).toEqual({envelopeXdr: 'AAAA', status: 'SUCCESS'})
        expect(prepareAttempt).toHaveBeenCalledWith(1, false)
        expect(builds).toEqual([{label: 'second', at: attempt2Starts, fee: 800, maxTime: attempt2MaxTime}])
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('prepareAttempt gives null: skipped is true, nothing is built, no error is logged', async () => {
        const builds = []
        const prepareAttempt = jest.fn(async () => null)
        const {outcome} = startRound(null, prepareAttempt)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value).toEqual({response: null, tx: null, skipped: true})
        expect(builds).toEqual([])
        expect(mockSubmit).not.toHaveBeenCalled()
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('prepareAttempt gives false after a failed attempt 1: skipped is true and the error of attempt 1 is not logged', async () => {
        const builds = []
        const firstBuild = makeBuild([() => Promise.reject(new Error('Boom'))], builds, 'first')
        const {outcome} = startRound(firstBuild, async () => false)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value).toEqual({response: null, tx: null, skipped: true})
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('hasSigned is true when attempt 1 set a pending transaction, even if it did not land', async () => {
        const builds = []
        mockSubmit.mockRejectedValueOnce(new Error('not landed'))
        const firstBuild = makeBuild([built], builds, 'first')
        const prepareAttempt = jest.fn(async () => makeBuild([built], builds, 'second'))
        const {outcome} = startRound(firstBuild, prepareAttempt)
        await jest.advanceTimersByTimeAsync(roundLength)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value.response).toEqual({envelopeXdr: 'AAAA', status: 'SUCCESS'})
        expect(prepareAttempt).toHaveBeenCalledWith(1, true)
    })

    test('prepareAttempt gives null after a failed attempt 1: the error of attempt 1 is logged, once', async () => {
        const builds = []
        const firstBuild = makeBuild([() => Promise.reject(new Error('Boom'))], builds, 'first')
        const {outcome} = startRound(firstBuild, async () => null)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay)
        const {value} = await outcome
        expect(value).toEqual({response: null, tx: null, skipped: true})
        expect(logger.error.mock.calls.filter(([e]) => e?.message === 'Boom')).toHaveLength(1)
    })

    test('an error of prepareAttempt reaches the caller as it is', async () => {
        const failure = new Error('Data of the round is missing')
        failure.code = 'ROUND_DATA_NOT_HELD'
        const prepareAttempt = jest.fn(async () => {
            throw failure
        })
        const {outcome} = startRound(null, prepareAttempt)
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay)
        const {error} = await outcome
        expect(error).toBe(failure)
        expect(error.message).not.toBe(failed)
        expect(mockSubmit).not.toHaveBeenCalled()
    })

    test('a runner stopped during the wait prepares and builds nothing', async () => {
        const builds = []
        const prepareAttempt = jest.fn(async () => makeBuild([built], builds, 'second'))
        const {runner, outcome} = startRound(null, prepareAttempt)
        await jest.advanceTimersByTimeAsync(10_000)
        runner.stop()
        await jest.advanceTimersByTimeAsync(attempt2Starts)
        const {error} = await outcome
        expect(error?.message).toBe(RunnerBase.runnerStoppedMessage)
        expect(prepareAttempt).not.toHaveBeenCalled()
        expect(builds).toEqual([])
        expect(mockSubmit).not.toHaveBeenCalled()
    })

    test('a runner stopped while attempt 2 is being prepared builds nothing', async () => {
        const builds = []
        const holder = {}
        const prepareAttempt = jest.fn(async () => {
            holder.runner.stop()
            return makeBuild([built], builds, 'second')
        })
        const started = startRound(null, prepareAttempt)
        holder.runner = started.runner
        await jest.advanceTimersByTimeAsync(attempt2Starts - syncDelay)
        const {error} = await started.outcome
        expect(error?.message).toBe(RunnerBase.runnerStoppedMessage)
        expect(builds).toEqual([])
    })

    test('attempt 1 lands: prepareAttempt is never called', async () => {
        const builds = []
        const prepareAttempt = jest.fn(async () => makeBuild([built], builds, 'second'))
        const {outcome} = startRound(makeBuild([built], builds, 'first'), prepareAttempt)
        await jest.advanceTimersByTimeAsync(1_000)
        const {value, error} = await outcome
        expect(error).toBeUndefined()
        expect(value.response).toEqual({envelopeXdr: 'AAAA', status: 'SUCCESS'})
        expect(value.skipped).toBeUndefined()
        expect(prepareAttempt).not.toHaveBeenCalled()
        expect(builds.map(b => [b.label, b.at, b.fee])).toEqual([['first', syncDelay, 100]])
    })

    test('without prepareAttempt attempt 2 follows a failed attempt 1 at once', async () => {
        const builds = []
        const build = makeBuild([() => Promise.reject(new Error('Boom')), built], builds, 'only')
        jest.setSystemTime(T + 55_000) //attempt 1 has 5 s left: its build is not repeated
        const {outcome} = startRound(build, null)
        await jest.advanceTimersByTimeAsync(0)
        const {error, value} = await outcome
        expect(error).toBeUndefined()
        expect(value.response).toEqual({envelopeXdr: 'AAAA', status: 'SUCCESS'})
        expect(builds.map(b => [b.at, b.fee])).toEqual([[55_000, 100], [55_000, 800]])
    })

    describe('the worker', () => {
        test('writes one warning and no error for ROUND_DATA_NOT_HELD', async () => {
            jest.useRealTimers()
            const runner = new TestRunner(contractId)
            runner.isRunning = true
            runner.__scheduleWorker = jest.fn()
            const lacking = Object.assign(new Error('This node lacks data of the round'), {
                code: RunnerBase.dataNotHeldCode,
                lacking: 3,
                byExchange: {kraken: 2, binance: 1},
                minutes: [T - 60_000, T]
            })
            runner.__workerFn = () => Promise.reject(lacking)
            await runner.worker(T)
            expect(RunnerBase.dataNotHeldCode).toBe('ROUND_DATA_NOT_HELD')
            expect(logger.warn).toHaveBeenCalledTimes(1)
            expect(logger.warn).toHaveBeenCalledWith({
                msg: 'This node lacks data of the round and does not sign it',
                runner: 'TestRunner',
                contract: contractId,
                type: undefined,
                timestamp: T,
                lacking: 3,
                byExchange: {kraken: 2, binance: 1},
                minutes: [T - 60_000, T]
            })
            expect(logger.error).not.toHaveBeenCalled()
        })
    })
})

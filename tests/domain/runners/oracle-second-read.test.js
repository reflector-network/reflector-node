/*eslint-disable no-undef, class-methods-use-this, require-await */
const {createHash} = require('crypto')
const {Keypair} = require('@stellar/stellar-sdk')

const mockSubmit = jest.fn(async () => ({envelopeXdr: 'AAAA', status: 'SUCCESS'}))
const mockBuildUpdate = jest.fn()
const mockBuildInit = jest.fn()
const mockEntries = jest.fn(async () => ({}))

jest.mock('@reflector/reflector-shared', () => ({
    ...jest.requireActual('@reflector/reflector-shared'),
    getOracleContractState: jest.fn(),
    getContractEntries: (...args) => mockEntries(...args),
    buildOraclePriceUpdateTransaction: (...args) => mockBuildUpdate(...args),
    buildOracleInitTransaction: (...args) => mockBuildInit(...args)
}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({broadcast: jest.fn(), sendTo: jest.fn()}))
jest.mock('../../../src/utils', () => ({
    ...jest.requireActual('../../../src/utils'),
    submitTransaction: (...args) => mockSubmit(...args),
    getAccount: jest.fn(() => Promise.resolve(new (jest.requireActual('@stellar/stellar-sdk').Account)('GDCOZYKHZXOJANHK3ASICJYEFGYUBSEP3YQKEXXLAGV3BBPLOFLGBAZX', '1')))
}))
jest.mock('../../../src/domain/statistics-manager', () => ({
    setLastOracleData: jest.fn(),
    setLastProcessedTimestamp: jest.fn(),
    incSubmittedTransactions: jest.fn(),
    setProcessedTx: jest.fn()
}))
jest.mock('../../../src/domain/prices/price-manager', () => ({getPricesForContract: jest.fn()}))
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

const {ContractTypes, getOracleContractState, PendingTransactionBase, PendingTransactionType, simulationRejectedCode} = require('@reflector/reflector-shared')
const {getPricesForContract} = require('../../../src/domain/prices/price-manager')
const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')
const OracleRunner = require('../../../src/domain/runners/oracle-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const minute = 60 * 1000
const ownKp = Keypair.random()
const notFound = () => Object.assign(new Error('no data'), {code: 'TRADES_DATA_NOT_FOUND'})
const notHeld = () => Object.assign(new Error('lacks data'), {code: 'ROUND_DATA_NOT_HELD', lacking: 3, byExchange: {Kraken: 3}, minutes: [1, 2]})
const lackedWarning = 'This node lacks data of the round and does not sign it'
const secondReadInfo = 'Attempt 2 is priced from a second read'
const contractInfo = {runner: 'OracleRunner', contract: CONTRACT_ID, type: ContractTypes.ORACLE}

class TestTransaction extends PendingTransactionBase {}

//the round's tick, the timeframe, and the times that follow from them
let TICK
let SYNC
let timeframe

/**
 * @param {number} frame - contract timeframe in ms
 */
function setRound(frame) {
    timeframe = frame
    TICK = 6_000_000 * 5 * minute
    SYNC = TICK + 20_000
    container.settingsManager = {
        appConfig: {keypair: ownKp, publicKey: ownKp.publicKey()},
        nodes: new Map([[ownKp.publicKey(), {pubkey: ownKp.publicKey()}]]),
        getContractConfig: () => ({contractId: CONTRACT_ID, timeframe, admin: 'admin', fee: 100}),
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['rpc']}),
        setAssetExpiration: jest.fn(),
        getAssets: () => [{code: 'BTC'}],
        getDecimals: () => 2,
        getPriceHeartbeat: () => 2 * 60 * minute
    }
}

/**
 * Chain answers: the first call is the state read at the start of the round, the later ones are the question whether
 * the round is on chain
 * @param {function(number): (object|Promise)} later - the answer for the n-th question (1 based)
 */
function chain(later) {
    let calls = 0
    getOracleContractState.mockImplementation(async () => {
        calls++
        if (calls === 1)
            return {protocol: 2, isInitialized: true, lastTimestamp: BigInt(TICK - timeframe)}
        return later(calls - 1)
    })
}

const notOnChain = () => ({lastTimestamp: BigInt(TICK - timeframe)})
const onChain = () => ({lastTimestamp: BigInt(TICK)})

/**
 * Scripts the reads of the round
 * @param {Array<function(): object>} script - the n-th read gives what the n-th function returns or throws; the last repeats
 * @returns {number[]} the read times, ms after the sync, filled as the reads happen
 */
function reads(script) {
    const times = []
    getPricesForContract.mockImplementation(async () => {
        times.push(Date.now() - SYNC)
        return script[Math.min(times.length, script.length) - 1]()
    })
    return times
}

const prices = value => () => ({prices: [value], trail: []})
const fail = make => () => {
    throw make()
}

//what a transaction builder was asked, and when
let builds

beforeEach(() => {
    jest.useFakeTimers({now: 0})
    jest.spyOn(Math, 'random').mockReturnValue(0) //no submission jitter
    setRound(5 * minute)
    jest.setSystemTime(SYNC)
    builds = []
    getPricesForContract.mockReset()
    getOracleContractState.mockReset()
    mockEntries.mockReset()
    mockEntries.mockResolvedValue({})
    mockSubmit.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()
    logger.info.mockClear()
    mockBuildUpdate.mockImplementation(async ({prices: built, fee, maxTime}) => {
        builds.push({at: Date.now() - SYNC, prices: built, fee, maxTime})
        const hash = createHash('sha256').update(`${built}:${fee}:${maxTime}`).digest()
        return new TestTransaction({hash: () => hash, fee, toXdr: () => 'xdr'}, TICK, PendingTransactionType.ORACLE_PRICE_UPDATE)
    })
    mockBuildInit.mockImplementation(async ({fee, maxTime}) => {
        builds.push({at: Date.now() - SYNC, init: true, fee, maxTime})
        const hash = createHash('sha256').update(`init:${fee}:${maxTime}`).digest()
        return new TestTransaction({hash: () => hash, fee, toXdr: () => 'xdr'}, TICK, PendingTransactionType.ORACLE_INIT)
    })
    chain(notOnChain)
})

afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
})

/**
 * Runs one round on a single-node cluster, where the node's own signature is a majority
 * @param {string} [type] - contract type
 * @param {number} [ms] - how long the clock runs
 * @returns {Promise<Object>} {result} or {error}, with the runner
 */
async function runRound(type = ContractTypes.ORACLE, ms = timeframe) {
    const runner = new OracleRunner(CONTRACT_ID, type)
    runner.isRunning = true
    runner.__payloadMajorityData = {resolve: jest.fn(), promise: Promise.resolve(true)}
    const promise = runner.__workerFn(TICK).then(result => ({runner, result}), error => ({runner, error}))
    await jest.advanceTimersByTimeAsync(ms)
    return promise
}

const attempt2At = 40_000
const attempt2MaxTime = () => (SYNC + timeframe) / 1000
const warnedLacking = () => logger.warn.mock.calls.filter(([entry]) => entry?.msg === lackedWarning)
const questionsToChain = () => getOracleContractState.mock.calls.length - 1

describe('attempt 2 reads the round again', () => {
    test('lacks data at first, holds it at sync + 40 s, round not on chain: built in attempt 2 from the second read', async () => {
        const times = reads([fail(notHeld), prices(150n)])
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(true)
        expect(times).toEqual([0, attempt2At])
        expect(builds).toEqual([{at: attempt2At, prices: [150n], fee: 800, maxTime: attempt2MaxTime()}])
        expect(questionsToChain()).toBe(1) //asked once, before the read
        expect(mockSubmit).toHaveBeenCalledTimes(1)
        const warning = warnedLacking()
        expect(warning).toHaveLength(1)
        expect(warning[0][0]).toMatchObject({timestamp: TICK, lacking: 3, byExchange: {Kraken: 3}, minutes: [1, 2]})
        expect(logger.info).toHaveBeenCalledWith({msg: secondReadInfo, ...contractInfo, timestamp: TICK})
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('a round priced in attempt 2 is limited by the same step, and the entries are loaded once', async () => {
        const mask = Buffer.alloc(32, 0)
        mask[0] = 1
        mockEntries.mockResolvedValue({[TICK - timeframe]: {mask, prices: [1000n]}})
        reads([fail(notHeld), prices(2000n)])
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(true)
        expect(builds).toEqual([{at: attempt2At, prices: [1100n], fee: 800, maxTime: attempt2MaxTime()}])
        expect(mockEntries).toHaveBeenCalledTimes(1)
    })

    test('lacks data, round on chain at sync + 40 s: one warning from attempt 1, then false, no read, no build, no error', async () => {
        const times = reads([fail(notHeld), prices(150n)])
        chain(onChain)
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(false)
        expect(times).toEqual([0]) //the second read is not made
        expect(builds).toEqual([])
        expect(mockSubmit).not.toHaveBeenCalled()
        expect(questionsToChain()).toBe(1)
        expect(warnedLacking()).toHaveLength(1)
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.info).not.toHaveBeenCalledWith({msg: secondReadInfo, timestamp: TICK})
    })

    test('lacks data in both reads, round not on chain: rejects with ROUND_DATA_NOT_HELD', async () => {
        const times = reads([fail(notHeld)])
        const {result, error} = await runRound()
        expect(result).toBeUndefined()
        expect(error.code).toBe('ROUND_DATA_NOT_HELD')
        expect(times).toEqual([0, attempt2At])
        expect(builds).toEqual([])
        expect(questionsToChain()).toBe(2) //before the read and after it
        expect(warnedLacking()).toHaveLength(1) //the worker writes the second one for the error
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('lacks data in the second read and the round landed meanwhile: false, no error', async () => {
        reads([fail(notHeld)])
        chain(n => n === 1 ? notOnChain() : onChain())
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(false)
        expect(builds).toEqual([])
        expect(questionsToChain()).toBe(2)
    })

    test('the chain does not answer within 5 s: it reads and builds', async () => {
        const times = reads([fail(notHeld), prices(150n)])
        chain(() => new Promise(() => {}))
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(true)
        expect(times).toEqual([0, attempt2At + 5_000])
        expect(builds).toEqual([{at: attempt2At + 5_000, prices: [150n], fee: 800, maxTime: attempt2MaxTime()}])
    })

    test('the chain answers with an error: it reads and builds', async () => {
        const times = reads([fail(notHeld), prices(150n)])
        chain(async () => {
            throw new Error('rpc down')
        })
        const {result} = await runRound()
        expect(result).toBe(true)
        expect(times).toEqual([0, attempt2At])
        expect(builds).toHaveLength(1)
    })

    test('held the data but signed nothing in attempt 1 (its build failed): attempt 2 asks the chain, then reads and builds', async () => {
        const times = reads([prices(100n), prices(101n)])
        //attempt 1 (fee 100) cannot be built; attempt 2 (fee 800) can
        const original = mockBuildUpdate.getMockImplementation()
        mockBuildUpdate.mockImplementation(async args => {
            if (args.fee === 100) {
                builds.push({at: Date.now() - SYNC, prices: args.prices, fee: args.fee})
                throw new Error('Boom')
            }
            return original(args)
        })
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(true)
        expect(times).toEqual([0, attempt2At])
        expect(builds.filter(b => b.fee === 100).every(b => b.prices[0] === 100n && b.at < attempt2At)).toBe(true)
        expect(builds.filter(b => b.fee === 800)).toEqual([{at: attempt2At, prices: [101n], fee: 800, maxTime: attempt2MaxTime()}])
        expect(questionsToChain()).toBe(1)
        expect(warnedLacking()).toHaveLength(0)
        expect(logger.info).toHaveBeenCalledWith({msg: secondReadInfo, ...contractInfo, timestamp: TICK})
    })

    test('held the data, its build was refused and signed nothing, round on chain at sync + 40 s: false, no second read, no error line', async () => {
        const times = reads([prices(100n), prices(101n)])
        mockBuildUpdate.mockImplementation(async args => {
            builds.push({at: Date.now() - SYNC, prices: args.prices, fee: args.fee})
            throw Object.assign(new Error('Error(Contract, #5)'), {code: simulationRejectedCode})
        })
        chain(onChain)
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(false)
        expect(times).toEqual([0]) //no second read
        expect(builds.every(b => b.fee === 100)).toBe(true)
        expect(questionsToChain()).toBeGreaterThanOrEqual(1)
        expect(mockSubmit).not.toHaveBeenCalled()
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.info).not.toHaveBeenCalledWith({msg: secondReadInfo, timestamp: TICK})
    })

    describe('a node that signed attempt 1, which did not land, and lacks data in the second read', () => {
        beforeEach(() => {
            mockSubmit.mockRejectedValueOnce(new Error('not landed'))
        })

        test('round not on chain: nothing is built, ROUND_DATA_NOT_HELD', async () => {
            const times = reads([prices(100n), fail(notHeld)])
            const {result, error} = await runRound()
            expect(result).toBeUndefined()
            expect(error.code).toBe('ROUND_DATA_NOT_HELD')
            expect(times).toEqual([0, attempt2At])
            expect(builds).toEqual([{at: 0, prices: [100n], fee: 100, maxTime: (SYNC + 40_000) / 1000}])
            expect(mockSubmit).toHaveBeenCalledTimes(1)
            expect(questionsToChain()).toBe(1) //after the read only
        })

        test('round on chain: false, nothing is built, no error line', async () => {
            const times = reads([prices(100n), fail(notHeld)])
            chain(onChain)
            const {result, error} = await runRound()
            expect(error).toBeUndefined()
            expect(result).toBe(false)
            expect(times).toEqual([0, attempt2At])
            expect(builds).toHaveLength(1)
            expect(mockSubmit).toHaveBeenCalledTimes(1)
            expect(logger.error).not.toHaveBeenCalled()
        })
    })

    test('a round that starts after sync + 40 s with a build function: it asks the chain, reads again and builds attempt 2', async () => {
        jest.setSystemTime(SYNC + 45_000)
        const times = []
        getPricesForContract.mockImplementation(async () => {
            times.push(Date.now() - SYNC)
            return {prices: [150n], trail: []}
        })
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(true)
        expect(times).toEqual([45_000, 45_000])
        expect(questionsToChain()).toBe(1)
        expect(builds).toEqual([{at: 45_000, prices: [150n], fee: 800, maxTime: attempt2MaxTime()}])
    })

    test('a round that starts after sync + 40 s and is on chain: false, no second read, no error line', async () => {
        jest.setSystemTime(SYNC + 45_000)
        const times = []
        getPricesForContract.mockImplementation(async () => {
            times.push(Date.now() - SYNC)
            return {prices: [150n], trail: []}
        })
        chain(onChain)
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(false)
        expect(times).toEqual([45_000])
        expect(builds).toEqual([])
        expect(logger.error).not.toHaveBeenCalled()
    })

    test('the second read gives nothing above the thresholds: nothing is built', async () => {
        const times = reads([fail(notHeld), prices(0n)])
        const {result, error} = await runRound()
        expect(error).toBeUndefined()
        expect(result).toBe(false)
        expect(times).toEqual([0, attempt2At])
        expect(builds).toEqual([])
        expect(mockSubmit).not.toHaveBeenCalled()
        expect(logger.info).not.toHaveBeenCalledWith({msg: secondReadInfo, timestamp: TICK})
    })

    test('a node that holds its data and lands in attempt 1 reads once and builds once', async () => {
        const times = reads([prices(100n)])
        const {result} = await runRound()
        expect(result).toBe(true)
        expect(times).toEqual([0])
        expect(builds).toEqual([{at: 0, prices: [100n], fee: 100, maxTime: (SYNC + 40_000) / 1000}])
        expect(questionsToChain()).toBe(0)
        expect(logger.info).not.toHaveBeenCalledWith({msg: secondReadInfo, timestamp: TICK})
    })

    describe('the price history', () => {
        const beam = ContractTypes.ORACLE_BEAM

        test('a beam that held its data in attempt 1 loads its history once for both attempts', async () => {
            reads([prices(100n), prices(101n)])
            const original = mockBuildUpdate.getMockImplementation()
            mockBuildUpdate.mockImplementation(async args => {
                if (args.fee === 100)
                    throw new Error('Boom')
                return original(args)
            })
            const {result} = await runRound(beam)
            expect(result).toBe(true)
            expect(mockEntries).toHaveBeenCalledTimes(1)
            expect(builds.filter(b => b.fee === 800)).toHaveLength(1)
        })

        test('a beam that lacked data in attempt 1 loads its history right away, once for both attempts', async () => {
            reads([fail(notHeld), prices(101n)])
            const loadedAt = []
            mockEntries.mockImplementation(async () => {
                loadedAt.push(Date.now() - SYNC)
                return {}
            })
            const {result} = await runRound(beam)
            expect(result).toBe(true)
            expect(loadedAt).toEqual([0])
            expect(builds).toEqual([{at: attempt2At, prices: [101n], fee: 800, maxTime: attempt2MaxTime()}])
        })

        test('a failed early load is not an error of the round: attempt 2 loads it again', async () => {
            reads([fail(notHeld), prices(101n)])
            const loadedAt = []
            mockEntries.mockImplementation(async () => {
                loadedAt.push(Date.now() - SYNC)
                if (loadedAt.length === 1)
                    throw new Error('rpc down')
                return {}
            })
            const {result, error} = await runRound(beam)
            expect(error).toBeUndefined()
            expect(result).toBe(true)
            expect(loadedAt).toEqual([0, attempt2At])
            expect(builds).toHaveLength(1)
        })

        test('an oracle that lacked data in attempt 1 loads its history once for both attempts, as a beam does', async () => {
            reads([fail(notHeld), prices(101n)])
            await runRound(ContractTypes.ORACLE)
            expect(mockEntries).toHaveBeenCalledTimes(1)
        })
    })

    describe('a one-minute round', () => {
        test('attempt 2 is built before sync + 60 s', async () => {
            setRound(minute)
            jest.setSystemTime(SYNC)
            chain(notOnChain)
            const times = reads([fail(notHeld), prices(150n)])
            const {result} = await runRound()
            expect(result).toBe(true)
            expect(times).toEqual([0, attempt2At])
            expect(builds).toEqual([{at: attempt2At, prices: [150n], fee: 800, maxTime: (SYNC + minute) / 1000}])
            expect(builds[0].at).toBeLessThan(minute)
        })
    })

    describe('the retry grid of a round without data', () => {
        beforeEach(() => {
            setRound(minute)
            jest.setSystemTime(SYNC)
            chain(notOnChain)
        })

        test('data found by the retry grid at sync + 45 s by a node that lacks a part: it reads to the last point, then rejects', async () => {
            const times = []
            getPricesForContract.mockImplementation(async () => {
                times.push(Date.now() - SYNC)
                if (Date.now() - SYNC >= 45_000)
                    throw notHeld()
                throw notFound()
            })
            const {result, error} = await runRound(ContractTypes.ORACLE, 80_000)
            expect(result).toBeUndefined()
            expect(error.code).toBe('ROUND_DATA_NOT_HELD')
            expect(times).toEqual([0, 25_000, 30_000, 35_000, 40_000, 45_000])
            expect(builds).toEqual([])
            expect(questionsToChain()).toBe(0) //the error goes to the worker, which writes the warning
            expect(warnedLacking()).toHaveLength(0)
        })

        test('a node that lacks a part from sync + 40 s on goes on reading, and builds when a later read holds the data', async () => {
            const times = []
            getPricesForContract.mockImplementation(async () => {
                const at = Date.now() - SYNC
                times.push(at)
                if (at < 40_000)
                    throw notFound()
                if (at < 45_000)
                    throw notHeld()
                return {prices: [150n], trail: []}
            })
            const {result, error} = await runRound(ContractTypes.ORACLE, 80_000)
            expect(error).toBeUndefined()
            expect(result).toBe(true)
            //found at sync + 45 s, past attempt 1: it asks the chain, then reads once more for attempt 2
            expect(times).toEqual([0, 25_000, 30_000, 35_000, 40_000, 45_000, 45_000])
            expect(questionsToChain()).toBe(1)
            expect(builds).toEqual([{at: 45_000, prices: [150n], fee: 800, maxTime: (SYNC + minute) / 1000}])
        })

        test('a node that lacks a part before sync + 40 s does not wait for the grid: attempt 1 is passed over', async () => {
            const times = []
            getPricesForContract.mockImplementation(async () => {
                const at = Date.now() - SYNC
                times.push(at)
                if (at === 0)
                    throw notFound()
                if (at < attempt2At)
                    throw notHeld()
                return {prices: [150n], trail: []}
            })
            const {result, error} = await runRound()
            expect(error).toBeUndefined()
            expect(result).toBe(true)
            expect(times).toEqual([0, 25_000, attempt2At])
            expect(warnedLacking()).toHaveLength(1)
            expect(builds).toEqual([{at: attempt2At, prices: [150n], fee: 800, maxTime: (SYNC + minute) / 1000}])
        })
    })

    describe('a contract that is not initialized', () => {
        test('init builds attempt 2 at once, as before: no second read, no question to the chain', async () => {
            getOracleContractState.mockImplementation(async () => ({protocol: 2, isInitialized: false, lastTimestamp: 0n}))
            reads([prices(100n)])
            //attempt 1 is rejected by the simulation, which ends it at once
            const original = mockBuildInit.getMockImplementation()
            mockBuildInit.mockImplementation(async args => {
                if (args.fee === 100) {
                    builds.push({at: Date.now() - SYNC, init: true, fee: args.fee})
                    throw Object.assign(new Error('rejected'), {code: simulationRejectedCode})
                }
                return original(args)
            })
            const {result, error} = await runRound()
            expect(error).toBeUndefined()
            expect(result).toBe(true)
            expect(builds.map(b => [b.at, b.fee])).toEqual([[0, 100], [0, 800]])
            expect(getPricesForContract).not.toHaveBeenCalled()
            expect(getOracleContractState).toHaveBeenCalledTimes(1)
        })
    })
})

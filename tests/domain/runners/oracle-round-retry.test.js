/*eslint-disable no-undef */
jest.mock('@reflector/reflector-shared', () => ({
    ...jest.requireActual('@reflector/reflector-shared'),
    getOracleContractState: jest.fn()
}))
jest.mock('../../../src/utils', () => ({
    ...jest.requireActual('../../../src/utils'),
    getAccount: jest.fn(() => Promise.resolve({}))
}))
jest.mock('../../../src/domain/statistics-manager', () => ({setLastOracleData: jest.fn()}))
jest.mock('../../../src/domain/prices/price-manager', () => ({getPricesForContract: jest.fn()}))

const {ContractTypes, getOracleContractState} = require('@reflector/reflector-shared')
const {getPricesForContract} = require('../../../src/domain/prices/price-manager')
const container = require('../../../src/domain/container')
const OracleRunner = require('../../../src/domain/runners/oracle-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const minute = 60 * 1000
const TICK = 6_000_000 * minute
const SYNC = TICK + 20_000

const notFound = () => Object.assign(new Error('no data'), {code: 'TRADES_DATA_NOT_FOUND'})

beforeEach(() => {
    jest.useFakeTimers({now: TICK + 20_000})
    getPricesForContract.mockReset()
    container.settingsManager = {
        getContractConfig: () => ({contractId: CONTRACT_ID, timeframe: minute, admin: 'admin', fee: 100}),
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['rpc']}),
        setAssetExpiration: jest.fn(),
        getAssets: () => [{code: 'BTC'}],
        getDecimals: () => 2,
        getPriceHeartbeat: () => 2 * 60 * minute
    }
    getOracleContractState.mockResolvedValue({protocol: 2, isInitialized: true, lastTimestamp: BigInt(TICK - minute)})
})

afterEach(() => {
    jest.useRealTimers()
})

function makeRunner() {
    const runner = new OracleRunner(CONTRACT_ID, ContractTypes.ORACLE)
    runner.__getPricesToUpdate = async prices => prices
    runner.__buildAndSubmitTransaction = jest.fn(async () => ({response: null, tx: null}))
    return runner
}

/**
 * @param {number} availableAt - ms after the sync; a read at or after it finds data, an earlier one finds none
 * @returns {number[]} the read times (ms after the sync), filled as the reads happen
 */
function dataFrom(availableAt) {
    const reads = []
    getPricesForContract.mockImplementation(async () => {
        reads.push(Date.now() - SYNC)
        if (Date.now() - SYNC < availableAt)
            throw notFound()
        return {prices: [100n], trail: []}
    })
    return reads
}

async function runRound(runner, ms = 60_000) {
    runner.isRunning = true
    const promise = runner.__workerFn(TICK).then(r => ({result: r}), error => ({error}))
    await jest.advanceTimersByTimeAsync(ms)
    return promise
}

describe('a round that found no data reads again', () => {
    test('rows that arrive at T+43 s are found by the retry at sync + 25 s and built in attempt 1', async () => {
        //T+43 s is sync + 23 s
        const reads = dataFrom(23_000)
        const runner = makeRunner()
        const built = []
        runner.__buildAndSubmitTransaction = jest.fn(() => {
            built.push(Date.now() - SYNC)
            return Promise.resolve({})
        })
        const outcome = await runRound(runner)
        expect(outcome.result).toBe(true)
        expect(reads).toEqual([0, 25_000])
        expect(built).toEqual([25_000]) //before sync + 40 s: attempt 1
    })

    test('rows that arrive at T+61 s are found at sync + 45 s and built in attempt 2', async () => {
        const reads = dataFrom(41_000)
        const runner = makeRunner()
        const built = []
        runner.__buildAndSubmitTransaction = jest.fn(() => {
            built.push(Date.now() - SYNC)
            return Promise.resolve({})
        })
        const outcome = await runRound(runner)
        expect(outcome.result).toBe(true)
        expect(reads).toEqual([0, 25_000, 30_000, 35_000, 40_000, 45_000])
        expect(built).toEqual([45_000])
        expect(built[0]).toBeGreaterThanOrEqual(40_000)
    })

    test('rows that arrive after sync + 45 s: no read after the last point; the round ends as today', async () => {
        const reads = dataFrom(50_000)
        const runner = makeRunner()
        const outcome = await runRound(runner, 80_000)
        expect(outcome.error.code).toBe('TRADES_DATA_NOT_FOUND')
        expect(reads).toEqual([0, 25_000, 30_000, 35_000, 40_000, 45_000])
        expect(runner.__buildAndSubmitTransaction).not.toHaveBeenCalled()
    })

    test('the retry times do not depend on when the first read ended', async () => {
        const reads = []
        getPricesForContract.mockImplementation(async () => {
            const at = Date.now() - SYNC
            reads.push(at)
            if (reads.length === 1) {
                //the first read waits and then finds nothing at sync + 27 s
                await new Promise(resolve => setTimeout(resolve, 27_000))
                reads[0] = 0
                throw notFound()
            }
            return {prices: [100n], trail: []}
        })
        const runner = makeRunner()
        const outcome = await runRound(runner)
        expect(outcome.result).toBe(true)
        expect(reads[1]).toBe(30_000)
    })

    test('a round that found data at the first read reads once', async () => {
        const reads = dataFrom(0)
        const runner = makeRunner()
        const outcome = await runRound(runner)
        expect(outcome.result).toBe(true)
        expect(reads).toEqual([0])
    })

    test('a five-minute round with only its newest minute empty does not retry', async () => {
        container.settingsManager.getContractConfig = () => ({contractId: CONTRACT_ID, timeframe: 5 * minute, admin: 'admin', fee: 100})
        getOracleContractState.mockResolvedValue({protocol: 2, isInitialized: true, lastTimestamp: BigInt(TICK - 5 * minute)})
        getPricesForContract.mockResolvedValue({prices: [100n], trail: []})
        const runner = makeRunner()
        const outcome = await runRound(runner)
        expect(outcome.result).toBe(true)
        expect(getPricesForContract).toHaveBeenCalledTimes(1)
    })

    test('a stopped runner reads no more', async () => {
        const reads = dataFrom(100_000)
        const runner = makeRunner()
        runner.isRunning = true
        const promise = runner.__workerFn(TICK).then(r => ({result: r}), error => ({error}))
        await jest.advanceTimersByTimeAsync(26_000)
        runner.isRunning = false
        await jest.advanceTimersByTimeAsync(60_000)
        const outcome = await promise
        expect(outcome.error.code).toBe('TRADES_DATA_NOT_FOUND')
        expect(reads).toEqual([0, 25_000])
    })
})

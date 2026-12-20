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
jest.mock('../../../src/domain/prices/price-manager', () => ({getPricesForContract: jest.fn(async () => ({prices: [100n], trail: []}))}))

const {ContractTypes, getOracleContractState} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const OracleRunner = require('../../../src/domain/runners/oracle-runner')
const {roundSyncDelay} = require('../../../src/domain/sync-delays')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const minute = 60 * 1000
const TIMEFRAME = 5 * minute
const TICK = 6_000_000 * TIMEFRAME
const lastRound = {isInitialized: true, lastTimestamp: BigInt(TICK - TIMEFRAME)}

beforeEach(() => {
    container.settingsManager = {
        getContractConfig: () => ({contractId: CONTRACT_ID, timeframe: TIMEFRAME, admin: 'admin', fee: 100}),
        getBlockchainConnectorSettings: () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['rpc']}),
        setAssetExpiration: jest.fn(),
        getAssets: () => [{code: 'BTC'}],
        getDecimals: () => 2,
        getPriceHeartbeat: () => 2 * 60 * minute
    }
    jest.spyOn(Date, 'now').mockReturnValue(TICK + roundSyncDelay)
})

afterEach(() => {
    jest.restoreAllMocks()
})

/**
 * @param {string} type - contract type of the runner
 * @param {object} state - the contract state the round reads at its start
 * @returns {Promise<Array>} the arguments the worker handed the build loop
 */
async function buildLoopArguments(type, state) {
    getOracleContractState.mockResolvedValue({protocol: 2, ...state})
    const runner = new OracleRunner(CONTRACT_ID, type)
    runner.__getPricesToUpdate = async prices => prices
    runner.__buildAndSubmitTransaction = jest.fn(async () => ({response: null, tx: null}))
    await runner.__workerFn(TICK)
    return runner.__buildAndSubmitTransaction.mock.calls[0]
}

describe('a rejected price update is built again only while its round is not on chain', () => {
    test.each([ContractTypes.ORACLE, ContractTypes.ORACLE_BEAM])('%s: the price update hands the build loop a check', async type => {
        const args = await buildLoopArguments(type, lastRound)
        expect(args[3]).toBe(TICK)
        expect(args[4]).toBe(roundSyncDelay)
        expect(typeof args[5]).toBe('function')
    })

    //what the check answers goes into the warning of the build that is built again
    test.each([
        ['one round back', 'the round is not on chain yet', BigInt(TICK - TIMEFRAME)],
        ['the round itself', false, BigInt(TICK)],
        ['a later round', false, BigInt(TICK + TIMEFRAME)],
        ['absent', 'the round is not on chain yet', 0n]
    ])('the last timestamp on chain is %s: the check answers %s', async (name, expected, lastTimestamp) => {
        const check = (await buildLoopArguments(ContractTypes.ORACLE, lastRound))[5]
        getOracleContractState.mockResolvedValue({protocol: 2, isInitialized: true, lastTimestamp})
        await expect(check()).resolves.toBe(expected)
    })

    test('the check reads the contract instance only: no account, so no version simulation', async () => {
        const check = (await buildLoopArguments(ContractTypes.ORACLE, lastRound))[5]
        getOracleContractState.mockClear()
        await check()
        expect(getOracleContractState).toHaveBeenCalledTimes(1)
        expect(getOracleContractState).toHaveBeenCalledWith(CONTRACT_ID, ['rpc'])
    })

    test('a read that fails rejects the check, which the build loop takes as "build again"', async () => {
        const check = (await buildLoopArguments(ContractTypes.ORACLE, lastRound))[5]
        getOracleContractState.mockRejectedValue(new Error('rpc down'))
        await expect(check()).rejects.toThrow('rpc down')
    })

    test('the init transaction hands no check: its rejection stays final', async () => {
        const args = await buildLoopArguments(ContractTypes.ORACLE, {isInitialized: false, lastTimestamp: 0n})
        expect(args[5] ?? null).toBeNull()
    })
})

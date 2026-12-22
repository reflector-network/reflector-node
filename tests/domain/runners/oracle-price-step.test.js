/*eslint-disable no-undef */
jest.mock('@reflector/reflector-shared', () => ({
    ...jest.requireActual('@reflector/reflector-shared'),
    getOracleContractState: jest.fn(),
    getContractEntries: jest.fn(),
    //echoes the payload so a test can read exactly what the node would have signed
    buildOraclePriceUpdateTransaction: jest.fn(options => Promise.resolve({prices: options.prices}))
}))
jest.mock('../../../src/utils', () => ({
    ...jest.requireActual('../../../src/utils'),
    getAccount: jest.fn(() => Promise.resolve({}))
}))
jest.mock('../../../src/domain/prices/price-manager', () => ({
    getPricesForContract: jest.fn()
}))
jest.mock('../../../src/domain/prices/price-trail', () => ({logFeedPrices: jest.fn()}))
jest.mock('../../../src/domain/data-sources-manager', () => ({
    setGateways: jest.fn(),
    setDataSources: jest.fn(),
    dispose: jest.fn(),
    get: jest.fn(),
    has: jest.fn(() => true),
    issues: []
}))

const {ContractTypes, getOracleContractState, getContractEntries} = require('@reflector/reflector-shared')
const {getPricesForContract} = require('../../../src/domain/prices/price-manager')
const {logFeedPrices} = require('../../../src/domain/prices/price-trail')
const container = require('../../../src/domain/container')
const SettingsManager = require('../../../src/domain/settings-manager')
const OracleRunner = require('../../../src/domain/runners/oracle-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const TIMEFRAME = 5 * 60 * 1000
const HEARTBEAT = 2 * 60 * 60 * 1000
const TICK = 1000 * HEARTBEAT + 3 * TIMEFRAME
const TRAIL = [{asset: 'BTC'}, {asset: 'ETH'}]
const ON_CHAIN = [1_000_000_000n, 2_000_000_000n]
//asset 0 is 20% above its last price, asset 1 is 50% below it
const CURRENT = [1_200_000_000n, 1_000_000_000n]
//one step of 10% from the last prices
const LIMITED = [1_100_000_000n, 1_800_000_000n]

/**
 * @param {bigint[]} prices - prices of assets 0..n-1, all present
 * @returns {{mask: Buffer, prices: bigint[]}} the update as the contract stores it
 */
function storedUpdate(prices) {
    const mask = Buffer.alloc(32, 0)
    for (let i = 0; i < prices.length; i++)
        mask[Math.floor(i / 8)] |= 1 << (i % 8)
    return {mask, prices}
}

/**
 * @param {Array<[number, bigint[]]>} [cache] - entries an earlier tick of this process loaded
 * @returns {OracleRunner}
 */
function makeNode(cache = []) {
    const runner = new OracleRunner(CONTRACT_ID, ContractTypes.ORACLE)
    runner.__isTxExpired = () => false
    runner.__buildAndSubmitTransaction = jest.fn(() => Promise.resolve())
    for (const [ts, prices] of cache)
        runner.__lastLoadedEntries.set(ts, prices)
    return runner
}

/**
 * @param {OracleRunner} runner - a node that has run __workerFn for the tick
 * @returns {Promise<bigint[]|null>} the prices this node would sign for the tick, or null when it builds nothing
 */
async function signedPayload(runner) {
    const {calls} = runner.__buildAndSubmitTransaction.mock
    if (!calls.length)
        return null
    const [buildTxFn] = calls[0]
    return (await buildTxFn({}, 100, 0)).prices
}

describe('a 5-minute oracle limits the step of a published price', () => {
    let originalSettings

    beforeEach(() => {
        originalSettings = container.settingsManager
        const manager = new SettingsManager()
        manager.config = {
            contracts: new Map([[CONTRACT_ID, {
                contractId: CONTRACT_ID,
                type: ContractTypes.ORACLE,
                timeframe: TIMEFRAME,
                admin: 'admin',
                fee: 100,
                assets: [{code: 'BTC'}, {code: 'ETH'}]
            }]])
        }
        manager.getBlockchainConnectorSettings = () => ({networkPassphrase: 'Test SDF Network ; September 2015', sorobanRpc: ['rpc']})
        container.settingsManager = manager
        getOracleContractState.mockResolvedValue({isInitialized: true, lastTimestamp: BigInt(TICK - TIMEFRAME), protocol: 2})
        getPricesForContract.mockImplementation(() => Promise.resolve({prices: [...CURRENT], trail: TRAIL}))
        logFeedPrices.mockClear()
        getContractEntries.mockReset()
        getContractEntries.mockImplementation(() => Promise.resolve({[TICK - TIMEFRAME]: storedUpdate(ON_CHAIN)}))
    })

    afterEach(() => {
        container.settingsManager = originalSettings
    })

    test('a restarted node and a long-running node sign the same limited prices', async () => {
        const restarted = makeNode()
        const longRunning = makeNode([[TICK - 2 * TIMEFRAME, [9n, 9n]]])
        expect(await restarted.__workerFn(TICK)).toBe(true)
        //the price trail gets the calculated prices, the limited ones and the last prices on chain
        expect(logFeedPrices).toHaveBeenCalledWith(CONTRACT_ID, TICK, TRAIL, CURRENT, LIMITED, ON_CHAIN)
        expect(await longRunning.__workerFn(TICK)).toBe(true)
        expect(await signedPayload(restarted)).toEqual(LIMITED)
        expect(await signedPayload(longRunning)).toEqual(LIMITED)
    })

    test('the entries of the heartbeat window are asked for in one read: 24 for 5 minutes', async () => {
        await makeNode().__workerFn(TICK)
        expect(getContractEntries).toHaveBeenCalledTimes(1)
        const keys = getContractEntries.mock.calls[0][2]
        expect(keys).toHaveLength(24)
        expect(keys[0].key).toBe(TICK - TIMEFRAME)
    })

    test('a node whose load fails signs nothing', async () => {
        const failing = makeNode()
        getContractEntries.mockRejectedValueOnce(new Error('rpc down'))
        await expect(failing.__workerFn(TICK)).rejects.toThrow('Price history load failed; abstaining from this tick')
        expect(failing.__buildAndSubmitTransaction).not.toHaveBeenCalled()
    })

    test('with no entries on chain the calculated prices are signed', async () => {
        getContractEntries.mockImplementation(() => Promise.resolve({}))
        const node = makeNode()
        await node.__workerFn(TICK)
        expect(await signedPayload(node)).toEqual(CURRENT)
    })
})

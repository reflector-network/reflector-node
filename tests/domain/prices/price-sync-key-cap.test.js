/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const AssetsMap = require('../../../src/domain/prices/assets-map')
const Trades = require('../../../src/domain/prices/trades-cache')
const TradesManager = require('../../../src/domain/prices/trades-manager')
const {stopTradesManagersAfterEach} = require('../../helpers/stop-trades-managers')

stopTradesManagersAfterEach(TradesManager)

const minute = 60 * 1000
const self = 'self-node'
const peerX = 'peer-x'
const key = 'exchanges_USD'
const M = 1000 * minute //the minute X reports

let nowSpy

/**
 * @param {number} oracleCount - oracles of the config, each on its own base asset of `exchanges`
 */
function useConfig(oracleCount) {
    const contracts = new Map()
    for (let i = 0; i < oracleCount; i++) {
        const code = i === 0 ? 'USD' : `B${i}`
        contracts.set(`oracle${i}`, {contractId: `oracle${i}`, type: ContractTypes.ORACLE, dataSource: 'exchanges', baseAsset: new Asset(2, code)})
    }
    container.settingsManager = {
        appConfig: {publicKey: self},
        config: {nodes: new Map([[self, {pubkey: self}], [peerX, {pubkey: peerX}]]), contracts},
        nodes: new Map([[self, {pubkey: self}], [peerX, {pubkey: peerX}]]),
        getAssets: () => [],
        getPriceHeartbeat: () => 2 * 60 * minute
    }
}

/**
 * @param {string} source - source of the item
 * @param {string} code - base asset code of the item
 * @returns {object} an item as a peer sends it
 */
function itemOf(source, code) {
    return {
        assetsMap: {source, baseAsset: {type: 2, code}, assets: [{type: 2, code: 'BTC'}]},
        trades: [[{volume: '1', quoteVolume: '2', source: 'binance'}]]
    }
}

beforeEach(() => {
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(M + 10 * 1000)
    useConfig(1)
})

afterEach(() => {
    nowSpy.mockRestore()
})

describe('a peer\'s keys of the config stay stored next to other keys', () => {
    test('the minutes X held, its reports of M and M + 1 min, and a backfill after a reconnect all stay stored', () => {
        const tm = new TradesManager()
        container.tradesManager = tm
        const held = []
        for (let i = 5; i >= 1; i--)
            held.push(M - i * minute)
        //minutes M - 5 min ... M - 1 min are held
        for (const ts of held)
            tm.addSyncData(peerX, {[key]: {[ts]: itemOf('exchanges', 'USD')}})

        //32 other keys, each dated M + 1 min, as one frame
        const otherKeys = {}
        for (let i = 0; i < 32; i++) {
            const code = `00${i}`.slice(-2)
            otherKeys[`zz${code}_USD`] = {[M + minute]: itemOf(`zz${code}`, 'USD')}
        }
        tm.addSyncData(peerX, otherKeys)

        tm.addSyncData(peerX, {[key]: {[M]: itemOf('exchanges', 'USD')}})
        //X's report of M comes after the other keys, then its report of M + 1 min, then the backfill of the last minutes in a second frame
        tm.addSyncData(peerX, {[key]: {[M + minute]: itemOf('exchanges', 'USD')}})
        const backfill = {}
        for (const ts of [...held, M, M + minute])
            backfill[ts] = itemOf('exchanges', 'USD')
        tm.addSyncData(peerX, {[key]: backfill})

        for (const ts of [...held, M, M + minute]) {
            expect(tm.__trades.hasData(peerX, key, ts)).toBe(true)
            expect(tm.__timestamps.get(ts).get(key).getDebugInfo().pubkeys).toContain(peerX)
        }
        expect(tm.__trades.__trades.get(peerX).getKeys()).toEqual([key])
    })

    test('with a config of 40 oracle keys, a peer that sends all 40 keeps all 40', () => {
        useConfig(40)
        const tm = new TradesManager()
        container.tradesManager = tm
        const data = {}
        const expected = []
        for (let i = 0; i < 40; i++) {
            const code = i === 0 ? 'USD' : `B${i}`
            data[`exchanges_${code}`] = {[M]: itemOf('exchanges', code)}
            expected.push(`exchanges_${code}`)
        }

        tm.addSyncData(peerX, data)

        expect(tm.__trades.__trades.get(peerX).getKeys().sort()).toEqual(expected.sort())
    })

    test('the key cap of a cache is never below the keys the config makes, and never below 32', () => {
        const map = new AssetsMap('exchanges', new Asset(2, 'USD'), [new Asset(2, 'BTC')])
        const wide = new Trades()
        wide.setMinKeyCap(40)
        const usual = new Trades()
        usual.setMinKeyCap(5)
        for (let i = 0; i < 41; i++) {
            wide.push(peerX, `k${i}`, map, M + i * minute, [[]])
            usual.push(peerX, `k${i}`, map, M + i * minute, [[]])
        }

        expect(wide.__trades.get(peerX).getKeys()).toHaveLength(40)
        expect(usual.__trades.get(peerX).getKeys()).toHaveLength(32)
    })
})

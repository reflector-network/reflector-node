/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const container = require('../../../src/domain/container')
const TradesManager = require('../../../src/domain/prices/trades-manager')
const dataSourcesManager = require('../../../src/domain/data-sources-manager')
const {addManager, removeManager} = require('../../../src/domain/subscriptions/subscriptions-data-manager')
const {stopTradesManagersAfterEach} = require('../../helpers/stop-trades-managers')

stopTradesManagersAfterEach(TradesManager)

const passphrase = 'Public Global Stellar Network ; September 2015'
const usdc = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const aqua = 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA'
const asset = (source, code) => new Asset(source === 'pubnet' ? 1 : 2, code)
const contractId = code => asset('pubnet', code).toOracleContractAsset(passphrase).code
//an oracle contract as the config holds it; `expired` names the listed assets that have expired
const oracle = (dataSource, baseCode, codes, expired = []) => ({
    contractId: `oracle-${dataSource}-${baseCode}`,
    type: ContractTypes.ORACLE,
    dataSource,
    baseAsset: asset(dataSource, baseCode),
    assets: codes.map(code => asset(dataSource, code)),
    expired
})
let manager
let originalSettings

/**
 * Makes the node run a config with these contracts. getAssets stands in for SettingsManager.getAssets: an expired
 * asset comes back as null
 * @param {object[]} contracts - oracle contracts
 */
function runConfig(contracts) {
    const byId = new Map(contracts.map(contract => [contract.contractId, contract]))
    container.settingsManager = {
        config: {contracts: byId},
        getAssets: contractId => byId.get(contractId).assets.map(a => (byId.get(contractId).expired.includes(a.code) ? null : a))
    }
}

//keeps a subscription; a side is written [source, code]
const subscribe = (id, base, quote) => manager.__subscriptions.set(BigInt(id), {
    id: BigInt(id),
    status: 0,
    base: {source: base[0], asset: asset(...base)},
    quote: {source: quote[0], asset: asset(...quote)}
})

/**
 * @returns {Object<string, string[]>} the asset codes the node fetches this minute, per source and base asset
 */
function fetched() {
    const tradesManager = new TradesManager()
    tradesManager.__loadDataForAssetMap = jest.fn()
    tradesManager.loadTradesData(7 * 60 * 1000)
    return Object.fromEntries(tradesManager.__loadDataForAssetMap.mock.calls
        .map(([map]) => [`${map.source}_${map.baseAsset.code}`, map.assets.map(a => a.code)]))
}

beforeEach(() => {
    originalSettings = container.settingsManager
    manager = addManager('subscriptions-contract')
    //what the node knows of its sources: the network passphrase of pubnet
    jest.spyOn(dataSourcesManager, 'getNetwork').mockImplementation(source => (source === 'pubnet' ? passphrase : null))
})

afterEach(() => {
    removeManager('subscriptions-contract')
    container.settingsManager = originalSettings
    jest.restoreAllMocks()
})

describe('the assets the node fetches for subscriptions', () => {
    test('1. an expired asset is fetched while a served subscription uses it, and not otherwise', () => {
        runConfig([oracle('exchanges', 'USD', ['BTC', 'XRP'], ['XRP'])])
        expect(fetched()).toEqual({exchanges_USD: ['BTC']})
        subscribe(1, ['exchanges', 'XRP'], ['exchanges', 'USD'])
        expect(fetched()).toEqual({exchanges_USD: ['BTC', 'XRP']})
    })

    test('2. a subscription that is not served adds nothing, not even its listed side', () => {
        runConfig([oracle('exchanges', 'USD', ['BTC'])])
        subscribe(1, ['exchanges', 'ETH'], ['exchanges', 'DOGE']) //neither side listed
        subscribe(2, ['forex', 'EUR'], ['forex', 'USD']) //a source no oracle of the config uses
        subscribe(3, ['exchanges', 'BTC'], ['forex', 'USD']) //the base asset of such a source
        expect(fetched()).toEqual({exchanges_USD: ['BTC']})
    })

    test('3. a thousand subscriptions that are not served leave the fetch as it is', () => {
        runConfig([oracle('exchanges', 'USD', ['BTC', 'ETH']), oracle('pubnet', usdc, ['XLM'])])
        subscribe(1, ['exchanges', 'ETH'], ['pubnet', 'XLM'])
        const before = fetched()
        expect(before).toEqual({exchanges_USD: ['BTC', 'ETH'], [`pubnet_${usdc}`]: ['XLM']})
        for (let i = 0; i < 1000; i++)
            subscribe(100 + i, ['exchanges', `Z${i}`], ['forex', `Q${i}`])
        expect(fetched()).toEqual(before)
    })

    test('4. a config update changes the fetch at the next minute, with the same subscriptions', () => {
        subscribe(1, ['exchanges', 'DOGE'], ['exchanges', 'USD'])
        runConfig([oracle('exchanges', 'USD', ['BTC'])])
        expect(fetched()).toEqual({exchanges_USD: ['BTC']})
        runConfig([oracle('exchanges', 'USD', ['BTC', 'DOGE'], ['DOGE'])]) //the update adds DOGE, expired in its oracle
        expect(fetched()).toEqual({exchanges_USD: ['BTC', 'DOGE']})
        runConfig([oracle('exchanges', 'USD', ['BTC'])]) //the next one removes it
        expect(fetched()).toEqual({exchanges_USD: ['BTC']})
    })

    test('5. a subscription asset is fetched against the base asset the oracles of its source have', () => {
        //an oracle priced in EUR: the subscription uses the fetch of the oracle, and no other base asset is fetched
        runConfig([oracle('exchanges', 'EUR', ['BTC', 'ETH'], ['ETH'])])
        subscribe(1, ['exchanges', 'ETH'], ['exchanges', 'EUR'])
        expect(fetched()).toEqual({exchanges_EUR: ['BTC', 'ETH']})
        //USD is not the base asset of this source, so this one is not served and adds nothing
        subscribe(2, ['exchanges', 'BTC'], ['exchanges', 'USD'])
        expect(fetched()).toEqual({exchanges_EUR: ['BTC', 'ETH']})
    })

    test('6. a subscription written in the other form is fetched as the asset the config lists', () => {
        runConfig([oracle('pubnet', usdc, [aqua, 'XLM'], [aqua])])
        expect(fetched()).toEqual({[`pubnet_${usdc}`]: ['XLM']})
        //both sides as contract ids: the listed asset is fetched under its own code, the base asset is not fetched
        subscribe(1, ['pubnet', contractId(aqua)], ['pubnet', contractId(usdc)])
        expect(fetched()).toEqual({[`pubnet_${usdc}`]: ['XLM', aqua]})
    })

    test('7. a source whose oracles have different base assets adds nothing for its subscriptions', () => {
        runConfig([oracle('exchanges', 'USD', ['BTC', 'XRP'], ['XRP']), oracle('exchanges', 'EUR', ['ETH'])])
        subscribe(1, ['exchanges', 'XRP'], ['exchanges', 'USD'])
        expect(fetched()).toEqual({exchanges_USD: ['BTC'], exchanges_EUR: ['ETH']})
    })
})

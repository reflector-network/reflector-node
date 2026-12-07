/*eslint-disable no-undef */
const {Asset, ContractTypes} = require('@reflector/reflector-shared')
const {getServedAssets, isServed, resolveSide, explainUnserved} = require('../../../src/domain/subscriptions/served-assets')

const passphrase = 'Public Global Stellar Network ; September 2015'
const usdc = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const aqua = 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA'
//an asset of a Stellar source has type 1, of any other source type 2
const asset = (source, code) => new Asset(['pubnet', 'futurenet'].includes(source) ? 1 : 2, code)
const contractId = code => asset('pubnet', code).toOracleContractAsset(passphrase).code
//an oracle as the config holds it: its source, its own base asset and the assets it lists
const oracle = (dataSource, base, codes, type = ContractTypes.ORACLE) =>
    ({type, dataSource, baseAsset: asset(dataSource, base), assets: codes.map(code => asset(dataSource, code))})
const config = contracts => ({contracts: new Map(contracts.map((contract, i) => [`C${i}`, contract]))})
//what the data sources manager answers: the passphrase of a Stellar source this node has
const networks = source => (source === 'pubnet' ? passphrase : null)
const side = (source, code) => ({source, asset: asset(source, code)})
//a side is written [source, code]
const subscription = (base, quote) => ({base: side(...base), quote: side(...quote)})
const served = (cfg, base, quote, getPassphrase = networks) => isServed(getServedAssets(cfg, getPassphrase), subscription(base, quote))
const explain = (cfg, base, quote) => explainUnserved(getServedAssets(cfg, networks), subscription(base, quote))

const cfg = config([
    oracle('exchanges', 'USD', ['BTC']),
    oracle('exchanges', 'USD', ['ETH', 'XLM'], ContractTypes.ORACLE_BEAM),
    oracle('pubnet', usdc, [aqua])
])

describe('which subscriptions a cluster config serves', () => {
    test('1. the assets an oracle or a beam lists, and the base asset of its source, are served', () => {
        expect(served(cfg, ['exchanges', 'BTC'], ['exchanges', 'ETH'])).toBe(true)
        expect(served(cfg, ['exchanges', 'USD'], ['exchanges', 'BTC'])).toBe(true)
        expect(served(cfg, ['pubnet', aqua], ['pubnet', usdc])).toBe(true)
        expect(served(cfg, ['exchanges', 'XLM'], ['pubnet', aqua])).toBe(true) //each side by its own source
    })

    test('2. an asset the config does not list is not served, on either side', () => {
        expect(served(cfg, ['exchanges', 'DOGE'], ['exchanges', 'USD'])).toBe(false)
        expect(served(cfg, ['exchanges', 'BTC'], ['exchanges', 'DOGE'])).toBe(false)
    })

    test('3. an asset is served for the source that lists it and for no other', () => {
        expect(served(cfg, ['pubnet', 'XLM'], ['pubnet', usdc])).toBe(false) //XLM is listed for exchanges only
    })

    test('4. a source no oracle or beam of the config uses is not served, its base asset included', () => {
        expect(served(cfg, ['forex', 'EUR'], ['forex', 'USD'])).toBe(false)
        expect(served(cfg, ['exchanges', 'BTC'], ['forex', 'USD'])).toBe(false)
        //a contract of another type does not make its source used
        const others = config([
            oracle('exchanges', 'USD', ['BTC']),
            oracle('forex', 'USD', ['EUR'], ContractTypes.SUBSCRIPTIONS),
            oracle('forex', 'USD', ['EUR'], ContractTypes.DAO)
        ])
        expect(getServedAssets(others, networks).has('forex')).toBe(false)
    })

    test('5. the base asset of a source is the one its oracles have, and nothing else', () => {
        const inEur = config([oracle('exchanges', 'EUR', ['BTC']), oracle('futurenet', 'XLM', [aqua])])
        expect(served(inEur, ['exchanges', 'BTC'], ['exchanges', 'EUR'])).toBe(true)
        expect(served(inEur, ['exchanges', 'BTC'], ['exchanges', 'USD'])).toBe(false)
        //a source needs no built-in base asset
        expect(served(inEur, ['futurenet', aqua], ['futurenet', 'XLM'])).toBe(true)
        //base assets written at the top of a config are not read
        const withTopLevel = {...inEur, baseAssets: new Map([['exchanges', asset('exchanges', 'USDT')]])}
        expect(served(withTopLevel, ['exchanges', 'BTC'], ['exchanges', 'USDT'])).toBe(false)
        expect(served(withTopLevel, ['exchanges', 'BTC'], ['exchanges', 'EUR'])).toBe(true)
    })

    test('6. a source whose oracles have different base assets is not served, whatever their order', () => {
        const contracts = [oracle('exchanges', 'USD', ['BTC']), oracle('exchanges', 'EUR', ['ETH']), oracle('pubnet', usdc, [aqua])]
        for (const mixed of [config(contracts), config([...contracts].reverse())]) {
            expect(served(mixed, ['exchanges', 'BTC'], ['exchanges', 'USD'])).toBe(false)
            expect(served(mixed, ['exchanges', 'ETH'], ['exchanges', 'EUR'])).toBe(false)
            expect(served(mixed, ['exchanges', 'BTC'], ['exchanges', 'ETH'])).toBe(false)
            expect(served(mixed, ['pubnet', aqua], ['pubnet', usdc])).toBe(true) //the other source is not affected
        }
        //a third oracle that agrees with the first does not bring the source back
        const three = config([oracle('exchanges', 'USD', ['BTC']), oracle('exchanges', 'EUR', ['ETH']), oracle('exchanges', 'USD', ['XLM'])])
        expect(served(three, ['exchanges', 'BTC'], ['exchanges', 'XLM'])).toBe(false)
    })

    test('7. a Stellar asset is served in either form, the base asset too', () => {
        expect(served(cfg, ['pubnet', contractId(aqua)], ['pubnet', usdc])).toBe(true)
        expect(served(cfg, ['pubnet', aqua], ['pubnet', contractId(usdc)])).toBe(true)
        const byContractId = config([oracle('pubnet', contractId(usdc), [contractId(aqua)])])
        expect(served(byContractId, ['pubnet', contractId(aqua)], ['pubnet', contractId(usdc)])).toBe(true)
        expect(served(byContractId, ['pubnet', aqua], ['pubnet', usdc])).toBe(true)
        //another asset stays unserved in both forms
        const other = 'yXLM:GARDNV3Q7YGT4AKSDF25LT32YSCCW4EV22Y2TV3I2PU2MMXJTEDL5T55'
        expect(served(cfg, ['pubnet', other], ['pubnet', usdc])).toBe(false)
        expect(served(cfg, ['pubnet', contractId(other)], ['pubnet', usdc])).toBe(false)
    })

    test('8. without a network passphrase an asset is served only as the config writes it, and nothing throws', () => {
        const failing = () => {
            throw new Error('no such source')
        }
        for (const getPassphrase of [() => null, failing]) {
            expect(served(cfg, ['pubnet', aqua], ['pubnet', usdc], getPassphrase)).toBe(true)
            expect(served(cfg, ['pubnet', contractId(aqua)], ['pubnet', usdc], getPassphrase)).toBe(false)
            expect(served(cfg, ['pubnet', aqua], ['pubnet', contractId(usdc)], getPassphrase)).toBe(false)
        }
    })

    test('9. the answer does not depend on the order of the contracts in the config', () => {
        const contracts = [oracle('exchanges', 'USD', ['BTC']), oracle('exchanges', 'USD', ['ETH']), oracle('forex', 'USD', ['EUR'])]
        const answers = c => [
            served(c, ['exchanges', 'BTC'], ['exchanges', 'ETH']),
            served(c, ['exchanges', 'ETH'], ['forex', 'EUR']),
            served(c, ['exchanges', 'DOGE'], ['exchanges', 'USD']),
            served(c, ['forex', 'USD'], ['forex', 'GBP'])
        ]
        expect(answers(config(contracts))).toEqual([true, true, false, false])
        expect(answers(config([...contracts].reverse()))).toEqual([true, true, false, false])
    })
})

describe('the asset of the config a subscription side stands for', () => {
    const [, , pubnetOracle] = [...cfg.contracts.values()]
    const servedAssets = getServedAssets(cfg, networks)

    test('10. a side in either form resolves to the asset as the config holds it, with the base asset of its source', () => {
        const expected = {source: 'pubnet', asset: pubnetOracle.assets[0], baseAsset: pubnetOracle.baseAsset}
        for (const code of [aqua, contractId(aqua)]) {
            const resolved = resolveSide(servedAssets, side('pubnet', code))
            expect(resolved).toEqual(expected)
            expect(resolved.asset).toBe(pubnetOracle.assets[0])
        }
    })

    test('11. a side that is the base asset resolves to the base asset itself, in either form', () => {
        for (const code of [usdc, contractId(usdc)]) {
            const resolved = resolveSide(servedAssets, side('pubnet', code))
            expect(resolved.asset).toBe(resolved.baseAsset)
            expect(resolved.baseAsset).toBe(pubnetOracle.baseAsset)
        }
        //also when an oracle of the source lists its own base asset
        const listsBase = getServedAssets(config([oracle('exchanges', 'USD', ['BTC', 'USD'])]), networks)
        const resolved = resolveSide(listsBase, side('exchanges', 'USD'))
        expect(resolved.asset).toBe(resolved.baseAsset)
    })

    test('12. a side that is not served resolves to null', () => {
        expect(resolveSide(servedAssets, side('pubnet', 'XLM'))).toBe(null)
        expect(resolveSide(servedAssets, side('forex', 'EUR'))).toBe(null)
    })

    test('13. the contract id of a subscription asset is worked out once, not in every round', () => {
        const byContractId = config([oracle('pubnet', usdc, [contractId(aqua)])])
        const kept = side('pubnet', aqua)
        const convert = jest.spyOn(kept.asset, 'toOracleContractAsset')
        for (let round = 0; round < 3; round++)
            expect(resolveSide(getServedAssets(byContractId, networks), kept).asset.code).toBe(contractId(aqua))
        expect(convert).toHaveBeenCalledTimes(1)
    })
})

describe('why a subscription is not served, for the log', () => {
    test('14. a served subscription has no reason; the first side that is not served is named', () => {
        expect(explain(cfg, ['exchanges', 'BTC'], ['exchanges', 'USD'])).toBe(null)
        expect(explain(cfg, ['pubnet', contractId(aqua)], ['pubnet', contractId(usdc)])).toBe(null)
        expect(explain(cfg, ['exchanges', 'BTC'], ['forex', 'USD']))
            .toEqual({side: 'quote', source: 'forex', asset: 'USD', reason: 'no price oracle of the config uses this source'})
        expect(explain(cfg, ['exchanges', 'DOGE'], ['exchanges', 'ZZZ']))
            .toEqual({side: 'base', source: 'exchanges', asset: 'DOGE', reason: 'the config does not list this asset for this source'})
    })

    test('15. a source whose oracles have different base assets is named as such', () => {
        const mixed = config([oracle('exchanges', 'USD', ['BTC']), oracle('exchanges', 'EUR', ['ETH'])])
        expect(explain(mixed, ['exchanges', 'BTC'], ['exchanges', 'USD']))
            .toEqual({side: 'base', source: 'exchanges', asset: 'BTC', reason: 'the price oracles of this source have different base assets'})
    })
})

/*eslint-disable no-undef */
const {Asset} = require('@reflector/reflector-shared')
const SubscriptionProcessor = require('../../../src/domain/subscriptions/subscriptions-processor')
const {getPricesForPair, readSidesData} = require('../../../src/domain/prices/price-manager')
const {logSubscriptionPrice} = require('../../../src/domain/prices/price-trail')
const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')

jest.mock('../../../src/domain/data-sources-manager', () => ({getNetwork: jest.fn()}))
jest.mock('../../../src/domain/prices/price-manager', () => ({
    getPricesForPair: jest.fn(),
    readSidesData: jest.fn()
}))
jest.mock('../../../src/domain/prices/price-trail', () => ({logSubscriptionPrice: jest.fn()}))
jest.mock('../../../src/domain/subscriptions/subscriptions-sync-data', () => jest.fn().mockImplementation(({syncData, timestamp}) => ({
    calculateHash: jest.fn().mockResolvedValue(),
    sign: jest.fn()
})))
jest.mock('../../../src/domain/container', () => ({
    settingsManager: {
        appConfig: {
            keypair: 'dummy-keypair'
        }
    }
}))

//what the one read of the round gives; the pricing only passes it on
const sidesData = new Map([['src_USD', {assets: [], rows: [], report: {}}]])

/**
 * @param {string[]} codes - asset codes an oracle of the source `src` lists; USD is the base asset of that source
 * @returns {object} what the processor reads of a cluster config
 */
function servingConfig(codes) {
    const oracle = {contractId: 'oracle', type: 'oracle', dataSource: 'src', baseAsset: new Asset(2, 'USD'), assets: codes.map(code => new Asset(2, code))}
    return {contracts: new Map([['oracle', oracle]])}
}

describe('SubscriptionProcessor', () => {
    let subscriptionManagerMock
    let processor
    const contractId = 'test-contract'
    const timestamp = Date.now()

    beforeEach(() => {
        subscriptionManagerMock = {
            processLastEvents: jest.fn().mockResolvedValue(),
            ensureWebhooksDecrypted: jest.fn().mockResolvedValue(),
            subscriptions: [],
            //the ids of the subscriptions active in the contract: here, those of the list the test gives
            get activeSubscriptionIds() {
                return new Set(this.subscriptions.filter(s => s.status === 0).map(s => String(s.id)))
            },
            lastSyncData: {
                getSyncDataCopy: jest.fn().mockReturnValue({})
            }
        }
        processor = new SubscriptionProcessor(contractId, subscriptionManagerMock)
        container.settingsManager.config = servingConfig(['BTC', 'ETH', 'EUR', 'XLM', 'DOGE'])
        getPricesForPair.mockReset()
        readSidesData.mockReset()
        readSidesData.mockResolvedValue(sidesData)
        logSubscriptionPrice.mockClear()
    })

    it('hands the bound it is given to the event processing unchanged (N-2)', async () => {
        const bound = reads => reads
        await processor.getSubscriptionActions(timestamp, bound)
        expect(subscriptionManagerMock.processLastEvents).toHaveBeenCalledTimes(1)
        expect(subscriptionManagerMock.processLastEvents.mock.calls[0][0]).toBe(bound)
    })

    it('returns no actions on a tick that made the full reload (N-1)', async () => {
        subscriptionManagerMock.processLastEvents.mockResolvedValue(true)
        subscriptionManagerMock.subscriptions = [{id: 1n, status: 0, lastCharge: 0}]
        await expect(processor.getSubscriptionActions(timestamp)).resolves.toBe(null)
        expect(getPricesForPair).not.toHaveBeenCalled()
        expect(logSubscriptionPrice).not.toHaveBeenCalled()
    })

    describe('one choice for the whole round', () => {
        const sub = (id, base, quote) => ({
            id,
            base: {source: 'src', asset: new Asset(2, base)},
            quote: {source: 'src', asset: new Asset(2, quote)},
            heartbeat: 10,
            threshold: 1000,
            lastCharge: 0,
            webhook: [],
            status: 0
        })

        it('all sides are read once, before the first subscription is priced', async () => {
            getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
            subscriptionManagerMock.subscriptions = [sub(1n, 'BTC', 'USD'), sub(2n, 'ETH', 'EUR'), sub(3n, 'BTC', 'EUR')]

            await processor.getSubscriptionActions(timestamp)

            expect(readSidesData).toHaveBeenCalledTimes(1)
            const [sides, readTimestamp] = readSidesData.mock.calls[0]
            expect(sides.map(({source, asset}) => `${source}:${asset.code}`))
                .toEqual(['src:BTC', 'src:USD', 'src:ETH', 'src:EUR', 'src:BTC', 'src:EUR'])
            expect(readTimestamp).toBe(timestamp)
            //the data is read after the webhooks of the served subscriptions are decrypted and before any price is asked for
            const [readOrder] = readSidesData.mock.invocationCallOrder
            expect(readOrder).toBeGreaterThan(subscriptionManagerMock.ensureWebhooksDecrypted.mock.invocationCallOrder[0])
            expect(readOrder).toBeLessThan(getPricesForPair.mock.invocationCallOrder[0])
            expect(getPricesForPair).toHaveBeenCalledTimes(3)
            for (const call of getPricesForPair.mock.calls)
                expect(call[3]).toBe(sidesData)
        })

        it('a node that lacks one side: getSubscriptionActions rejects, no charge is collected, the sync data is unchanged', async () => {
            const lacking = Object.assign(new Error('This node does not hold 1 samples of the chosen set'), {code: 'ROUND_DATA_NOT_HELD', lacking: 1})
            readSidesData.mockRejectedValue(lacking)
            subscriptionManagerMock.subscriptions = [sub(1n, 'BTC', 'USD')] //due for a charge: lastCharge is 0
            const SubscriptionsSyncData = require('../../../src/domain/subscriptions/subscriptions-sync-data')
            SubscriptionsSyncData.mockClear()

            await expect(processor.getSubscriptionActions(timestamp)).rejects.toBe(lacking)

            expect(getPricesForPair).not.toHaveBeenCalled()
            expect(logSubscriptionPrice).not.toHaveBeenCalled()
            //no container, so no charge and no event, and no sync data was copied, built or signed
            expect(subscriptionManagerMock.lastSyncData.getSyncDataCopy).not.toHaveBeenCalled()
            expect(SubscriptionsSyncData).not.toHaveBeenCalled()
        })

        it('the data is read through the reader the runner gives, and priced from what that reader gives', async () => {
            getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
            subscriptionManagerMock.subscriptions = [sub(1n, 'BTC', 'USD')]
            //the runner's reader may read more than once; the processor prices from what it gives in the end
            const laterData = new Map([['src_USD', {assets: [], rows: [], report: {}}]])
            const readData = jest.fn(async read => {
                await read()
                return laterData
            })

            await processor.getSubscriptionActions(timestamp, undefined, readData)

            expect(readData).toHaveBeenCalledTimes(1)
            expect(readSidesData).toHaveBeenCalledTimes(1)
            expect(readSidesData.mock.calls[0][1]).toBe(timestamp)
            expect(getPricesForPair.mock.calls[0][3]).toBe(laterData)
        })

        it('a reader that gives null: getSubscriptionActions gives false, no charge is collected, the sync data is not read', async () => {
            subscriptionManagerMock.subscriptions = [sub(1n, 'BTC', 'USD')] //due for a charge: lastCharge is 0
            const SubscriptionsSyncData = require('../../../src/domain/subscriptions/subscriptions-sync-data')
            SubscriptionsSyncData.mockClear()

            await expect(processor.getSubscriptionActions(timestamp, undefined, () => Promise.resolve(null))).resolves.toBe(false)

            expect(getPricesForPair).not.toHaveBeenCalled()
            expect(subscriptionManagerMock.lastSyncData.getSyncDataCopy).not.toHaveBeenCalled()
            expect(SubscriptionsSyncData).not.toHaveBeenCalled()
        })

        it('no served subscription: nothing is read and the tick goes on', async () => {
            subscriptionManagerMock.subscriptions = [sub(1n, 'ZZZ', 'USD')] //the config does not list ZZZ

            const result = await processor.getSubscriptionActions(timestamp)

            expect(readSidesData).not.toHaveBeenCalled()
            expect(getPricesForPair).not.toHaveBeenCalled()
            expect(result.events).toHaveLength(0)
            expect(result.charges).toHaveLength(0)
            expect(result.syncData).toBeDefined()
        })
    })

    it('should process no subscriptions if none are active', async () => {
        subscriptionManagerMock.subscriptions = [
            {status: 1}, //inactive
            {status: 2}  //inactive
        ]
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.events).toHaveLength(0)
        expect(result.charges).toHaveLength(0)
    })

    it('should add a charge if lastCharge is more than a day ago', async () => {
        const sub = {
            id: 1n,
            base: {source: 'src', asset: {code: 'USD'}},
            quote: {source: 'src', asset: {code: 'EUR'}},
            heartbeat: 10,
            threshold: 1000,
            lastCharge: timestamp - (24 * 60 * 60 * 1000 + 1),
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.charges).toContain(sub.id)
    })

    it('should add an event if price diff exceeds threshold', async () => {
        const sub = {
            id: 2n,
            base: {source: 'src', asset: {code: 'BTC'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 10,
            threshold: 10,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        subscriptionManagerMock.lastSyncData.getSyncDataCopy.mockReturnValue({
            [sub.id]: {lastPrice: '1000', lastNotification: timestamp}
        })
        getPricesForPair.mockResolvedValue({price: 1200n, decimals: 7})
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.events.length).toBe(1)
        expect(result.events[0].id).toBe(sub.id)
        expect(logSubscriptionPrice).toHaveBeenCalledWith(
            expect.objectContaining({subscriptionId: 2n, timestamp, price: 1200n, calculated: 1200n}))
    })

    it('a failing price trail record does not stand between a notification and its sync data', async () => {
        const sub = {
            id: 7n,
            base: {source: 'src', asset: {code: 'BTC'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 10,
            threshold: 10,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        //the container works on this copy in place
        const syncData = {[sub.id]: {lastPrice: '1000', lastNotification: timestamp - 60 * 1000}}
        subscriptionManagerMock.lastSyncData.getSyncDataCopy.mockReturnValue(syncData)
        getPricesForPair.mockResolvedValue({price: 1200n, decimals: 7})
        //the real record never throws; this one does, so the test pins the order whatever the log call does
        logSubscriptionPrice.mockImplementationOnce(() => {
            throw new Error('log failed')
        })
        logger.error.mockClear()

        const result = await processor.getSubscriptionActions(timestamp)

        expect(result.events.length).toBe(1)
        expect(syncData[sub.id]).toEqual({lastNotification: timestamp, lastPrice: '1200'})
        //the throw reaches the subscription's own try/catch, after the sync data was updated
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect(logger.error.mock.calls[0][0].err.message).toBe('log failed')
        logger.error.mockClear()
    })

    it('writes no price trail for a subscription that does not fire', async () => {
        const sub = {
            id: 6n,
            base: {source: 'src', asset: {code: 'BTC'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 10,
            threshold: 10,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        subscriptionManagerMock.lastSyncData.getSyncDataCopy.mockReturnValue({
            [sub.id]: {lastPrice: '1000', lastNotification: timestamp}
        })
        //the price is computed every tick, but it moved less than the threshold and the heartbeat is not due
        getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
        const result = await processor.getSubscriptionActions(timestamp)
        expect(getPricesForPair).toHaveBeenCalledTimes(1)
        expect(result.events.length).toBe(0)
        expect(logSubscriptionPrice).not.toHaveBeenCalled()
    })

    it('should add an event if heartbeat time has passed', async () => {
        const sub = {
            id: 3n,
            base: {source: 'src', asset: {code: 'ETH'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 1, //1 minute
            threshold: 1000,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        subscriptionManagerMock.lastSyncData.getSyncDataCopy.mockReturnValue({
            [sub.id]: {lastPrice: '1000', lastNotification: timestamp - 2 * 60 * 1000}
        })
        //no price this minute: the heartbeat notification carries the previous one
        const trail = {base: {asset: 'ETH', source: 'src', rule: 'volume', price: 0n, sources: []}, quote: {fixed: true, asset: 'USD'}}
        getPricesForPair.mockResolvedValue({price: 0n, decimals: 7, trail})
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.events.length).toBe(1)
        expect(result.events[0].id).toBe(sub.id)
        expect(logSubscriptionPrice).toHaveBeenCalledTimes(1)
        expect(logSubscriptionPrice).toHaveBeenCalledWith({contractId, subscriptionId: 3n, timestamp, price: 1000n, calculated: 0n, trail})
    })

    it('should handle errors in processing subscriptions gracefully', async () => {
        const sub = {
            id: 4n,
            base: {source: 'src', asset: {code: 'XLM'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 10,
            threshold: 1000,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        getPricesForPair.mockRejectedValue(new Error('Price fetch failed'))
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.events.length).toBe(0)
        expect(result.charges.length).toBe(0)
    })

    it('should use default syncData if lastSyncData is missing', async () => {
        subscriptionManagerMock.lastSyncData = undefined
        const sub = {
            id: 5n,
            base: {source: 'src', asset: {code: 'DOGE'}},
            quote: {source: 'src', asset: {code: 'USD'}},
            heartbeat: 10,
            threshold: 0,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
        subscriptionManagerMock.subscriptions = [sub]
        getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
        const result = await processor.getSubscriptionActions(timestamp)
        expect(result.events.length).toBe(1)
    })

    describe('only the subscriptions the config serves', () => {
        const minute = 60 * 1000
        const day = 24 * 60 * minute
        const notServed = level => logger[level].mock.calls.map(([entry]) => entry).filter(entry => entry?.msg === 'Subscription is not served')
        const line = (subscriptionId, rest) => ({msg: 'Subscription is not served', contract: contractId, subscriptionId, ...rest})
        //an active subscription on code/USD of the source `src`, due for a charge and for a heartbeat notification
        const due = (id, code) => ({
            id,
            base: {source: 'src', asset: new Asset(2, code)},
            quote: {source: 'src', asset: new Asset(2, 'USD')},
            heartbeat: 5,
            threshold: 1000,
            lastCharge: timestamp - day,
            webhook: [],
            status: 0
        })
        const charged = async tick => (await processor.getSubscriptionActions(tick)).charges

        beforeEach(() => {
            logger.info.mockClear()
            logger.warn.mockClear()
            getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
        })

        it('1. a subscription that is not served gets no charge, no price and no notification', async () => {
            const served = due(1n, 'BTC')
            subscriptionManagerMock.subscriptions = [served, due(2n, 'ZZZ')]

            const result = await processor.getSubscriptionActions(timestamp)

            expect(result.charges).toEqual([1n])
            expect(result.events.map(event => event.id)).toEqual([1n])
            //each side goes to the pricing as the asset the config holds, with the base asset of its source
            const oracle = container.settingsManager.config.contracts.get('oracle')
            expect(getPricesForPair.mock.calls).toEqual([[
                {source: 'src', asset: oracle.assets[0], baseAsset: oracle.baseAsset},
                {source: 'src', asset: oracle.baseAsset, baseAsset: oracle.baseAsset},
                timestamp,
                sidesData
            ]])
            expect(getPricesForPair.mock.calls[0][1].asset).toBe(oracle.baseAsset)
            expect(logSubscriptionPrice).toHaveBeenCalledTimes(1)
        })

        it('2. a config update changes what is served at the next tick, with the same subscriptions', async () => {
            subscriptionManagerMock.subscriptions = [due(1n, 'BTC'), due(2n, 'ZZZ')]

            expect(await charged(timestamp)).toEqual([1n])
            container.settingsManager.config = servingConfig(['BTC', 'ZZZ']) //the update adds ZZZ
            expect(await charged(timestamp + minute)).toEqual([1n, 2n])
            container.settingsManager.config = servingConfig(['ZZZ']) //the next one removes BTC
            expect(await charged(timestamp + 2 * minute)).toEqual([2n])
        })

        it('3. a subscription not served for 30 days is handed to the charge once the config serves it', async () => {
            subscriptionManagerMock.subscriptions = [{...due(2n, 'ZZZ'), lastCharge: timestamp - 30 * day}]

            expect(await charged(timestamp)).toEqual([])
            container.settingsManager.config = servingConfig(['ZZZ'])
            expect(await charged(timestamp + minute)).toEqual([2n])
        })

        it('4. a round is decided against the config read when it starts', async () => {
            subscriptionManagerMock.subscriptions = [due(1n, 'BTC'), due(2n, 'ETH')]
            getPricesForPair.mockImplementation(() => {
                container.settingsManager.config = servingConfig([]) //a config that arrives while the round runs
                return Promise.resolve({price: 1000n, decimals: 7})
            })

            const result = await processor.getSubscriptionActions(timestamp)

            expect(result.charges).toEqual([1n, 2n])
            expect(result.events.map(event => event.id)).toEqual([1n, 2n])
        })

        it('5. it is logged once while it stays not served, and again after it was served in between', async () => {
            subscriptionManagerMock.subscriptions = [due(1n, 'BTC'), due(2n, 'ZZZ')]

            await processor.getSubscriptionActions(timestamp)
            await processor.getSubscriptionActions(timestamp + minute)
            expect(notServed('info'))
                .toEqual([line('2', {side: 'base', source: 'src', asset: 'ZZZ', reason: 'the config does not list this asset for this source'})])

            container.settingsManager.config = servingConfig(['BTC', 'ZZZ'])
            await processor.getSubscriptionActions(timestamp + 2 * minute)
            container.settingsManager.config = servingConfig(['BTC'])
            await processor.getSubscriptionActions(timestamp + 3 * minute)
            expect(notServed('info')).toHaveLength(2)
            expect(notServed('warn')).toHaveLength(0)
        })

        it('6. a listed Stellar asset written in the other form is served: priced as the config lists it, reported as it was written', async () => {
            const passphrase = 'Public Global Stellar Network ; September 2015'
            require('../../../src/domain/data-sources-manager').getNetwork.mockImplementation(source => (source === 'pubnet' ? passphrase : undefined))
            const aqua = new Asset(1, 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA')
            const usdc = new Asset(1, 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
            const aquaContractId = aqua.toOracleContractAsset(passphrase).code
            const usdcContractId = usdc.toOracleContractAsset(passphrase).code
            container.settingsManager.config = {contracts: new Map([['oracle', {type: 'oracle', dataSource: 'pubnet', baseAsset: usdc, assets: [aqua]}]])}
            subscriptionManagerMock.subscriptions = [{
                ...due(7n, 'BTC'),
                base: {source: 'pubnet', asset: new Asset(1, aquaContractId)},
                quote: {source: 'pubnet', asset: new Asset(1, usdcContractId)}
            }]

            const result = await processor.getSubscriptionActions(timestamp)

            expect(result.charges).toEqual([7n])
            expect(getPricesForPair.mock.calls).toEqual([[
                {source: 'pubnet', asset: aqua, baseAsset: usdc},
                {source: 'pubnet', asset: usdc, baseAsset: usdc},
                timestamp,
                sidesData
            ]])
            expect(getPricesForPair.mock.calls[0][0].asset).toBe(aqua)
            expect(getPricesForPair.mock.calls[0][1].asset).toBe(usdc)
            //the notification names the assets as the subscriber wrote them
            expect(result.events.map(event => [event.update.base, event.update.quote]))
                .toEqual([[{source: 'pubnet', asset: aquaContractId}, {source: 'pubnet', asset: usdcContractId}]])
            expect([...notServed('warn'), ...notServed('info')]).toEqual([])
        })

        it('7. an asset that has expired in its oracle is still served', async () => {
            //what SettingsManager.getAssets answers once every asset of the oracle has expired; the round must not ask it
            container.settingsManager.getAssets = jest.fn(() => [null, null, null, null, null])
            subscriptionManagerMock.subscriptions = [due(1n, 'BTC')]
            try {
                expect(await charged(timestamp)).toEqual([1n])
                expect(container.settingsManager.getAssets).not.toHaveBeenCalled()
            } finally {
                delete container.settingsManager.getAssets
            }
        })

        it('8. the webhooks of the served subscriptions, and of no other, are decrypted before the round uses them', async () => {
            const served = {...due(1n, 'BTC'), webhook: null}
            const other = {...due(2n, 'ZZZ'), webhook: null}
            subscriptionManagerMock.subscriptions = [served, other]
            subscriptionManagerMock.ensureWebhooksDecrypted.mockImplementation(subscriptions => {
                for (const subscription of subscriptions)
                    subscription.webhook = [{url: 'https://hook.example'}]
                return Promise.resolve()
            })

            const result = await processor.getSubscriptionActions(timestamp)

            expect(subscriptionManagerMock.ensureWebhooksDecrypted.mock.calls).toEqual([[[served]]])
            expect(result.events.map(event => event.webhook)).toEqual([[{url: 'https://hook.example'}]])
            expect(other.webhook).toBeNull()
        })
    })

    describe('a subscription that has had no price yet', () => {
        const minute = 60 * 1000
        const day = 24 * 60 * minute
        const noPrice = {price: 0n, decimals: 7}
        //an active subscription on BTC/USD of the source `src`, due for a charge
        const subscription = id => ({
            id,
            base: {source: 'src', asset: new Asset(2, 'BTC')},
            quote: {source: 'src', asset: new Asset(2, 'USD')},
            heartbeat: 5,
            threshold: 10,
            lastCharge: timestamp - day,
            webhook: [],
            status: 0
        })
        //the prices and previous prices a round notifies
        const notified = async tick => (await processor.getSubscriptionActions(tick)).events
            .map(event => [event.update.price, event.update.prevPrice])
        let syncData

        beforeEach(() => {
            //the container works on this copy in place, so it carries over from one round to the next
            syncData = {}
            subscriptionManagerMock.lastSyncData.getSyncDataCopy.mockImplementation(() => syncData)
            subscriptionManagerMock.subscriptions = [subscription(1n)]
        })

        it('1. it is not notified in a round that has no price for it, and it is still handed to the charge', async () => {
            getPricesForPair.mockResolvedValue(noPrice)

            const result = await processor.getSubscriptionActions(timestamp)

            expect(result.events).toEqual([])
            expect(syncData).toEqual({})
            expect(logSubscriptionPrice).not.toHaveBeenCalled()
            expect(result.charges).toEqual([1n])
        })

        it('2. its first notification carries the first price it gets, and nothing follows while that price stands', async () => {
            getPricesForPair
                .mockResolvedValueOnce(noPrice)
                .mockResolvedValueOnce(noPrice)
                .mockResolvedValue({price: 1200n, decimals: 7})

            const rounds = []
            for (let round = 0; round < 4; round++)
                rounds.push(await notified(timestamp + round * minute))

            expect(rounds).toEqual([[], [], [['1200', '0']], []])
            expect(syncData).toEqual({1: {lastNotification: timestamp + 2 * minute, lastPrice: '1200'}})
        })

        it('3. one that an earlier release notified with 0 stays silent at its heartbeat until it gets a price', async () => {
            syncData = {1: {lastNotification: timestamp - 10 * minute, lastPrice: '0'}}
            getPricesForPair.mockResolvedValueOnce(noPrice).mockResolvedValue({price: 1200n, decimals: 7})

            expect(await notified(timestamp)).toEqual([])
            expect(syncData).toEqual({1: {lastNotification: timestamp - 10 * minute, lastPrice: '0'}})
            expect(await notified(timestamp + minute)).toEqual([['1200', '0']])
        })

        it('4. one on an asset the cluster does not quote yet: its webhook gets one trigger, with the first price', async () => {
            //ZZZ is not in the config of the first round; the update of the second round lists it
            const waiting = {...subscription(2n), base: {source: 'src', asset: new Asset(2, 'ZZZ')}, lastCharge: timestamp, webhook: null}
            subscriptionManagerMock.subscriptions = [waiting]
            subscriptionManagerMock.ensureWebhooksDecrypted.mockImplementation(subscriptions => {
                for (const served of subscriptions)
                    served.webhook = [{url: 'https://hook.example'}]
                return Promise.resolve()
            })
            //the asset is expired in its oracle, which the round does not ask; a price comes with the third round
            container.settingsManager.getAssets = jest.fn(() => [null])
            getPricesForPair.mockResolvedValueOnce(noPrice).mockResolvedValue({price: 1200n, decimals: 7})

            const triggers = []
            try {
                for (let round = 0; round < 4; round++) {
                    if (round === 1)
                        container.settingsManager.config = servingConfig(['ZZZ'])
                    const {events} = await processor.getSubscriptionActions(timestamp + round * minute)
                    triggers.push(events.map(({webhook, update}) => ({webhook, price: update.price, prevPrice: update.prevPrice})))
                }
                expect(container.settingsManager.getAssets).not.toHaveBeenCalled()
            } finally {
                delete container.settingsManager.getAssets
            }

            //not served, then served without a price, then the first price, then nothing while it stands
            expect(triggers).toEqual([[], [], [{webhook: [{url: 'https://hook.example'}], price: '1200', prevPrice: '0'}], []])
            expect(getPricesForPair).toHaveBeenCalledTimes(3) //no price is asked for a subscription that is not served
            expect(waiting.webhook).toEqual([{url: 'https://hook.example'}])
        })
    })
})
describe('the sync map keeps the entries of active subscriptions only', () => {
    const SubscriptionsSyncData = require('../../../src/domain/subscriptions/subscriptions-sync-data')
    const RealSyncData = jest.requireActual('../../../src/domain/subscriptions/subscriptions-sync-data')
    const contractId = 'test-contract'
    const timestamp = 1_700_000_000_000
    const entry = {lastNotification: timestamp, lastPrice: '1000'}

    function served(id, source = 'src') {
        return {
            id,
            base: {source, asset: new Asset(2, 'BTC')},
            quote: {source, asset: new Asset(2, 'USD')},
            heartbeat: 10,
            threshold: 100000,
            lastCharge: timestamp,
            webhook: [],
            status: 0
        }
    }

    /**
     * @param {object} agreed - the agreed map the node holds
     * @param {string[]} activeIds - ids the contract has active
     * @param {object[]} subscriptions - the subscriptions the node itself lists
     * @returns {object} a manager as the processor reads it
     */
    function manager(agreed, activeIds, subscriptions) {
        return {
            processLastEvents: jest.fn().mockResolvedValue(),
            ensureWebhooksDecrypted: jest.fn().mockResolvedValue(),
            subscriptions,
            activeSubscriptionIds: new Set(activeIds),
            lastSyncData: {getSyncDataCopy: jest.fn(() => ({...agreed}))}
        }
    }

    /**
     * @param {object} mock - manager the processor reads
     * @returns {Promise<object>} the map the node's next item holds
     */
    async function nextMap(mock) {
        SubscriptionsSyncData.mockClear()
        await new SubscriptionProcessor(contractId, mock).getSubscriptionActions(timestamp)
        return SubscriptionsSyncData.mock.calls.at(-1)[0].syncData
    }

    beforeEach(() => {
        container.settingsManager.config = servingConfig(['BTC'])
        getPricesForPair.mockReset()
        readSidesData.mockReset()
        readSidesData.mockResolvedValue(sidesData)
        getPricesForPair.mockResolvedValue({price: 1000n, decimals: 7})
    })

    it('cancelled and suspended entries are gone from the next item; an active subscription that is not served keeps its entry', async () => {
        //1 is active and served, 2 is active but its source has no oracle in the config, 3 and 4 are cancelled or suspended
        const unserved = served(2n, 'other')
        const map = await nextMap(manager({1: entry, 2: entry, 3: entry, 4: entry}, ['1', '2'], [served(1n), unserved]))
        expect(Object.keys(map).sort()).toEqual(['1', '2'])
    })

    it('1. an agreed map with 10 cancelled entries and 5 active gives an item of 5 entries', async () => {
        const agreed = {}
        for (let i = 1; i <= 15; i++)
            agreed[i] = entry
        const active = [1, 2, 3, 4, 5]
        const map = await nextMap(manager(agreed, active.map(String), active.map(id => served(BigInt(id)))))
        expect(Object.keys(map)).toHaveLength(5)
    })

    it('2. two nodes that differ only in their data sources sign the same item', async () => {
        const forex = served(2n, 'forex')
        const agreed = {1: entry, 2: entry, 3: entry}
        //the config serves the forex subscription too; it is not due, its entry holds the current price
        const forexOracle = {contractId: 'fx', type: 'oracle', dataSource: 'forex', baseAsset: new Asset(2, 'USD'), assets: [new Asset(2, 'BTC')]}
        container.settingsManager.config.contracts.set('fx', forexOracle)
        //the node with a forex provider lists both subscriptions, the one without lists only the first; both read the
        //same events, so both have the same ids active
        const withProvider = await nextMap(manager(agreed, ['1', '2'], [served(1n), forex]))
        const withoutProvider = await nextMap(manager(agreed, ['1', '2'], [served(1n)]))
        const hash = async syncData => {
            const item = new RealSyncData({syncData, timestamp})
            await item.calculateHash()
            return item.hashBase64
        }
        expect(await hash(withProvider)).toBe(await hash(withoutProvider))
        expect(Object.keys(withProvider).sort()).toEqual(['1', '2'])
    })

    it('a suspended subscription brought back by a deposit has no entry', async () => {
        //suspended: the tick drops its entry
        const whileSuspended = await nextMap(manager({1: entry, 5: entry}, ['1'], [served(1n)]))
        expect(Object.keys(whileSuspended)).toEqual(['1'])
        //brought back: it starts over, so its first notification has no previous price
        const back = manager(whileSuspended, ['1', '5'], [served(1n), served(5n)])
        const {events} = await new SubscriptionProcessor(contractId, back).getSubscriptionActions(timestamp)
        const first = events.find(event => event.id === 5n)
        expect(first.update.prevPrice).toBe('0')
    })
})

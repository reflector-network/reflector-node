const {buildOracleInitTransaction, isTimestampValid, buildOraclePriceUpdateTransaction, getOracleContractState, firstAttemptTimeout, ContractTypes, normalizeTimestamp, getContractEntries, Asset} = require('@reflector/reflector-shared')
const statisticsManager = require('../statistics-manager')
const container = require('../container')
const {getPricesForContract} = require('../prices/price-manager')
const {logFeedPrices} = require('../prices/price-trail')
const logger = require('../../logger')
const {getAccount, withDeadline} = require('../../utils')
const {getPriceDiff, limitPriceStep} = require('../../utils/price-utils')
const {roundSyncDelay} = require('../sync-delays')
const RunnerBase = require('./runner-base')
const {getRetryTimes} = require('./round-read-retry')
const {withPreBuildDeadline, tradesDataNotFoundCode, dataNotHeldCode} = RunnerBase

const DEFAULT_CACHE_SIZE = 3
//the contract keeps at most 255 price updates, so the history window is at most 255 timeframes
const MAX_PRICES_CACHE_SIZE = 255
const minute = 60 * 1000
//how long attempt 2 waits for the chain to say whether the round landed; no answer counts as not landed
const roundOnChainTimeout = 5_000

class OracleRunner extends RunnerBase {
    constructor(contractId, type) {
        if (!contractId)
            throw new Error('contractId is required')
        super(contractId)
        this.__oracleType = type
    }

    __lastLoadedEntries = new Map()

    __historyLoadFailed = false

    /**
     * The timestamp of the round whose history the last successful load was made for, so that the second attempt of a
     * round does not load it again
     * @type {number|null}
     */
    __historyLoadedFor = null

    /**
     * Whether the last contract state this runner read showed the contract initialized; false until one is read
     * @type {boolean}
     */
    __isInitialized = false

    async __workerFn(timestamp) {
        const contractConfig = this.__getCurrentContract()

        const {settingsManager} = container

        const {timeframe, admin, fee: baseFee} = contractConfig

        //cluster network data
        const {networkPassphrase: network, sorobanRpc} = settingsManager.getBlockchainConnectorSettings()

        //get account info and contract state under one shared budget
        const [sourceAccount, contractState] = await withPreBuildDeadline((async () => {
            const account = await getAccount(admin, sorobanRpc)
            const state = await getOracleContractState(
                this.contractId,
                sorobanRpc,
                account,
                {
                    networkPassphrase: network,
                    fee: baseFee,
                    timebounds: {minTime: 0, maxTime: 0}
                }
            )
            return [account, state]
        })())

        const protocol = contractState.protocol || (contractState.version >= 6 ? 2 : 1)
        //before the expiry check and the build below: both read the round length, which depends on it
        this.__isInitialized = !!contractState.isInitialized

        logger.trace({msg: 'Contract state', lastTimestamp: Number(contractState.lastTimestamp), initialized: contractState.isInitialized, ...this.__contractInfo})
        statisticsManager.setLastOracleData(
            this.contractId,
            Number(contractState.lastTimestamp),
            contractState.isInitialized,
            this.__contractType
        )
        settingsManager.setAssetExpiration(this.contractId, contractState.expiration)
        const assets = settingsManager.getAssets(this.contractId, timestamp)
        //evaluated once, so the skip log below reports exactly what the guard saw; __isTxExpired reads the clock
        const timestampValid = isTimestampValid(timestamp, timeframe)
        const txExpired = this.__isTxExpired(timestamp, this.__delay)
        const activeAssets = assets.filter(a => !!a).length

        let updateTxBuilder = null
        //set with the price update only: a rejected init transaction stays final
        let canBuildAgain = null
        //set with the price update only: an init transaction is built the same way in every attempt
        let prepareAttempt = null
        if (!contractState.isInitialized) {
            updateTxBuilder = async (account, fee, maxTime) => await buildOracleInitTransaction({
                account,
                network,
                sorobanRpc,
                config: contractConfig,
                fee,
                maxTime,
                decimals: settingsManager.getDecimals(this.contractId),
                cacheSize: contractConfig.cacheSize ?? DEFAULT_CACHE_SIZE,
                protocol
            })
        } else if (timestampValid
            && contractState.lastTimestamp < timestamp
            && !txExpired
            && activeAssets > 0) {

            const syncTimestamp = timestamp + this.__delay
            let prices = null
            let lacksData = false
            try {
                prices = await this.__calcRoundPrices(timestamp, assets, timeframe, true)
            } catch (err) {
                //past attempt 1 the error goes to the worker, which writes the warning
                if (err?.code !== dataNotHeldCode || Date.now() >= syncTimestamp + firstAttemptTimeout)
                    throw err
                //this node signs nothing in attempt 1 and reads again in attempt 2. The history is loaded now, so that
                //attempt 2 does not spend its time on it
                lacksData = true
                this.__warnDataNotHeld(timestamp, err)
                await this.__loadHistoryEarly(timestamp, timeframe)
            }
            if (!lacksData && !prices)
                return false //no prices to update

            const buildUpdate = roundPrices => async (account, fee, maxTime) => await buildOraclePriceUpdateTransaction({
                account,
                network,
                sorobanRpc,
                admin,
                prices: roundPrices,
                timestamp,
                contractId: this.contractId,
                fee,
                maxTime,
                protocol
            })
            updateTxBuilder = prices ? buildUpdate(prices) : null
            prepareAttempt = async (submitAttempt, hasSigned) =>
                await this.__prepareSecondRead(timestamp, assets, timeframe, sorobanRpc, hasSigned, buildUpdate)
            //the words go into the warning of the build that is built again
            canBuildAgain = async () => await this.__isRoundNotOnChain(timestamp, sorobanRpc) && 'the round is not on chain yet'
        } else {
            //name the guard that stopped the update; a silent skip here would be indistinguishable from a healthy idle tick
            logger.debug({
                msg: 'No oracle update for this tick',
                ...this.__contractInfo,
                timestamp,
                timestampValid,
                lastTimestamp: Number(contractState.lastTimestamp),
                txExpired,
                activeAssets
            })
            return false
        }

        const result = await this.__buildAndSubmitTransaction(
            updateTxBuilder,
            sourceAccount,
            baseFee,
            timestamp,
            this.__delay,
            canBuildAgain,
            prepareAttempt
        )

        //a round that attempt 2 passed over is not counted as processed by this node
        return !result?.skipped
    }

    /**
     * Reads the round's prices, applies the heartbeat and the thresholds, and writes the price trail. Both attempts use it
     * @param {number} timestamp - the round's timestamp
     * @param {Asset[]} assets - the contract's assets
     * @param {number} timeframe - contract timeframe in milliseconds
     * @param {boolean} useRetryGrid - whether a read that finds no data is repeated on the retry grid (attempt 1); attempt 2
     * reads once, without waiting, and takes the on-chain price history loaded earlier in the round
     * @returns {Promise<bigint[]|null>} the prices to publish, or null when there is nothing to publish
     * @throws {Error} with the code of getPricesForContract when this node lacks the round's data
     */
    async __calcRoundPrices(timestamp, assets, timeframe, useRetryGrid) {
        const {prices: calculated, trail} = useRetryGrid
            ? await this.__readPrices(timestamp)
            : await getPricesForContract(this.contractId, timestamp)
        const prices = await this.__getPricesToUpdate(
            [...calculated],
            timestamp,
            container.settingsManager.getPriceHeartbeat(),
            timeframe,
            assets,
            !useRetryGrid
        )
        //log only: written also when nothing is published below
        const last = this.__getLastOnChainPrices(assets.length).map(reference => reference?.price || 0n)
        logFeedPrices(this.contractId, timestamp, trail, calculated, prices, last)
        if (prices.filter(price => price !== 0n).length === 0) {
            logger.trace({msg: 'No prices to update', contract: this.contractId, timestamp})
            return null
        }
        return prices
    }

    /**
     * Gives the build function of attempt 2. A node that signed nothing in attempt 1 first asks whether the round landed
     * @param {number} timestamp - the round's timestamp
     * @param {Asset[]} assets - the contract's assets
     * @param {number} timeframe - contract timeframe in milliseconds
     * @param {string[]} sorobanRpc - soroban rpc urls
     * @param {boolean} hasSigned - whether attempt 1 set a pending transaction, so this node signed and sent its signature
     * @param {function(bigint[]): function} buildUpdate - gives the build function for the prices
     * @returns {Promise<function|null|false>} null when this node builds nothing in attempt 2, false when it builds
     * nothing because the round is on chain
     * @throws {Error} when this node still lacks the data of a round that is not on chain
     */
    async __prepareSecondRead(timestamp, assets, timeframe, sorobanRpc, hasSigned, buildUpdate) {
        if (!hasSigned && !await this.__isRoundNotOnChainInTime(timestamp, sorobanRpc)) {
            logger.debug({msg: 'The round is already on chain; attempt 2 is not needed', ...this.__contractInfo, timestamp})
            return false
        }
        let prices
        try {
            prices = await this.__calcRoundPrices(timestamp, assets, timeframe, false)
        } catch (err) {
            //the other nodes landed the round meanwhile: not a fault of this node
            if (err?.code === dataNotHeldCode && !await this.__isRoundNotOnChainInTime(timestamp, sorobanRpc))
                return false
            throw err
        }
        if (!prices)
            return null
        logger.info({msg: 'Attempt 2 is priced from a second read', ...this.__contractInfo, timestamp})
        return buildUpdate(prices)
    }

    /**
     * Asks the chain whether the round is missing, for at most roundOnChainTimeout
     * @param {number} timestamp - the round's timestamp
     * @param {string[]} sorobanRpc - soroban rpc urls
     * @returns {Promise<boolean>} false only when the chain says the round landed; an error or no answer gives true
     */
    async __isRoundNotOnChainInTime(timestamp, sorobanRpc) {
        try {
            return await withDeadline(this.__isRoundNotOnChain(timestamp, sorobanRpc), roundOnChainTimeout, 'The chain did not answer in time.')
        } catch (err) {
            logger.debug({msg: 'The chain gave no answer about the round', ...this.__contractInfo, timestamp, reason: err?.message})
            return true
        }
    }

    /**
     * A node that lacks the data of the round loads the on-chain price history before attempt 2. A failed load is not an
     * error of the round: attempt 2 loads it again
     * @param {number} timestamp - the round's timestamp
     * @param {number} timeframe - contract timeframe in milliseconds
     * @returns {Promise<void>}
     */
    async __loadHistoryEarly(timestamp, timeframe) {
        try {
            await this.__loadPriceUpdateHistory(timestamp, timeframe, container.settingsManager.getPriceHeartbeat())
        } catch (err) {
            logger.debug({msg: 'Price history not loaded early; attempt 2 loads it', ...this.__contractInfo, timestamp, reason: err?.message})
        }
    }

    /**
     * Reads the round's prices. A read that finds no data is repeated on a grid counted from the round's sync, so every
     * node reads at the same times; a retry that finds data builds in the attempt still open. The read only decides when
     * to look: the read times are the same on every node, but nodes that read a few seconds apart can price from different
     * rows, and then they build different transactions and the round does not reach a majority.
     * A node that lacks part of the data before sync + 40 s does not read on: the error ends attempt 1, and attempt 2 reads
     * again. From sync + 40 s on the grid goes to its last point, and then the error is thrown
     * @param {number} timestamp - the round's timestamp
     * @returns {Promise<{prices: bigint[], trail: object[]}>} the calculated prices
     */
    async __readPrices(timestamp) {
        const syncTimestamp = timestamp + this.__delay
        //a node that lacks data before the end of attempt 1 does not wait: the error ends attempt 1 and attempt 2 reads again
        const isInAttempt1 = () => Date.now() < syncTimestamp + firstAttemptTimeout
        let firstError
        try {
            return await getPricesForContract(this.contractId, timestamp)
        } catch (err) {
            if (err?.code === dataNotHeldCode && isInAttempt1())
                throw err
            if (err?.code !== tradesDataNotFoundCode && err?.code !== dataNotHeldCode)
                throw err
            firstError = err
        }
        let lastError = firstError
        for (const readTime of getRetryTimes(syncTimestamp, this.__roundLength)) {
            if (readTime < Date.now())
                continue
            await new Promise(resolve => setTimeout(resolve, readTime - Date.now()))
            if (!this.isRunning)
                break
            try {
                const result = await getPricesForContract(this.contractId, timestamp)
                logger.info({
                    msg: 'Trades data found on a later read',
                    ...this.__contractInfo,
                    timestamp,
                    readTime,
                    attempt: isInAttempt1() ? 1 : 2
                })
                return result
            } catch (e) {
                if (e?.code === dataNotHeldCode) {
                    if (isInAttempt1())
                        throw e
                    //the grid goes on to its last point: a later read may hold the data
                    lastError = e
                } else if (e?.code !== tradesDataNotFoundCode)
                    throw e
                logger.debug({msg: 'Trades data not found yet; reading again', ...this.__contractInfo, timestamp, readTime})
            }
        }
        throw lastError
    }

    /**
     * Asked after the simulation rejected a price update. The contract refuses a timestamp it already holds, and also
     * one later than the ledger time, which the rpc takes from its newest ledger: while that ledger is from before the
     * round's timestamp the refusal clears by itself, and once the other nodes have landed the round it never does. The
     * contract's last timestamp tells the two apart. Only the contract instance is read, without the version simulation
     * @param {number} timestamp - the round's timestamp
     * @param {string[]} sorobanRpc - soroban rpc urls
     * @returns {Promise<boolean>} true while the contract holds no price for the round; rejects when the read fails
     */
    async __isRoundNotOnChain(timestamp, sorobanRpc) {
        const {lastTimestamp} = await getOracleContractState(this.contractId, sorobanRpc)
        const notOnChain = lastTimestamp < timestamp
        logger.debug({
            msg: notOnChain ? 'The round is not on chain yet' : 'The round is already on chain',
            ...this.__contractInfo,
            timestamp,
            lastTimestamp: Number(lastTimestamp)
        })
        return notOnChain
    }

    /**
     * Limits the step of each fetched price from the last price on chain (limitPriceStep), then, for a
     * beam, applies the heartbeat fill-in and the per-asset threshold. All these decisions read only the
     * entries this tick loaded from the chain, never per-process state, so every honest node reaches the same payload.
     * @param {bigint[]} prices - Array of fetched prices
     * @param {number} timestamp - Current timestamp
     * @param {number} heartbeat - Heartbeat interval
     * @param {number} timeframe - Timeframe for price updates
     * @param {Asset[]} assets - Array of assets
     * @param {boolean} [reuseHistory] - take the history loaded earlier in this round, when it was loaded for this timestamp
     * @returns {Promise<bigint[]>} - Updated prices
     * @throws {Error} when this tick's history load failed, so the node abstains
     */
    async __getPricesToUpdate(prices, timestamp, heartbeat, timeframe, assets, reuseHistory = false) {
        if (!(reuseHistory && this.__historyLoadedFor === timestamp))
            await this.__loadPriceUpdateHistory(timestamp, timeframe, heartbeat)
        //no reference this tick: abstain rather than sign a payload the nodes that could read the history will not
        if (this.__historyLoadFailed)
            throw new Error('Price history load failed; abstaining from this tick')
        const lastPrices = this.__getLastOnChainPrices(assets.length)
        //a published price moves at most one step from the last price on chain; the threshold below is checked with
        //the calculated prices
        const calculated = [...prices]
        for (let assetIndex = 0; assetIndex < assets.length; assetIndex++) {
            const lastPrice = lastPrices[assetIndex]?.price
            if (!assets[assetIndex] || !prices[assetIndex] || !lastPrice)
                continue
            prices[assetIndex] = limitPriceStep(lastPrice, prices[assetIndex], timeframe)
            if (prices[assetIndex] !== calculated[assetIndex])
                logger.warn({
                    msg: 'Price step limited',
                    ...this.__contractInfo,
                    timestamp,
                    asset: assets[assetIndex].code,
                    last: lastPrice.toString(),
                    calculated: calculated[assetIndex].toString(),
                    published: prices[assetIndex].toString()
                })
        }
        //read from this tick's load only: when the chain drops an entry newer than the boundary while an older one
        //survives (a lowered period shortens the TTL of later writes), a node that remembered it would take the threshold
        //branch while a restarted node takes the heartbeat branch - two payloads
        const descOrderedTimestamps = [...this.__lastLoadedEntries.keys()].sort((a, b) => a > b ? -1 : a < b ? 1 : 0)
        //Heartbeat retry: publish a heartbeat-style update as soon as we notice a
        //gap past the most recent heartbeat boundary, not only at the boundary tick.
        //An empty load (nothing on chain within the window) also counts as a gap.
        const mostRecentLoaded = descOrderedTimestamps[0]
        const isHeartbeatUpdate = mostRecentLoaded === undefined || mostRecentLoaded < normalizeTimestamp(timestamp, heartbeat)
        const entries = descOrderedTimestamps.length
        logger.trace({msg: 'Checking price updates', contract: this.contractId, timestamp, isHeartbeatUpdate, heartbeat, mostRecentLoaded, entries})
        //the heartbeat and the thresholds are for the beam only
        if (this.__oracleType === ContractTypes.ORACLE)
            return prices

        for (let assetIndex = 0; assetIndex < assets.length; assetIndex++) {
            if (!assets[assetIndex]) //asset is not active
                continue
            if (isHeartbeatUpdate) { //current price or prev price (fall back to 0n so the filter below stays honest)
                prices[assetIndex] = prices[assetIndex] || lastPrices[assetIndex]?.price || 0n
                continue
            }
            if (!prices[assetIndex])
                continue //we can't calc diff if no price present
            const lastPrice = lastPrices[assetIndex]?.price
            if (!lastPrice)
                continue //we can't calc diff if no last price present

            const priceDiff = getPriceDiff(lastPrice, calculated[assetIndex])
            const threshold = assets[assetIndex]?.threshold || 0
            //skip price update if price change is less than threshold
            if (priceDiff < threshold)
                prices[assetIndex] = 0n
        }
        return prices
    }

    /**
     * Loads this tick's on-chain price updates over the history window. The whole window is requested every tick and
     * nothing is kept from earlier ticks, so a freshly restarted node and a long-running node decide the per-asset
     * threshold and the heartbeat from the same entries.
     * @param {number} timestamp - tick timestamp
     * @param {number} timeframe - contract timeframe in milliseconds
     * @param {number} heartbeat - configured price heartbeat in milliseconds
     * @returns {Promise<void>}
     */
    async __loadPriceUpdateHistory(timestamp, timeframe, heartbeat) {
        this.__historyLoadFailed = false //set again below only if this tick's load fails
        this.__historyLoadedFor = null
        //the contract keeps at most MAX_PRICES_CACHE_SIZE updates, so a heartbeat longer than that many timeframes is clamped.
        //The effective heartbeat is therefore min(heartbeat, 255 timeframes): an entry older than the window is invisible
        //to every node alike, so all of them take the heartbeat branch together - deterministic, but shorter than configured
        const historyWindow = Math.min(heartbeat, MAX_PRICES_CACHE_SIZE * timeframe)
        //the reference window is requested in full on every tick, so a long-running node and a restarted node compare
        //against the same entries and decide the threshold alike
        const referenceDepth = Math.min(MAX_PRICES_CACHE_SIZE, Math.ceil(historyWindow / timeframe))
        let currentChunk = []
        const timestampsToLoad = [currentChunk]
        for (let i = 1; i <= referenceDepth; i++) {
            currentChunk.push({key: timestamp - i * timeframe, type: 'u64', persistent: false})
            //split to batches of 200, because of rpc limits on number of entries to load in one request;
            //no batch is opened after the last key, so the rpc never receives an empty request
            if (currentChunk.length === 200 && i < referenceDepth) {
                currentChunk = []
                timestampsToLoad.push(currentChunk)
            }
        }

        const {settingsManager} = container
        const rpc = settingsManager.getBlockchainConnectorSettings()?.sorobanRpc
        if (!rpc)
            throw new Error('Soroban RPC not configured')
        let entries = {}
        try {
            //one budget for the whole load: a timeout lands in the catch below exactly like an rpc failure, so this node
            //abstains for the tick. A chunk that answers after the budget has run out only reaches
            //the abandoned loop's own accumulator
            entries = await withPreBuildDeadline((async () => {
                let loaded = {}
                for (const chunk of timestampsToLoad) {
                    const chunkEntries = await getContractEntries(this.contractId, rpc, chunk)
                    loaded = {...loaded, ...chunkEntries}
                }
                return loaded
            })(), 'Price history load timed out.')
        } catch (err) {
            //this node has no reference this tick, and publishing without one would sign a different payload from the
            //nodes that have it, so __getPricesToUpdate abstains
            logger.warn({msg: 'Failed to load price update history from RPC; this node abstains from the tick', err, contract: this.contractId})
            this.__historyLoadFailed = true
            entries = {}
        }

        function restorePricesFromUpdate(update) {
            const prices = []
            let priceIndex = 0

            for (let byte = 0; byte < 32; byte++) {
                const maskByte = update.mask[byte]
                if (maskByte === 0)
                    continue

                for (let bit = 0; bit < 8; bit++) {
                    if (maskByte & (1 << bit)) {
                        const assetIndex = byte * 8 + bit
                        //Fill gaps with zeros
                        while (prices.length < assetIndex)
                            prices.push(0n)
                        prices.push(update.prices[priceIndex++])
                    }
                }
            }

            return prices
        }
        //record exactly what this tick loaded; the reference and the heartbeat decision are read from this set only, so
        //two nodes with different uptimes reach the same payload
        this.__lastLoadedEntries = new Map(Object.entries(entries).map(([key, value]) => [Number(key), restorePricesFromUpdate(value)]))
        if (!this.__historyLoadFailed)
            this.__historyLoadedFor = timestamp
    }

    /**
     * The most recent non-zero on-chain price per asset index, taken from the entries this tick loaded from the
     * chain, never from anything an earlier tick loaded: two nodes with different uptimes must decide the threshold alike.
     * @param {number} assetsLength - number of assets configured for the contract
     * @returns {Array<{price: bigint, timestamp: number}|null>}
     */
    __getLastOnChainPrices(assetsLength) {
        const result = Array(assetsLength).fill(null)
        const loaded = this.__lastLoadedEntries || new Map()
        for (const ts of [...loaded.keys()].sort((a, b) => a > b ? -1 : a < b ? 1 : 0)) {
            const prices = loaded.get(ts)
            for (let i = 0; i < assetsLength; i++) {
                if (result[i])
                    continue
                const price = prices?.[i]
                if (price)
                    result[i] = {price, timestamp: ts}
            }
        }
        return result
    }

    get __timeframe() {
        const {timeframe} = this.__getCurrentContract()
        return timeframe
    }

    /**
     * An initialized contract is priced once per timeframe, at the next boundary of its grid; until it is initialized
     * the runner retries every minute
     * @param {number} currentTimestamp - tick that just ran
     * @returns {number}
     */
    __getNextTimestamp(currentTimestamp) {
        if (!this.__isInitialized)
            return currentTimestamp + minute
        const timeframe = this.__timeframe
        return normalizeTimestamp(currentTimestamp, timeframe) + timeframe
    }

    /**
     * A price round runs until the next timeframe; an init round until the next minute tick
     * @type {number}
     */
    get __roundLength() {
        return this.__isInitialized ? this.__timeframe : minute
    }

    get __delay() {
        return roundSyncDelay
    }

    get __contractType() {
        return this.__oracleType || ContractTypes.ORACLE
    }
}

module.exports = OracleRunner
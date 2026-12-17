const {ContractTypes, getMajority, compareStrings} = require('@reflector/reflector-shared')
const {getMedianPrice, getVWAP, getVolumeWeightedPrice, getPreciseValue, calcCrossPrice} = require('../../utils/price-utils')
const logger = require('../../logger')
const container = require('../container')
const {dissentLog} = require('./dissent-log')
const {chooseGroup, nodeBit} = require('./sample-groups')
const {formatSourceAssetKey} = require('./sync-sources')

/**
 * @typedef {import('./trades-manager').AssetTradeData} AssetTradeData
 * @typedef {import('./trades-manager').TimestampTradeData} TimestampTradeData
 * @typedef {import('@reflector/reflector-shared').Asset} Asset
 * @typedef {import('../subscriptions/served-assets').ServedSide} ServedSide
 */

/**
 * Data sources that keep the median of one price per provider; every other source gets the volume-weighted price
 * @type {Set<string>}
 */
const medianSources = new Set(['forex'])

/**
 * How far an exchange's own price may be from the median, in whole percent, before the guard leaves it out, per data
 * source; a source that is not here gets the default
 * @type {Map<string, number>}
 */
const guardLimits = new Map([['exchanges', 15]])
const defaultGuardLimit = 4

/**
 * @typedef {Object} SourceSample
 * @property {string} source - provider
 * @property {bigint} volume - its dollars
 * @property {bigint} quoteVolume - its coins
 */

/**
 * @typedef {SourceSample[]} AssetSamples
 */

/**
 * @typedef {Object} NotAgreedSource
 * @property {string} source - exchange
 * @property {number} minutes - samples with volume this node held for it in the window that were not returned
 */

/**
 * @typedef {NotAgreedSource[]} NotAgreedSources
 */

/**
 * @typedef {Object} ConsensusReport
 * @property {NotAgreedSources[]} [notAgreed] - per asset, sorted by exchange; set by getConcensusData (log only)
 */

/**
 * @typedef {Object} PriceDetails
 * @property {'median'|'volume'} rule - the rule that gave the price
 * @property {bigint} price - the price
 * @property {bigint} median - median of the providers' own prices
 * @property {string} guard - what the guard did
 * @property {object[]} sources - the providers with their volumes
 */

/**
 * @typedef {Object} PricesWithTrail
 * @property {bigint[]} prices - price per asset
 * @property {Array<(object|null)>} trail - per asset: where the price came from, null when the asset is not active
 */

/**
 * @typedef {Object} AssetPrice
 * @property {bigint} price - the price
 * @property {number} decimals - decimals of the price
 * @property {(object|null)} trail - where the price came from; a window without volume gives a trail with price 0 and no sources
 */

/**
 * @typedef {Object} PairPrice
 * @property {bigint} price - the price
 * @property {number} decimals - decimals of the price
 * @property {object} trail - where each side came from, {base, quote}; a side is a trail entry, or {fixed, asset} when it is its source's base asset (either side can be)
 */

/**
 * @typedef {Object} PriceCalculation
 * @property {bigint[]} prices - price per asset
 * @property {PriceDetails[]} details - how each price was reached
 */

/**
 * @param {AssetSamples[]} tradesData - trades data
 * @param {number} decimals - decimals
 * @param {string} dataSource - data source, it decides the rule
 * @returns {PriceCalculation}
 */
function calcPrice(tradesData, decimals, dataSource) {
    const prices = Array(tradesData.length).fill(0n)
    const details = Array(tradesData.length)
    for (let i = 0; i < tradesData.length; i++) {
        const samples = tradesData[i] || []
        if (medianSources.has(dataSource)) {
            const sources = samples.map(({source, volume, quoteVolume}) =>
                ({source, volume, quoteVolume, price: getVWAP(volume, quoteVolume, decimals)}))
            const price = getMedianPrice(sources.map(s => s.price)) || 0n
            prices[i] = price
            details[i] = {rule: 'median', price, median: price, guard: 'none', sources}
        } else {
            const detail = getVolumeWeightedPrice(samples, decimals, guardLimits.get(dataSource) ?? defaultGuardLimit)
            prices[i] = detail.price
            details[i] = {rule: 'volume', ...detail}
        }
    }

    return {prices, details}
}

const minute = 60 * 1000

/**
 * @param {string} contractId - source
 * @param {number} timestamp - current timestamp
 * @returns {Promise<PricesWithTrail>}
 */
async function getPricesForContract(contractId, timestamp) {
    const {settingsManager} = container
    const contract = settingsManager.getContractConfig(contractId)
    if (!contract)
        throw new Error(`Contract ${contractId} not found`)
    if (contract.type !== ContractTypes.ORACLE && contract.type !== ContractTypes.ORACLE_BEAM)
        throw new Error(`Contract ${contractId} is not an oracle contract`)

    //get assets for the contract
    const assets = settingsManager.getAssets(contract.contractId, timestamp)

    //get trades data; the report is for the price trail only
    const report = {}
    const concensusData = await getConcensusData(
        contract.dataSource,
        contract.baseAsset,
        assets,
        timestamp,
        contract.timeframe,
        report
    )
    //aggregate trades data
    const tradesData = aggrTradesData(assets.length, concensusData)
    if (!tradesData.some(v => v.length !== 0)) { //if all volumes are empty
        const error = new Error(`Trades data not found for contract ${contractId} for timestamp ${timestamp}`)
        error.code = 'TRADES_DATA_NOT_FOUND' //RunnerBase.tradesDataNotFoundCode
        throw error
    }

    //compute price
    const {prices, details} = calcPrice(tradesData, settingsManager.getDecimals(contractId), contract.dataSource)
    logger.trace({msg: 'Prices for data', contract: contractId, timestamp, prices: prices.map(p => p.toString())})
    const trail = details.map((detail, i) => assets[i]
        ? {asset: assets[i].code, source: contract.dataSource, ...detail, notAgreed: report.notAgreed?.[i] || []}
        : null)
    return {prices, trail}
}

/**
 *
 * @param {number} assetsLength - total number of assets
 * @param {TimestampTradeData[]} concensusData - consensus data
 * @returns {AssetSamples[]}
 */
function aggrTradesData(assetsLength, concensusData) {
    const totalTradesData = Array(assetsLength).fill(0n).map(() => new Map())
    for (const timestampData of concensusData) {
        for (let i = 0; i < assetsLength; i++) {
            if (timestampData.length <= i) //if the asset was added recently, we don't have trades data for it yet
                break
            //get total trades data for the asset
            const totalAssetTradesData = totalTradesData[i]
            //get trades data for the asset
            const assetTradeData = timestampData[i]
            //iterate over sources
            for (const sourceTradeData of assetTradeData) {
                let sourceTotalTradesData = totalAssetTradesData.get(sourceTradeData.source)
                if (!sourceTotalTradesData) {
                    sourceTotalTradesData = {source: sourceTradeData.source, volume: 0n, quoteVolume: 0n}
                    totalAssetTradesData.set(sourceTradeData.source, sourceTotalTradesData)
                }
                sourceTotalTradesData.volume += sourceTradeData.volume
                sourceTotalTradesData.quoteVolume += sourceTradeData.quoteVolume
            }
        }
    }
    const tradesData = totalTradesData.map(v => [...v.values()])
    return tradesData
}

/**
 * Prices one asset from the samples a round chose for it.
 * @param {string} source - data source
 * @param {Asset} baseAsset - base asset of the source
 * @param {Asset} asset - asset to price
 * @param {number} timestamp - current timestamp
 * @param {TimestampTradeData[]} rows - this node's own samples of the chosen set: one entry per minute, one row (this asset's)
 * @param {NotAgreedSources} notAgreed - the exchanges this node held and the choice left out, for the price trail
 * @returns {AssetPrice}
 */
function priceFromRows(source, baseAsset, asset, timestamp, rows, notAgreed) {
    const decimals = container.settingsManager.getDecimals()
    const tradesData = aggrTradesData(1, rows)
    if (!tradesData || tradesData.length === 0 || tradesData[0] === null) {
        logger.warn({msg: 'Volume for asset not found', asset: asset.toString(), timestamp, source, baseAsset: baseAsset.toString()})
        return {price: 0n, decimals, trail: null}
    }
    const {prices, details} = calcPrice(tradesData, decimals, source)
    const price = prices[0]
    if (price === 0n)
        logger.debug({msg: 'Price for asset not found', asset: asset.toString(), timestamp, source, baseAsset: baseAsset.toString()})
    return {price, decimals, trail: {asset: asset.code, source, ...details[0], notAgreed}}
}

/**
 * @typedef {Object} SideData
 * @property {Asset[]} assets - the assets of the request, in the order of its rows
 * @property {TimestampTradeData[]} rows - this node's own samples of the chosen set: one entry per minute, one row per asset
 * @property {ConsensusReport} report - log only: what this node held and the choice left out
 */

/**
 * Reads the data of every side of a subscription round with one choice, so that the one transaction is priced from one
 * group of nodes. One request per source and base asset, each asset once, however many subscriptions use it. A side that
 * is the base asset of its source is not read: it counts as 1.
 * @param {ServedSide[]} sides - sides of every served subscription, repeats allowed
 * @param {number} timestamp - timestamp of the round
 * @returns {Promise<Map<string, SideData>>} by formatSourceAssetKey(source, baseAsset)
 * @throws {Error} with code 'ROUND_DATA_NOT_HELD' when this node lacks a sample of the chosen set
 */
async function readSidesData(sides, timestamp) {
    //the assets of each source and base asset, by code
    const wanted = new Map()
    for (const {source, asset, baseAsset} of sides) {
        if (asset.code === baseAsset.code)
            continue
        const key = formatSourceAssetKey(source, baseAsset)
        let request = wanted.get(key)
        if (!request) {
            request = {source, base: baseAsset, assets: new Map(), timestamp, timeframe: minute}
            wanted.set(key, request)
        }
        if (!request.assets.has(asset.code))
            request.assets.set(asset.code, asset)
    }
    //sorted, so the order of the subscriptions does not change the requests
    const keys = [...wanted.keys()].sort(compareStrings)
    const requests = keys.map(key => {
        const request = wanted.get(key)
        return {...request, assets: [...request.assets.values()].sort((a, b) => compareStrings(a.code, b.code))}
    })
    const result = new Map()
    if (requests.length === 0)
        return result
    const reports = requests.map(() => ({}))
    const rounds = await getRoundData(requests, reports)
    keys.forEach((key, i) => result.set(key, {assets: requests[i].assets, rows: rounds[i], report: reports[i]}))
    return result
}

/**
 * Each side is priced against the base asset of its source, which the side carries (resolveSide in served-assets.js);
 * the side that is the base asset counts as 1.
 * @param {ServedSide} base - base side as the config serves it: {source, asset, baseAsset}
 * @param {ServedSide} quote - quote side as the config serves it
 * @param {number} timestamp - current timestamp
 * @param {Map<string, SideData>} [sidesData] - result of readSidesData for a round with several pairs; without it the
 * data of these two sides is read here
 * @returns {Promise<PairPrice>}
 */
async function getPricesForPair(base, quote, timestamp, sidesData = null) {
    const decimals = container.settingsManager.getDecimals()
    if (!sidesData)
        sidesData = await readSidesData([base, quote], timestamp)

    const getSidePrice = ({source, asset, baseAsset}) => {
        if (asset.code === baseAsset.code)
            return {price: getPreciseValue(1n, decimals), decimals, trail: {fixed: true, asset: asset.code}}
        const data = sidesData.get(formatSourceAssetKey(source, baseAsset))
        const index = data ? data.assets.findIndex(a => a.code === asset.code) : -1
        if (index < 0)
            throw new Error(`The data of ${asset.code} (${source}) was not read for the round`)
        const rows = data.rows.map(minuteRows => [minuteRows[index] || []])
        return priceFromRows(source, baseAsset, asset, timestamp, rows, data.report.notAgreed?.[index] || [])
    }

    const baseAssetPrice = getSidePrice(base)
    const quoteAssetPrice = getSidePrice(quote)

    const price = calcCrossPrice(quoteAssetPrice.price, baseAssetPrice.price, decimals)
    if (price === 0n)
        logger.debug({msg: 'Price for pair not found', baseAsset: base.asset.toString(), quoteAsset: quote.asset.toString(), timestamp})
    return {price, decimals, trail: {base: baseAssetPrice.trail, quote: quoteAssetPrice.trail}}
}

/**
 * @typedef {Object} DataRequest
 * @property {string} source - data source
 * @property {Asset} base - base asset of the source
 * @property {Asset[]} assets - assets to get data for; an expired asset is null
 * @property {number} timestamp - end of the newest minute of the round
 * @property {number} timeframe - length of the round
 */

/**
 * @typedef {Object} FigureRecord
 * @property {number} mask - the nodes that reported these two figures (one bit per node)
 * @property {SourceSample} [own] - this node's own sample, when it reported these figures
 */

/**
 * @typedef {Object} SampleRecord
 * @property {number} request - index of the request
 * @property {number} timestamp - minute
 * @property {number} asset - index of the asset
 * @property {string} exchange - the trade source, or the data source when the sample has none
 * @property {Map<string, FigureRecord>} figures - the figures reported for the sample, by their two values
 */

/**
 * Tells trade sources apart: an absent one, an empty one and '-' are three different values.
 * @param {string} [tradeSource] - the trade source of a sample
 * @returns {string}
 */
function sampleTag(tradeSource) {
    return typeof tradeSource === 'string' ? `s${tradeSource.length}:${tradeSource}` : 'u'
}

/**
 * Log only: the nodes that did not report a sample this node holds, told apart by whether they reported that trade
 * source at all. The cached rows are only read.
 * @param {DataRequest} request - the request the minute belongs to
 * @param {number} timestamp - minute
 * @param {Map<string, TimestampTradeData>} tradesData - every node's report for the minute
 * @param {string[]} pubkeys - nodes of the config
 * @param {string} self - this node
 * @param {Set<string>} missing - filled with the nodes that did not hold a sample this node holds
 * @param {Set<string>} mismatched - filled with the nodes that reported other figures for it
 */
function collectDissent(request, timestamp, tradesData, pubkeys, self, missing, mismatched) {
    const ownRows = tradesData.get(self)
    for (let assetIndex = 0; assetIndex < ownRows.length; assetIndex++) {
        for (const sourceData of ownRows[assetIndex] || []) {
            for (const pubkey of pubkeys) {
                if (pubkey === self)
                    continue
                const nodeData = tradesData.get(pubkey)?.[assetIndex]?.find(d => d.source === sourceData.source)
                if (nodeData && nodeData.volume === sourceData.volume && nodeData.quoteVolume === sourceData.quoteVolume)
                    continue
                (nodeData ? mismatched : missing).add(pubkey)
                logger.debug({
                    msg: 'Node data mismatch',
                    timestamp,
                    source: request.source,
                    base: request.base.code,
                    asset: assetIndex,
                    node: pubkey,
                    sourceData: normalizePriceData(sourceData),
                    nodeData: normalizePriceData(nodeData)
                })
            }
        }
    }
}

/**
 * Adds every node's samples of one minute to the table: for each sample, which nodes reported which figures. Only
 * samples with volume count, and of two entries of one node for one trade source the first counts.
 * @param {Map<string, SampleRecord>} table - the samples of the round
 * @param {number} requestIndex - index of the request
 * @param {DataRequest} request - the request
 * @param {number} timestamp - minute
 * @param {Map<string, TimestampTradeData>} tradesData - every node's report for the minute
 * @param {Map<string, number>} bitOf - the bit of every node of the config
 * @param {string} self - this node
 */
function addMinute(table, requestIndex, request, timestamp, tradesData, bitOf, self) {
    for (const [pubkey, bit] of bitOf) {
        const rows = tradesData.get(pubkey)
        if (!rows)
            continue
        for (let assetIndex = 0; assetIndex < rows.length; assetIndex++) {
            const entries = rows[assetIndex]
            if (!Array.isArray(entries))
                continue
            const seen = new Set()
            for (const entry of entries) {
                if (!entry)
                    continue
                const tag = sampleTag(entry.source)
                if (seen.has(tag))
                    continue
                seen.add(tag)
                if (!(entry.volume > 0n))
                    continue
                const key = `${requestIndex}|${timestamp}|${assetIndex}|${tag}`
                let sample = table.get(key)
                if (!sample) {
                    const exchange = entry.source || request.source
                    sample = {request: requestIndex, timestamp, asset: assetIndex, exchange, figures: new Map()}
                    table.set(key, sample)
                }
                const figureKey = `${entry.volume}/${entry.quoteVolume}`
                let figure = sample.figures.get(figureKey)
                if (!figure) {
                    figure = {mask: 0}
                    sample.figures.set(figureKey, figure)
                }
                figure.mask |= bit
                if (pubkey === self)
                    figure.own = {volume: entry.volume, quoteVolume: entry.quoteVolume, source: entry.source}
            }
        }
    }
}

/**
 * The data a round is priced from, for all requests at once. One choice covers everything the transaction is priced
 * from, so every node that holds the chosen samples prices the same figures. The reports of all nodes only decide which
 * samples count; the returned figures are this node's own.
 * @param {DataRequest[]} requests - no two with the same source and base
 * @param {ConsensusReport[]} [reports] - log only, one per request: filled with what this node held and did not use
 * @returns {Promise<Array<TimestampTradeData[]>>} per request: one entry per minute that has a chosen sample, each with one
 * row per asset, holding this node's own samples only; an empty list for a request without any
 * @throws {Error} when this node lacks a sample of the chosen set: code 'ROUND_DATA_NOT_HELD', `lacking` (number of
 * samples), `byExchange` (exchange -> samples) and `minutes` (sorted timestamps)
 */
async function getRoundData(requests, reports = []) {
    const {settingsManager, tradesManager} = container

    //every node enumerates the same nodes in the same order: sorted by pubkey, never by Map insertion order
    const pubkeys = [...settingsManager.nodes.values()]
        .map(({pubkey}) => pubkey)
        .sort(compareStrings)
    const nodesCount = pubkeys.length
    const majorityCount = getMajority(nodesCount)
    const self = settingsManager.appConfig.publicKey
    //a node that is not in the config has no bit, so it holds nothing
    const bitOf = new Map(pubkeys.map((pubkey, index) => [pubkey, nodeBit(index, nodesCount)]))

    /**@type {Map<string, SampleRecord>} */
    const table = new Map()
    //log only: per request and asset, the samples with volume this node held, by exchange; null without a report, and
    //once a count has failed, so a partial count never reaches the report
    const held = []

    for (let requestIndex = 0; requestIndex < requests.length; requestIndex++) {
        const request = requests[requestIndex]
        const {source, base, assets, timestamp, timeframe} = request
        logger.trace({
            msg: 'Getting concensus data',
            source,
            base: base.toString(),
            assets: assets.filter(a => a).map(a => a.toString()),
            expired: assets.filter(a => !a).length,
            timestamp,
            timeframe,
            nodes: pubkeys
        })

        let counts = reports[requestIndex] ? assets.map(() => new Map()) : null
        //log only: members that did not hold a sample this node holds, told apart by whether they reported that trade source
        const missing = new Set()
        const mismatched = new Set()

        //get trades data for the minutes of the round, the newest first. Only the newest minute can still be waiting for
        //the other nodes, and the fills of the older minutes travel with it, so they are read once it has arrived. Nothing
        //that is returned or logged depends on this order
        for (let currentTimestamp = timestamp; currentTimestamp > timestamp - timeframe; currentTimestamp -= minute) {
            const tradesData = await tradesManager.getTradesData(source, base, assets, currentTimestamp)

            //log only: what this node holds for the minute is counted before any of the skips below
            if (counts) {
                try {
                    countSamples(counts, tradesData.get(self))
                } catch (err) {
                    counts = null
                    warnNotAgreedFailed(err)
                }
            }

            //every node's row takes part, also when this node has none for the minute
            addMinute(table, requestIndex, request, currentTimestamp, tradesData, bitOf, self)

            //log only: the members that hold a row for the minute; Trades.getTradesData returns an entry for every node
            //that ever pushed anything, and its value is null when that node has nothing for this minute
            let presentCount = 0
            for (const pubkey of pubkeys)
                if (tradesData.get(pubkey))
                    presentCount++
            if (presentCount < majorityCount) {
                logger.debug({msg: 'No majority for trades data', timestamp: currentTimestamp, source, base: base.code, present: presentCount, required: majorityCount})
                continue
            }
            if (!tradesData.get(self)) {
                logger.debug({msg: 'Current node data missing', timestamp: currentTimestamp, source})
                continue
            }
            collectDissent(request, currentTimestamp, tradesData, pubkeys, self, missing, mismatched)
        }
        held.push(counts)

        //log only
        dissentLog.report({
            source,
            base: base.code,
            missing: [...missing].sort(compareStrings),
            mismatched: [...mismatched].sort(compareStrings),
            self
        })
    }

    //how many samples have exactly the set of nodes that reported them, over the whole round
    const setCounts = new Map()
    for (const {figures} of table.values())
        for (const {mask} of figures.values())
            setCounts.set(mask, (setCounts.get(mask) || 0) + 1)
    const choice = chooseGroup(setCounts, nodesCount, majorityCount)

    const byMinute = requests.map(() => new Map())
    const lacking = {count: 0, byExchange: new Map(), minutes: new Set()}
    if (choice) {
        const members = mask => pubkeys.filter(pubkey => (bitOf.get(pubkey) & mask) !== 0)
        logger.debug({
            msg: 'Sample group chosen',
            requests: requests.map(({source, base}) => `${source}/${base.toString()}`),
            shared: choice.shared,
            group: members(choice.group),
            holders: members(choice.holders)
        })
        //with a bare majority of holders, one node that cannot build or send stops the round: the operators must see it.
        //A cluster that is so small that all its nodes are the majority has no spare signature to lose anyway
        const holders = members(choice.holders)
        if (holders.length === majorityCount && majorityCount < nodesCount)
            logger.warn({
                msg: 'Only a bare majority of the nodes holds the data of the round',
                requests: requests.map(({source, base}) => `${source}/${base.toString()}`),
                holders,
                notHolding: pubkeys.filter(pubkey => !holders.includes(pubkey))
            })
        for (const sample of table.values()) {
            for (const {mask, own} of sample.figures.values()) {
                if ((mask & choice.group) !== choice.group)
                    continue
                if (!own) {
                    lacking.count++
                    lacking.byExchange.set(sample.exchange, (lacking.byExchange.get(sample.exchange) || 0) + 1)
                    lacking.minutes.add(sample.timestamp)
                    continue
                }
                const minutes = byMinute[sample.request]
                if (!minutes.has(sample.timestamp))
                    minutes.set(sample.timestamp, requests[sample.request].assets.map(() => []))
                minutes.get(sample.timestamp)[sample.asset].push(own)
            }
        }
    }

    const results = byMinute.map(minutes => [...minutes]
        .sort((a, b) => a[0] - b[0])
        .map(([, rows]) => {
            //the order of the exchanges is the same on every node
            for (const row of rows)
                row.sort((a, b) => compareStrings(a.source ?? '', b.source ?? ''))
            return rows
        }))
    requests.forEach(({source, base}, requestIndex) => {
        if (!choice)
            logger.debug({msg: 'No matching nodes found', source, base: base.code})
        //log only: what this node held and the data it priced from
        if (reports[requestIndex] && held[requestIndex])
            reportNotAgreed(reports[requestIndex], held[requestIndex], results[requestIndex])
    })

    if (lacking.count > 0) {
        const error = new Error(`This node does not hold ${lacking.count} samples of the chosen set`)
        error.code = 'ROUND_DATA_NOT_HELD' //RunnerBase.dataNotHeldCode
        error.lacking = lacking.count
        error.byExchange = Object.fromEntries([...lacking.byExchange].sort((a, b) => compareStrings(a[0], b[0])))
        error.minutes = [...lacking.minutes].sort((a, b) => a - b)
        throw error
    }
    return results
}

/**
 * Consensus trades data for the minutes of one timeframe: a request of getRoundData on its own.
 * @param {string} source - source of the data
 * @param {Asset} base - base asset
 * @param {Asset[]} assets - assets to get data for
 * @param {number} timestamp - timestamp to get data for
 * @param {number} timeframe - timeframe to get data for
 * @param {ConsensusReport} [report] - log only: filled with what this node held and the function did not return; the
 * returned data is the same with or without it
 * @returns {Promise<TimestampTradeData[]>}
 */
async function getConcensusData(source, base, assets, timestamp, timeframe, report) {
    const [data] = await getRoundData([{source, base, assets, timestamp, timeframe}], report ? [report] : [])
    return data
}

/**
 * Fixed message text of the warning written when the count of what this node held, or its list, failed
 * @type {string}
 */
const notAgreedFailedMessage = 'Price trail notAgreed failed'

/**
 * Log only: writes the warning for a failed count or list. Never throws: a failure of the warning itself is dropped.
 * @param {*} err - what was thrown
 */
function warnNotAgreedFailed(err) {
    try {
        logger.warn({msg: notAgreedFailedMessage, error: err instanceof Error ? err.message : String(err)})
    } catch {
        //nothing more can be logged
    }
}

/**
 * Log only: puts on the report the exchanges this node held that are not in the returned data. Never throws: on a
 * failure it writes a warning and leaves report.notAgreed unset.
 * @param {ConsensusReport} report - the caller's report
 * @param {Array<Map<string, number>>} held - per asset: samples with volume this node held, per exchange
 * @param {TimestampTradeData[]} returned - what getConcensusData returns
 */
function reportNotAgreed(report, held, returned) {
    try {
        report.notAgreed = listNotAgreed(held, returned)
    } catch (err) {
        warnNotAgreedFailed(err)
    }
}

/**
 * Log only: counts one minute's samples with volume per asset and exchange.
 * @param {Array<Map<string, number>>} counts - per asset: samples per exchange
 * @param {TimestampTradeData} [rows] - one minute's samples, per asset
 */
function countSamples(counts, rows) {
    if (!rows)
        return
    for (let assetIndex = 0; assetIndex < counts.length && assetIndex < rows.length; assetIndex++) {
        const assetData = rows[assetIndex] || []
        for (let sourceIndex = 0; sourceIndex < assetData.length; sourceIndex++) {
            const sample = assetData[sourceIndex]
            if (sample?.volume > 0n)
                counts[assetIndex].set(sample.source, (counts[assetIndex].get(sample.source) || 0) + 1)
        }
    }
}

/**
 * Log only: the exchanges this node held samples with volume for that are not in the returned data.
 * @param {Array<Map<string, number>>} held - per asset: samples with volume this node held, per exchange
 * @param {TimestampTradeData[]} returned - what getConcensusData returns
 * @returns {NotAgreedSources[]} per asset, sorted by exchange
 */
function listNotAgreed(held, returned) {
    const kept = held.map(() => new Map())
    for (const timestampData of returned)
        countSamples(kept, timestampData)
    return held.map((counts, assetIndex) => [...counts]
        .map(([source, count]) => ({source, minutes: count - (kept[assetIndex].get(source) || 0)}))
        .filter(({minutes}) => minutes > 0)
        .sort((a, b) => compareStrings(a.source, b.source)))
}

/**
 * @param {{volume: BigInt, quoteVolume: BigInt}} [data] - one trades sample
 * @returns {{volume: string, quoteVolume: string}|null}
 */
function normalizePriceData(data) {
    if (!data)
        return null
    return {
        volume: (data.volume ? data.volume.toString() : undefined),
        quoteVolume: (data.quoteVolume ? data.quoteVolume.toString() : undefined)
    }
}


module.exports = {
    getPricesForContract,
    getPricesForPair,
    readSidesData,
    getConcensusData,
    getRoundData
}
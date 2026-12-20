const {AssetType, ContractTypes} = require('@reflector/reflector-shared')

/**
 * @typedef {Object} ServedSource
 * @property {Asset|null} baseAsset - the base asset the price oracles of the source have; null when they have different ones
 * @property {Map<string, Asset>} assets - assets listed by price oracles of the config for the source, by code
 * @property {Map<string, Asset>} byContractId - the base asset and the listed assets of a Stellar source, by contract id
 * @property {string|null} passphrase - network passphrase of the source; without one an asset is matched as written
 */

/**
 * @typedef {Map<string, ServedSource>} ServedAssets
 */

/**
 * @typedef {Object} ServedSide
 * @property {string} source - data source of the side
 * @property {Asset} asset - the asset as the config holds it; the baseAsset object itself when the side is the base asset
 * @property {Asset} baseAsset - base asset of the source, which the side is priced against
 */

const reasonNoSource = 'no price oracle of the config uses this source'
const reasonBaseAssets = 'the price oracles of this source have different base assets'
const reasonNotListed = 'the config does not list this asset for this source'

//the contract id of a Stellar asset written as CODE:ISSUER, worked out once per asset object: the config and a kept
//subscription hold their asset objects for as long as they live
const contractIds = new WeakMap()

function getContractId(asset, passphrase) {
    if (asset.type !== AssetType.STELLAR)
        return null
    if (asset.isContractId)
        return asset.code
    let id = contractIds.get(asset)
    if (id === undefined) {
        try {
            id = asset.toOracleContractAsset(passphrase).code
        } catch (e) {
            id = null //an asset that cannot be converted is matched as written
        }
        contractIds.set(asset, id)
    }
    return id
}

function getPassphrase(getNetworkPassphrase, source) {
    try {
        return getNetworkPassphrase(source) || null
    } catch (e) {
        return null
    }
}

/**
 * Build what a cluster config serves. Reads the config, and the network passphrase of a Stellar source to tell that
 * two written forms name one asset: no clock, no other node setting.
 * The base asset of a source is the one its price oracles have. When they have different ones, the source is not
 * served: a pair is priced by dividing two prices against one base asset.
 * @param {Config} config - cluster config
 * @param {Function} getNetworkPassphrase - returns the network passphrase of a source, or nothing
 * @return {ServedAssets}
 */
function getServedAssets(config, getNetworkPassphrase) {
    const servedAssets = new Map()
    for (const contract of config.contracts.values()) {
        if (contract.type !== ContractTypes.ORACLE && contract.type !== ContractTypes.ORACLE_BEAM)
            continue
        const source = contract.dataSource
        let entry = servedAssets.get(source)
        if (!entry) {
            entry = {
                baseAsset: contract.baseAsset || null,
                assets: new Map(),
                byContractId: new Map(),
                passphrase: getPassphrase(getNetworkPassphrase, source)
            }
            servedAssets.set(source, entry)
        } else if (entry.baseAsset && entry.baseAsset.code !== contract.baseAsset?.code) {
            entry.baseAsset = null
        }
        for (const asset of contract.assets || []) {
            if (!entry.assets.has(asset.code)) {
                entry.assets.set(asset.code, asset)
            }
        }
    }
    for (const entry of servedAssets.values()) {
        if (!entry.baseAsset || !entry.passphrase)
            continue
        //the base asset first: a side that is the base asset in its other form must resolve to it
        for (const asset of [entry.baseAsset, ...entry.assets.values()]) {
            const id = getContractId(asset, entry.passphrase)
            if (id !== null && !entry.byContractId.has(id)) {
                entry.byContractId.set(id, asset)
            }
        }
    }
    return servedAssets
}

/**
 * The asset of the config a subscription side stands for. The round, the fetch and the pricing all take the asset from
 * here, so a side written in the other form is fetched and priced as the asset the config lists.
 * @param {ServedAssets} servedAssets - result of getServedAssets
 * @param {{source: string, asset: Asset}} side - base or quote side of a subscription
 * @return {ServedSide|null} null when the side is not served
 */
function resolveSide(servedAssets, side) {
    const entry = servedAssets.get(side.source)
    if (!entry || !entry.baseAsset)
        return null
    const code = side.asset.code
    let asset = entry.baseAsset.code === code ? entry.baseAsset : entry.assets.get(code)
    if (!asset && entry.byContractId.size) {
        asset = entry.byContractId.get(getContractId(side.asset, entry.passphrase))
    }
    return asset ? {source: side.source, asset, baseAsset: entry.baseAsset} : null
}

/**
 * @param {ServedAssets} servedAssets - result of getServedAssets
 * @param {Object} subscription - subscription with base and quote sides, each {source, asset}
 * @return {boolean}
 */
function isServed(servedAssets, subscription) {
    return resolveSide(servedAssets, subscription.base) !== null && resolveSide(servedAssets, subscription.quote) !== null
}

/**
 * Describe the first side of a subscription that is not served. Decides nothing, for the log only.
 * @param {ServedAssets} servedAssets - result of getServedAssets
 * @param {Object} subscription - subscription with base and quote sides, each {source, asset}
 * @return {Object|null} {side, source, asset, reason}, or null when the subscription is served
 */
function explainUnserved(servedAssets, subscription) {
    for (const name of ['base', 'quote']) {
        const side = subscription[name]
        if (resolveSide(servedAssets, side))
            continue
        const entry = servedAssets.get(side.source)
        let reason = reasonNotListed
        if (!entry)
            reason = reasonNoSource
        else if (!entry.baseAsset)
            reason = reasonBaseAssets
        return {side: name, source: side.source, asset: side.asset.code, reason}
    }
    return null
}

module.exports = {getServedAssets, isServed, resolveSide, explainUnserved}

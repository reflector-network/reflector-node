const {ContractTypes} = require('@reflector/reflector-shared')

/**
 * @param {string} source - data source name
 * @param {{code: string}} baseAsset - base asset
 * @returns {string} the cache key of a (data source, base asset) pair; the one rule for every key of the price cache
 */
function formatSourceAssetKey(source, baseAsset) {
    return `${source}_${baseAsset.code}`
}

/**
 * The (data source, base asset) pairs of the oracle and beam contracts of a cluster config. A peer's price item is
 * kept only for one of these pairs. Keys are built as `getAssetsMap` builds them: `<dataSource>_<baseAsset.code>`.
 * @param {{contracts: Map<string, object>}} config - cluster config
 * @returns {Map<string, Array<{source: string, type: number, code: string}>>} the pairs under each key
 */
function getConfigSyncSources(config) {
    const sources = new Map()
    if (!config?.contracts)
        return sources
    for (const contract of config.contracts.values()) {
        if (contract.type !== ContractTypes.ORACLE && contract.type !== ContractTypes.ORACLE_BEAM)
            continue
        const {dataSource, baseAsset} = contract
        const key = formatSourceAssetKey(dataSource, baseAsset)
        const entry = {source: dataSource, type: baseAsset.type, code: baseAsset.code}
        const entries = sources.get(key)
        if (entries)
            entries.push(entry)
        else
            sources.set(key, [entry])
    }
    return sources
}

/**
 * @param {Map<string, Array<{source: string, type: number, code: string}>>} sources - result of getConfigSyncSources
 * @param {*} source - source of a peer's item, as it came
 * @param {{type: number, code: string}} baseAsset - base asset of a peer's item
 * @returns {boolean} true only when the pair is one of the config; a source that is not a string never matches
 */
function acceptsSyncSource(sources, source, baseAsset) {
    if (typeof source !== 'string' || !(sources instanceof Map))
        return false
    const entries = sources.get(formatSourceAssetKey(source, baseAsset))
    return Array.isArray(entries)
        && entries.some(entry => entry.source === source && entry.type === baseAsset.type && entry.code === baseAsset.code)
}

module.exports = {getConfigSyncSources, acceptsSyncSource, formatSourceAssetKey}

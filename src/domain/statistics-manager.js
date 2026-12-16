const {mapToPlainObject, ContractTypes} = require('@reflector/reflector-shared')
const nodesManager = require('../domain/nodes/nodes-manager')
const logger = require('../logger')
const {loggableHost} = require('../utils/requests-helper')
const {gatewayRequest} = require('../utils/gateway-request')
const container = require('./container')
const gatewayModes = require('./gateway-modes')
const {toLoggedMetrics} = require('./gateway-metrics')
const fetchRecords = require('./prices/fetch-records')

class ContractStatistics {
    constructor(contractId, type) {
        if (!contractId)
            throw new Error('contractId is required')
        this.contractId = contractId
        this.type = type
        this.lastProcessedTimestamp = 0
        this.totalProcessed = 0
        this.submittedTransactions = 0
        this.isInitialized = false
    }

    setLastProcessedTimestamp(timestamp) {
        this.lastProcessedTimestamp = timestamp
        this.totalProcessed++
    }

    incSubmittedTransactions() {
        this.submittedTransactions++
    }

    setLastContractData(isInitialized) {
        this.isInitialized = isInitialized
    }

    getStatistics() {
        return {
            contractId: this.contractId,
            lastProcessedTimestamp: this.lastProcessedTimestamp,
            totalProcessed: this.totalProcessed,
            submittedTransactions: this.submittedTransactions
        }
    }
}

class OracleStatistics extends ContractStatistics {
    constructor(contractId, type) {
        super(contractId, type)
        this.lastOracleTimestamp = 0
    }

    setLastOracleData(lastOracleTimestamp, isInitialized) {
        this.setLastContractData(isInitialized)
        this.lastOracleTimestamp = lastOracleTimestamp
    }

    getStatistics() {
        return {
            ...super.getStatistics(),
            lastOracleTimestamp: this.lastOracleTimestamp
        }
    }
}

class SubscriptionsStatistics extends ContractStatistics {
    constructor(contractId) {
        super(contractId, ContractTypes.SUBSCRIPTIONS)
        this.lastSubscriptionId = 0
    }

    setLastSubscriptionData(lastSubscriptionId, isInitialized, syncDataHash) {
        this.setLastContractData(isInitialized)
        this.lastSubscriptionId = lastSubscriptionId
        this.syncDataHash = syncDataHash
    }

    setSubscriptionTriggerTimestamp(timestamp) {
        this.triggerTimestamp = timestamp
    }

    getStatistics() {
        return {
            ...super.getStatistics(),
            lastSubscriptionId: this.lastSubscriptionId,
            syncDataHash: this.syncDataHash,
            triggerTimestamp: this.triggerTimestamp
        }
    }
}

class DAOStatistics extends ContractStatistics {
    constructor(contractId) {
        super(contractId, ContractTypes.DAO)
        this.lastBallotId = 0
        this.lastUnlock = 0
    }

    setLastDAOData(lastBallotId, lastUnlock, isInitialized) {
        this.setLastContractData(isInitialized)
        this.lastBallotId = lastBallotId
        this.lastUnlock = lastUnlock
    }

    getStatistics() {
        return {
            ...super.getStatistics(),
            lastBallotId: this.lastBallotId,
            lastUnlock: this.lastUnlock
        }
    }
}

class StatisticsManager {
    constructor() {
        this.startTime = Date.now()
        this.lastProcessedTimestamp = 0
        this.totalProcessed = 0
        this.submittedTransactions = 0
        this.gatewaysMetrics = []
        this.processedHashes = new Map()
        this.__lastGatewayMetricsDate = new Date().toISOString()
        this.__metricsWorker()
    }

    /**
     * How many gateways the node has configured and how many answered the last metrics request; null until a metrics
     * round has found the settings
     * @type {{configured: number, answering: number, signedOnly: boolean}|null}
     * @private
     */
    __gateways = null

    async __metricsWorker() {
        try {
            //the modes are settled first: a key-mode gateway due for its hourly signed try and whatever an earlier
            //settling left undone are asked here, and a probe still running for a gateway that refused a request (it
            //starts at the refusal) is waited for, so this round's requests already go by the settled modes. A failure
            //does not cost the round: it polls by the modes as they are
            try {
                await gatewayModes.probeDue()
            } catch (err) {
                logger.warn({msg: 'Gateway modes could not be settled; the next metrics round tries again', err: err?.message})
            }
            const gateways = container?.settingsManager?.gateways
            const {urls} = gateways || {}
            const gatewayUrls = urls || [] //urls is null when no gateways are configured; this path never goes direct

            const metrics = []
            let answering = 0
            //one at a time: the node allows two host lookups in flight and refuses a third (ssrf-validator.js), so
            //asking every gateway at once refused the third and later ones named by a host, every minute
            for (let i = 0; i < gatewayUrls.length; i++) {
                const currentGateway = gatewayUrls[i]
                try {
                    //signed, or with key 1 in the header, by the gateway's mode
                    const response = await gatewayRequest(currentGateway, '/metrics')
                    //a string is what a changed content type gives: it is no metrics answer
                    if (response.data === null || typeof response.data !== 'object' || Array.isArray(response.data)) {
                        const error = new Error('Gateway metrics answer is not a JSON object')
                        error.safeMessage = error.message
                        throw error
                    }
                    //webhooks by host and no error texts: an older gateway files a webhook under its path
                    metrics[i] = toLoggedMetrics(response.data)
                    answering++
                } catch (e) {
                    metrics[i] = 'n/a'
                    //the host only: a gateway url can carry a token in its path
                    logger.warn({msg: 'Failed to send metrics data', host: loggableHost(currentGateway), err: e.safeMessage || e.message})
                }
            }
            if (gateways)
                this.__gateways = {
                    configured: (gateways.configuredUrls || gatewayUrls).length,
                    answering,
                    signedOnly: gateways.signedOnly === true
                }
            const gatewaysMetrics = {
                gatewaysCount: gatewayUrls.length,
                from: this.__lastGatewayMetricsDate,
                to: this.__lastGatewayMetricsDate = new Date().toISOString(),
                metrics
            }
            logger.addMetrics(gatewaysMetrics)
        } catch (err) {
            logger.error({err, msg: 'Metrics worker error'})
        } finally {
            //unref: a running node is kept alive by its servers and sockets, not by this housekeeping timer, and an
            //armed ref'd timer only stops a test process from exiting
            this.__metricsTimeout = setTimeout(() => this.__metricsWorker(), 60000)
            this.__metricsTimeout.unref()
        }
    }

    /**
     * @type {Map<string, ContractStatistics>}
     */
    __contractStatistics = new Map()

    __getContracStatistics(contractId, type) {
        let contractStatistics = this.__contractStatistics.get(contractId)
        if (!contractStatistics) {
            switch (type) {
                case ContractTypes.ORACLE:
                case ContractTypes.ORACLE_BEAM:
                    contractStatistics = new OracleStatistics(contractId, type)
                    break
                case ContractTypes.SUBSCRIPTIONS:
                    contractStatistics = new SubscriptionsStatistics(contractId)
                    break
                case ContractTypes.DAO:
                    contractStatistics = new DAOStatistics(contractId)
                    break
                default:
                    contractStatistics = new ContractStatistics(contractId)
            }
        }
        this.__contractStatistics.set(contractId, contractStatistics)
        return contractStatistics
    }

    __getContractHashes(contractId) {
        if (!this.processedHashes.has(contractId)) {
            this.processedHashes.set(contractId, [])
        }
        return this.processedHashes.get(contractId)
    }

    setLastProcessedTimestamp(contractId, type, timestamp) {
        const contractStatistics = this.__getContracStatistics(contractId, type)
        contractStatistics.setLastProcessedTimestamp(timestamp)
        this.lastOracleTimestamp = timestamp
        this.totalProcessed++
    }

    incSubmittedTransactions(contractId, type) {
        const contractStatistics = this.__getContracStatistics(contractId, type)
        contractStatistics.incSubmittedTransactions()
        this.submittedTransactions++
    }

    setLastOracleData(contractId, lastOracleTimestamp, isInitialized, type) {
        const oracleStatistics = this.__getContracStatistics(contractId, type)
        oracleStatistics.setLastOracleData(lastOracleTimestamp, isInitialized)
    }

    setLastSubscriptionData(contractId, lastSubscriptionId, isInitialized, syncDataHash) {
        const contractStatistics = this.__getContracStatistics(contractId, ContractTypes.SUBSCRIPTIONS)
        contractStatistics.setLastSubscriptionData(lastSubscriptionId, isInitialized, syncDataHash)
    }

    setSubscriptionTriggerTimestamp(contractId, timestamp) {
        const contractStatistics = this.__getContracStatistics(contractId, ContractTypes.SUBSCRIPTIONS)
        contractStatistics.setSubscriptionTriggerTimestamp(timestamp)
    }

    setLastDAOData(contractId, lastBallotId, lastUnlock, isInitialized) {
        const contractStatistics = this.__getContracStatistics(contractId, ContractTypes.DAO)
        contractStatistics.setLastDAOData(lastBallotId, lastUnlock, isInitialized)
    }

    setProcessedTx(contractId, txHash) {
        const hashes = this.__getContractHashes(contractId)
        hashes.push(txHash)
        if (hashes.length > 10) {
            hashes.shift() //keep only last 10 hashes
        }
    }

    getStatistics() {
        const settingsStatistics = container.settingsManager.statistics
        const connectedNodes = nodesManager.getConnectedNodes()
        const contractStatistics = mapToPlainObject(this.__contractStatistics)
        const processedHashes = mapToPlainObject(this.processedHashes)
        const currentTime = Date.now()
        return {
            startTime: this.startTime,
            uptime: currentTime - this.startTime,
            currentTime,
            lastProcessedTimestamp: this.lastProcessedTimestamp,
            totalProcessed: this.totalProcessed,
            submittedTransactions: this.submittedTransactions,
            connectedNodes,
            oracleStatistics: contractStatistics, //legacy
            contractStatistics,
            processedHashes,
            dataFetch: {fetches: fetchRecords.getAll(), gateways: this.__gateways},
            ...settingsStatistics
        }
    }

    remove(contractId) {
        this.__contractStatistics.delete(contractId)
    }

    /**
     * Remove all not in list contract statistics
     * @param {string[]} contractIds - contract id
     */
    setContractIds(contractIds) {
        const allKeys = [...this.__contractStatistics.keys()]
        for (const contractId of allKeys) {
            if (contractIds.indexOf(contractId) === -1) {
                this.remove(contractId)
                this.processedHashes.delete(contractId)
            }
        }
    }
}

module.exports = new StatisticsManager()
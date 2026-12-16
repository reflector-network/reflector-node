const {Transaction, rpc, xdr} = require('@stellar/stellar-sdk')
const {normalizeTimestamp} = require('@reflector/reflector-shared')
const logger = require('../logger')
const {safeUrl} = require('./log-redaction')

/**
 * @typedef {import('@stellar/stellar-sdk').Account} Account
 * @typedef {import('@stellar/stellar-sdk').rpc.Api.SendTransactionResponse} SendTransactionResponse
 * @typedef {import('@stellar/stellar-sdk').rpc.Api.GetFailedTransactionResponse} GetFailedTransactionResponse
 * @typedef {import('@stellar/stellar-sdk').rpc.Api.GetSuccessfulTransactionResponse} GetSuccessfulTransactionResponse
 * @typedef {import('@reflector/reflector-shared').PendingTransactionBase} PendingTransactionBase
 */

const txTimeoutMessage = 'Tx timed out.'
//a soroban rpc that accepts the connection and never answers must count as a failure, so the next url is tried
const rpcTimeout = 15000

//The url that answered last, per configured url list. Without it every request walked the list in configured order, so a
//first url that hangs cost its whole deadline on every request and the node abstained on every tick until that url
//recovered. The same helper lives in reflector-shared helpers/rpc-helper.js. Each node already reads from its own
//configured urls, so the preference changes which of them answers, not what a payload is built from
const lastGoodUrls = new Map()
//distinct url lists one process uses: one per network, and a node runs on one network
const maxRememberedUrlLists = 16
//a preference is dropped this long after it was set, so the configured order - the primary first - is tried again: a
//node that failed over once would otherwise stay on a secondary that lags the primary long after the primary recovered
const urlPreferenceTtl = 10 * 60 * 1000

/**
 * @param {string[]|Iterable<string>|string} urls - configured urls, in whatever form a caller passed them
 * @returns {string[]} urls as an array, unchanged if it already was one
 */
function __toUrlList(urls) {
    if (Array.isArray(urls))
        return urls
    if (typeof urls !== 'string' && typeof urls?.[Symbol.iterator] === 'function')
        return Array.from(urls)
    return [urls]
}

/**
 * @param {string[]|Iterable<string>|string} urls - configured urls
 * @returns {string[]} the url that answered last first, then the others in configured order; the configured order
 * alone once the preference is older than urlPreferenceTtl
 */
function orderByLastGood(urls) {
    urls = __toUrlList(urls)
    const key = urls.join('\n')
    const preferred = lastGoodUrls.get(key)
    const index = preferred ? urls.indexOf(preferred.url) : -1
    if (index < 0)
        return urls
    if (Date.now() - preferred.since >= urlPreferenceTtl) {
        lastGoodUrls.delete(key)
        return urls
    }
    //only the first occurrence moves: a url listed twice is still asked twice, so a failing request makes as many
    //attempts as it did without the preference
    return [urls[index], ...urls.slice(0, index), ...urls.slice(index + 1)]
}

/**
 * @param {string[]|Iterable<string>|string} urls - configured urls
 * @param {string} url - the url that answered
 */
function rememberGoodUrl(urls, url) {
    urls = __toUrlList(urls)
    const key = urls.join('\n')
    const previous = lastGoodUrls.get(key)
    //the time is kept while the same url keeps answering, so a preference still expires ten minutes after it was set
    const since = previous && previous.url === url ? previous.since : Date.now()
    //deleted and set again, so the first entry is always the list used longest ago
    lastGoodUrls.delete(key)
    lastGoodUrls.set(key, {url, since})
    if (lastGoodUrls.size > maxRememberedUrlLists)
        lastGoodUrls.delete(lastGoodUrls.keys().next().value)
}

/**
 * Forgets every remembered url. A test seam: nothing in src/ calls it
 */
function resetUrlPreference() {
    lastGoodUrls.clear()
}

/**
 * @param {SendTransactionResponse|GetFailedTransactionResponse} submitResult - transaction submit result
 * @param {string} txXdr - transaction xdr for fallback
 * @returns {Error}
 */
function getSubmissionError(submitResult, txXdr) {
    const resultXdr = (submitResult.resultXdr ?? submitResult.errorResult)
    const errorName = resultXdr?.result?.type
    const code = errorName ? xdr.TransactionResultCode.fromName(errorName).value : undefined
    const error = new Error(`Transaction submit failed: ${submitResult.status}. Error name: ${errorName}, code: ${code}`)
    error.status = submitResult.status
    error.errorResultXdr = resultXdr?.toXdr('base64') ?? null
    error.hash = submitResult.hash
    error.meta = submitResult.resultMetaXdr?.toXdr('base64') ?? null
    error.tx = submitResult.envelopeXdr?.toXdr('base64') ?? txXdr
    error.latestLedgerCloseTime = submitResult.latestLedgerCloseTime
    error.code = code
    error.errorName = errorName ?? submitResult.status
    return error
}

/**
 * @callback RequestFunction
 * @param {rpc.Server} server - soroban rpc server
 * @returns {Promise<any>}
 */

/**
 * Tries the url that answered last for the same list first (see lastGoodUrls). A request no url answers still fails
 * after three attempts over every url, as before, so a node that cannot read still abstains
 * @param {string[]|Iterable<string>|string} sorobanRpc - urls
 * @param {RequestFunction} requestFn - request function
 * @returns {Promise<any>}
 */
async function makeServerRequest(sorobanRpc, requestFn) {
    if (!sorobanRpc || sorobanRpc.length < 1)
        throw new Error('No soroban rpc urls provided')
    for (let i = 0; i < 3; i++) { //max 3 attempts
        const errAggr = []
        try {
            for (const serverRpc of orderByLastGood(sorobanRpc)) {
                try {
                    const server = new rpc.Server(serverRpc, {allowHttp: true, timeout: rpcTimeout})
                    //sdk 17.0.1 forwards only the headers from the constructor options; the deadline has to live on the http client
                    server.httpClient.defaults.timeout = rpcTimeout
                    const result = await requestFn(server)
                    rememberGoodUrl(sorobanRpc, serverRpc)
                    return result
                } catch (e) {
                    //the url as it may be logged: a provider key can sit in its path
                    errAggr.push({url: safeUrl(serverRpc) || 'invalid url', err: e})
                }
            }
            throw new Error('Failed to invoke RPC method on all provided URLs', {cause: {errAggr}})
        } catch (e) {
            if (i === 2) {
                throw e
            }
            console.warn({msg: 'RPC call failed, retrying', attempt: i + 1, err: e?.cause?.errAggr || e.message})
        }
        await new Promise(resolve => setTimeout(resolve, 300))
    }
}

/**
 * @param {string} network - network
 * @param {string[]} sorobanRpc - soroban rpc urls
 * @param {PendingTransactionBase} pendingTx - transaction
 * @param {DecoratedSignature[]} signatures - signatures
 * @param {string} runnerInfo - runner info
 * @returns {Promise<GetSuccessfulTransactionResponse>}
 */
async function submitTransaction(network, sorobanRpc, pendingTx, signatures, runnerInfo) {
    let attempts = 100
    const hash = pendingTx.hashHex
    let falseErrorHandled = false

    const maxTime = Number(pendingTx.transaction.timeBounds.maxTime)
    const currentTimeInSeconds = normalizeTimestamp(Date.now(), 1000) / 1000

    logger.debug({msg: 'Submitting transaction', ...runnerInfo, account: pendingTx.transaction.source, sequence: pendingTx.transaction.sequence, fee: pendingTx.transaction.fee, maxTime, currentTime: currentTimeInSeconds, hash})

    const txXdr = pendingTx.transaction.toXdr() //Get the raw XDR for the transaction to avoid modifying the transaction object
    const tx = new Transaction(txXdr, network) //Create a new transaction object from the XDR

    function processResponse(response) {
        const error = getSubmissionError(response, txXdr)
        attempts--
        if (error.errorName === 'TRY_AGAIN_LATER' || error.errorName === 'NOT_FOUND') {
            return
        } else if ((error.errorName === 'txBadSeq' || error.errorName === 'txTooLate') && !falseErrorHandled) { //when tx is already submitted, but was not found, txBadSeq or txTooLate can be thrown on submit
            logger.debug({msg: `${error.errorName} error. Retry attempt`, ...runnerInfo, txType: pendingTx.type, hash, falseErrorHandled})
            falseErrorHandled = true
            return
        }
        throw error
    }

    signatures.forEach(signature => tx.addDecoratedSignature(signature))

    let isTxTooLate = false
    let latestLedgerCloseTime = 0

    const ensureIsNotTimedOut = () => {
        if (isTxTooLate) {
            logger.debug({msg: `Transaction is too late`, ...runnerInfo, txType: pendingTx.type, hash, maxTime, latestLedgerCloseTime})
            throw new Error(txTimeoutMessage)
        }
    }

    while (attempts > 0) {
        const getTransactionFn = async (server) => {
            const response = await server.getTransaction(hash)
            latestLedgerCloseTime = response.latestLedgerCloseTime
            isTxTooLate = maxTime < latestLedgerCloseTime
            return response
        }
        //check if the transaction is already submitted
        let response = await makeServerRequest(sorobanRpc, getTransactionFn)
        if (response.status === 'SUCCESS') {
            logger.trace({msg: `Transaction is already submitted`, ...runnerInfo, txType: pendingTx.type, hash})
            response.hash = hash
            return response
        }

        //submit the transaction if it's not found
        if (response.status === 'NOT_FOUND') {
            ensureIsNotTimedOut()
            const sendTransactionFn = async (server) => await server.sendTransaction(tx)
            const submitResult = await makeServerRequest(sorobanRpc, sendTransactionFn)
            logger.debug({msg: `Transaction is sent`, ...runnerInfo, txType: pendingTx.type, hash, status: submitResult.status})
            if (!['PENDING', 'DUPLICATE'].includes(submitResult.status)) {
                processResponse(submitResult)
                await new Promise(resolve => setTimeout(resolve, 1000))
                continue
            }
        } else if (response.status === 'FAILED') {
            processResponse(response)
        }

        response = await makeServerRequest(sorobanRpc, getTransactionFn)
        let getResultAttempts = 10
        while ((response.status === 'PENDING' || response.status === 'NOT_FOUND') && getResultAttempts > 0) {
            ensureIsNotTimedOut()
            await new Promise(resolve => setTimeout(resolve, 500))
            response = await makeServerRequest(sorobanRpc, getTransactionFn)
            getResultAttempts--
        }

        response.hash = hash //Add hash to response to avoid return new object
        if (response.status !== 'SUCCESS') {
            processResponse(response)
            continue
        }
        return response
    }
    throw new Error(`Failed to submit transaction. ${JSON.stringify(runnerInfo)}. Tx type: ${pendingTx.type}, hash: ${hash}`)
}

const eventsPageSize = 1000
const maxEventPages = 50

/**
 * Reads the contract events from a ledger on, page by page. The first page starts at the ledger; every later page
 * continues from the cursor of the answer before it. The read stops at the ledger of the last event read, and the next
 * read continues from there, when a page is still full and the read cannot go on: at the maxEventPages cap, and when
 * the answer has no cursor or the cursor that was sent. A read that ends on a short or an empty page returns the latest
 * ledger of the answer.
 * @param {string} contractId - contract id
 * @param {number} lastProcessedLedger - last processed ledger
 * @param {string[]} sorobanRpc - soroban rpc urls
 * @returns {Promise<{events: any[], lastLedger: number}>}
 */
async function getLastContractEvents(contractId, lastProcessedLedger, sorobanRpc) {
    const events = new Map()
    let latestLedger = null
    let cursor = null
    for (let page = 1; page <= maxEventPages; page++) {
        const response = await loadEvents(lastProcessedLedger, eventsPageSize, sorobanRpc, contractId, cursor)
        latestLedger = response.latestLedger
        if (response.events.length === 0)
            break
        response.events.forEach(e => events.set(e.id, e))
        const lastEvent = response.events[response.events.length - 1]
        logger.debug({msg: 'Loaded events', contract: contractId, eventCount: events.size, page, lastEventLedger: lastEvent.ledger})
        if (response.events.length < eventsPageSize)
            break
        //a full page that cannot be followed or may not be: the next read continues from its last event, so nothing after it is skipped
        if (!response.cursor || response.cursor === cursor)
            return {events: [...events.values()], lastLedger: lastEvent.ledger}
        if (page === maxEventPages) {
            logger.warn({msg: 'Contract events read stopped at the page cap; the next read continues from the last event read', contract: contractId, pages: maxEventPages, lastLedger: lastEvent.ledger})
            return {events: [...events.values()], lastLedger: lastEvent.ledger}
        }
        cursor = response.cursor
    }

    return {events: [...events.values()], lastLedger: latestLedger}
}

/**
 * @param {string[]} sorobanRpc - soroban rpc urls
 * @param {string} contractId - contract id
 * @returns {Promise<{oldestLedger: number, latestLedger: number}>}
 */
async function getEventsLedgerInfo(sorobanRpc, contractId) {
    const lastLedger = await makeServerRequest(sorobanRpc, async (server) => (await server.getLatestLedger())?.sequence)
    const {oldestLedger, latestLedger} = await loadEvents(lastLedger, 1, sorobanRpc, contractId)
    return {oldestLedger, latestLedger}
}

async function loadEvents(startLedger, limit, sorobanRpc, contractId, cursor) {
    const filters = [{type: 'contract', contractIds: [contractId]}]
    const request = cursor ? {filters, cursor, limit} : {filters, startLedger, limit}
    return await makeServerRequest(sorobanRpc, async (server) => {
        try {
            const data = await server.getEvents(request)
            return data
        } catch (e) {
            logger.error({msg: 'Error loading events', contract: contractId, startLedger, err: e.message})
            throw e
        }
    })
}

/**
 * @param {string} account - account address
 * @param {string[]} sorobanRpc - soroban rpc urls
 * @returns {Account}
 */
async function getAccount(account, sorobanRpc) {
    return await makeServerRequest(sorobanRpc, async (server) => await server.getAccount(account))
}

module.exports = {
    submitTransaction,
    getLastContractEvents,
    getAccount,
    getEventsLedgerInfo,
    makeServerRequest,
    txTimeoutMessage,
    __resetUrlPreference: resetUrlPreference
}
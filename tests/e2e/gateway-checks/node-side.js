//Runs inside the node image, started by ../gateway-checks.js: the node's own gateway code and the exchanges connector
//it was built with, against real gateway containers. It prints one line of JSON and never prints a key.
const fs = require('fs')
const http = require('http')

const app = '/reflector-node/app'
const home = '/tmp/gateway-checks-home'
fs.mkdirSync(home, {recursive: true})
const container = require(`${app}/domain/container`)
//the logger opens its files under the home folder when it is first required
container.setHomeDir(home)
const gatewayModes = require(`${app}/domain/gateway-modes`)
const {gatewayRequest} = require(`${app}/utils/gateway-request`)
const {signRequest} = require(`${app}/utils/gateway-signature`)
const PriceProviderBase = require('/reflector-node/node_modules/@reflector/reflector-exchanges-connector/src/providers/price-provider-base')
const connectorVersion = require('/reflector-node/node_modules/@reflector/reflector-exchanges-connector/package.json').version

const urls = JSON.parse(process.env.GW_URLS)
const [newGateway, , , oldGateway] = urls
//the phase says what runs: `version` asks the new gateway for its version only, `largest` posts the largest batch to the
//gateways of GW_URLS and asks the sink of SINK_URL for its notification, the default runs every other check
const phase = process.env.GW_PHASE || 'main'
const largestJson = 1048576
//the root of the largest batch, which tells its posts in the sink from the others
const largestRoot = 'gateway-checks-largest'
const key1 = process.env.GW_KEY1
const key2 = process.env.GW_KEY2

class CheckProvider extends PriceProviderBase {
    name = 'check'
}

function gatewaysState(list) {
    return {urls: list, configuredUrls: list, challenge: 'gateway-checks', gatewayValidationKey: key1, gatewaySigningKey: key2}
}

async function settle(list) {
    const state = gatewaysState(list)
    container.settingsManager = {gateways: state}
    gatewayModes.setGateways(state)
    await gatewayModes.probeDue()
}

async function metricsOf(url) {
    try {
        const {data} = await gatewayRequest(url, '/metrics')
        return {answered: true, totalCount: data?.totalCount}
    } catch (e) {
        return {answered: false, reason: e.safeMessage || `status ${e.response?.status || 'none'}`}
    }
}

/**
 * Asks a gateway without the node's code
 * @param {string} url - gateway
 * @param {string} [key] - sent in the key header; no header at all without it
 * @returns {Promise<number|string>} the http status, or `failed` with the reason
 */
function plainStatus(url, key) {
    const {hostname, port} = new URL(url)
    return new Promise(resolve => {
        http.get({host: hostname, port, path: '/', headers: key === undefined ? {} : {'x-gateway-validation': key}, timeout: 5000}, res => {
            res.resume()
            resolve(res.statusCode)
        }).on('error', e => resolve(`failed ${e.code}`))
    })
}

/**
 * Asks a gateway for its metrics with a request signed by the node's own signing code, and reads the answer as it
 * comes, without the node's decryption
 * @param {string} url - gateway
 * @returns {Promise<object>} the status, the content type, the size, whether the body parses as JSON and its first
 * byte; never the body
 */
function metricsAsSent(url) {
    const {hostname, port} = new URL(url)
    const headers = signRequest(key2, 'GET', '/metrics')
    return new Promise(resolve => {
        http.get({host: hostname, port, path: '/metrics', headers, timeout: 5000}, res => {
            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('end', () => {
                const body = Buffer.concat(chunks)
                let json = true
                try {
                    JSON.parse(body.toString('utf8'))
                } catch (e) {
                    json = false
                }
                resolve({status: res.statusCode, contentType: res.headers['content-type'], bytes: body.length, json, firstByte: body[0]})
            })
        }).on('error', e => resolve({status: `failed ${e.code}`}))
    })
}

/**
 * Posts a batch encrypted, or clear and signed when `encrypted` is false
 * @param {string} url - gateway
 * @param {object} batch - the batch
 * @param {boolean} encrypted - whether the body is sent encrypted
 * @returns {Promise<object>} what the gateway answered
 */
async function postBatch(url, batch, encrypted) {
    try {
        const response = await gatewayRequest(url, '/notifications', {method: 'POST', data: batch, encrypted})
        return {taken: true, data: response.data, requestBytes: response.config?.data?.length}
    } catch (e) {
        const body = e.response ? (() => {
            try {
                return JSON.parse(Buffer.from(e.response.data).toString())
            } catch (err) {
                return null
            }
        })() : null
        return {taken: false, status: e.response?.status, error: body?.error, reason: e.safeMessage || `status ${e.response?.status || 'none'}`}
    }
}

/**
 * @param {string} sink - the sink's url
 * @returns {object} a batch whose JSON is exactly 1,048,576 bytes: one notification, whose webhook is the sink and whose
 * event is padded
 */
function largestBatch(sink) {
    const batch = {notifications: [{urls: [`${sink}/largest`], data: {update: {event: ''}}}], events: ['gateway-checks'], root: largestRoot, verifier: 'gateway-checks', contract: 'gateway-checks'}
    const padding = largestJson - Buffer.byteLength(JSON.stringify(batch))
    batch.notifications[0].data.update.event = 'x'.repeat(padding)
    if (Buffer.byteLength(JSON.stringify(batch)) !== largestJson)
        throw new Error('The largest batch is not 1048576 bytes long')
    return batch
}

/**
 * Asks the sink for what it received, until that is enough or the time is up
 * @param {string} sink - sink url
 * @param {function(object[]): boolean} [enough] - whether what it received is enough; by default one post
 * @returns {Promise<object[]>} every post it received, oldest first
 */
async function receivedBy(sink, enough = received => received.length > 0) {
    const until = Date.now() + 15000
    for (;;) {
        const received = await new Promise(resolve => {
            http.get(`${sink}/received`, res => {
                let text = ''
                res.on('data', chunk => text += chunk)
                res.on('end', () => resolve(JSON.parse(text)))
            }).on('error', () => resolve([]))
        })
        if (enough(received) || Date.now() > until)
            return received
        await new Promise(resolve => setTimeout(resolve, 500))
    }
}

async function main() {
    if (phase === 'version') {
        await settle([newGateway])
        try {
            const {data} = await gatewayRequest(newGateway, '/')
            process.stdout.write(JSON.stringify({version: data?.version}) + '\n')
        } catch (e) {
            process.stdout.write(JSON.stringify({version: null, reason: e.safeMessage || `status ${e.response?.status || 'none'}`}) + '\n')
        }
        return
    }
    if (phase === 'largest') {
        await settle(urls)
        const sink = process.env.SINK_URL
        const batch = largestBatch(sink)
        const event = batch.notifications[0].data.update.event
        const isLargest = entry => entry?.update?.root === largestRoot
        const result = {jsonBytes: Buffer.byteLength(JSON.stringify(batch)), posts: {}}
        //one gateway after the other, each once the sink has the post of the one before: the next post of this batch the
        //sink gets is the one of the gateway just posted to
        for (const url of urls) {
            const before = (await receivedBy(sink, () => true)).filter(isLargest).length
            const post = await postBatch(url, batch, true)
            const arrived = (await receivedBy(sink, received => received.filter(isLargest).length > before)).filter(isLargest)[before]
            post.sunk = {received: !!arrived, whole: arrived?.update?.event === event}
            result.posts[url] = post
        }
        process.stdout.write(JSON.stringify(result) + '\n')
        return
    }
    const result = {connectorVersion, modes: {}, metrics: {}, plain: {}, mixed: {}}

    //every kind of gateway in one list
    await settle(urls)
    for (const url of urls) {
        result.modes[url] = gatewayModes.getMode(url)
        result.metrics[url] = await metricsOf(url)
    }
    result.plain.key1 = await plainStatus(newGateway, key1)
    result.plain.key2 = await plainStatus(newGateway, key2)
    //the old gateway that was started with an empty key answers a request that carries no key at all
    result.plain.keylessOldWithoutKey = await plainStatus(urls[2])
    //the new gateway's answer to a signed request for its metrics, as it comes before the node opens it
    result.metricsAsSent = await metricsAsSent(newGateway)

    //one old and one new gateway, as a node has them while its operator replaces gateways: real price requests
    const mixed = [oldGateway, newGateway]
    await settle(mixed)
    const tookSigningList = PriceProviderBase.setGateway(mixed, key1, false, {key: key2, urls: gatewayModes.getSignedUrls()})
    //a webhook batch the way the node posts one, with no notification in it, so the gateways post nothing
    const batch = {notifications: [], events: ['gateway-checks'], root: 'gateway-checks', verifier: 'gateway-checks', contract: 'gateway-checks'}
    result.webhook = {}
    //the node asks for an encrypted body; an old gateway is sent key 1 and the body as it is
    for (const url of mixed)
        result.webhook[url] = await postBatch(url, batch, true)
    //the same batch signed and clear: a new gateway takes only an encrypted body
    result.clearBatch = await postBatch(newGateway, batch, false)
    //a notification whose url is the sink, a container on the gateways' network; root, contract and verifier each have a
    //value of their own, so that each is seen in its own place of the post
    const sink = process.env.SINK_URL
    const notification = {urls: [`${sink}/hook`], data: {update: {event: 'gateway-checks-event'}}}
    const sunk = await postBatch(newGateway, {
        ...batch, notifications: [notification], events: ['event-one', 'event-two'],
        root: 'gateway-checks-root', contract: 'gateway-checks-contract', verifier: 'gateway-checks-verifier'
    }, true)
    const received = await receivedBy(sink)
    result.sink = {taken: sunk.taken, count: received.length, update: received[0]?.update, verifier: received[0]?.verifier}
    for (const url of mixed)
        await metricsOf(url) //a gateway empties its count when it is read
    const provider = new CheckProvider()
    const minute = Math.floor(Date.now() / 60000) * 60 - 180 //a minute that is closed
    const candles = []
    const failures = []
    for (let i = 0; i < 6; i++) {
        try {
            const {data} = await provider.__makeRequest(`https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1&since=${minute - 600}`)
            const rows = Object.values(data.result).find(Array.isArray) || []
            candles.push(JSON.stringify(rows.find(row => row[0] === minute) || null))
        } catch (e) {
            failures.push(e.code || e.status || e.message)
        }
    }
    result.mixed = {
        tookSigningList,
        signedUrls: gatewayModes.getSignedUrls(),
        fetched: candles.length,
        failures,
        candleFound: candles.every(c => c !== 'null'),
        sameCandle: new Set(candles).size === 1,
        served: {}
    }
    for (const url of mixed)
        result.mixed.served[url] = (await metricsOf(url)).totalCount

    //what the node wrote about its gateways
    await new Promise(resolve => setTimeout(resolve, 800))
    result.lines = fs.readFileSync(`${home}/logs/combined.log`, 'utf8').split('\n').filter(Boolean)
        .map(line => {
            try {
                return JSON.parse(line)
            } catch (e) {
                return null
            }
        })
        .filter(entry => entry && String(entry.msg).startsWith('Gateway'))
        .map(({level, msg, host, mode, version}) => ({level, msg, host, mode, version}))
    result.keyInLog = [key1, key2].some(key => fs.readFileSync(`${home}/logs/combined.log`, 'utf8').includes(key))
    process.stdout.write(JSON.stringify(result) + '\n')
}

main().then(() => process.exit(0), err => {
    process.stderr.write(`node-side check failed: ${err.stack || err.message}\n`)
    process.exit(1)
})

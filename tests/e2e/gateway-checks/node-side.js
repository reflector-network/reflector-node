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
const PriceProviderBase = require('/reflector-node/node_modules/@reflector/reflector-exchanges-connector/src/providers/price-provider-base')
const connectorVersion = require('/reflector-node/node_modules/@reflector/reflector-exchanges-connector/package.json').version

const urls = JSON.parse(process.env.GW_URLS)
const [newGateway, , , oldGateway] = urls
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

async function main() {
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

    //one old and one new gateway, as a node has them while its operator replaces gateways: real price requests
    const mixed = [oldGateway, newGateway]
    await settle(mixed)
    const tookSigningList = PriceProviderBase.setGateway(mixed, key1, false, {key: key2, urls: gatewayModes.getSignedUrls()})
    //a webhook batch the way the node posts one, with no notification in it, so the gateways post nothing
    const batch = {notifications: [], events: ['gateway-checks'], root: 'gateway-checks', verifier: 'gateway-checks', contract: 'gateway-checks'}
    result.webhook = {}
    for (const url of mixed)
        result.webhook[url] = await gatewayRequest(url, '/notifications', {method: 'POST', data: batch})
            .then(() => ({taken: true}), e => ({taken: false, reason: e.safeMessage || `status ${e.response?.status || 'none'}`}))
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

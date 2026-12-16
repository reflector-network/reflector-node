const fs = require('fs')
const path = require('path')
const {Keypair} = require('@stellar/stellar-sdk')
const {getDataHash} = require('@reflector/reflector-shared')
const {nodeHome, readJson, writeJson} = require('./env')
const nodes = require('./nodes')

//Gateway containers for the runner. A node refuses a gateway at a private or reserved address, so the containers
//sit on a Docker network whose addresses are neither. They can be reached from the node containers, which run on
//the host network, and not from the machine the runner itself runs on.
const images = {old: 'reflectornet/reflector-gateway:v1.0.7', new: 'reflector-gateway-e2e:1.2.1'}
//the label in front of the challenge that the second key of a node is made from
const signingLabel = 'gateway-signing:'

//Two separate sets of containers, so that the checks program can run beside a cluster the runner is testing: neither
//shares a network name, a subnet, a container name or an address with the other, and removing one set cannot touch
//the other. The scenarios use the first.
const sets = {
    scenarios: {network: {name: 'reflector-e2e-gw', subnet: '203.0.114.0/24'}, namePrefix: 'reflector-e2e-gw-', addressBase: '203.0.114'},
    checks: {network: {name: 'reflector-e2e-gwcheck', subnet: '203.0.115.0/24'}, namePrefix: 'reflector-e2e-gwcheck-', addressBase: '203.0.115'}
}

const gatewaysFile = index => path.join(nodeHome(index), 'gateways.json')
const backupFile = index => path.join(nodeHome(index), 'gateways.e2e-backup.json')

/**
 * The two gateway keys of a node, made the way the node makes them: its signature of the challenge, and of the
 * challenge behind the signing label. For handing on to a container or a check, never for printing.
 * @param {number} index - node index
 * @returns {{validationKey: string, signingKey: string}}
 */
function nodeKeys(index) {
    const keypair = Keypair.fromSecret(readJson(path.join(nodeHome(index), 'app.config.json')).secret)
    const {challenge} = readJson(gatewaysFile(index))
    const sign = text => Buffer.from(keypair.sign(Buffer.from(getDataHash(text, keypair.publicKey()), 'hex'))).toString('base64')
    return {validationKey: sign(challenge), signingKey: sign(signingLabel + challenge)}
}

/**
 * @param {{network: {name: string, subnet: string}, namePrefix: string, addressBase: string}} set - one gateway set
 * @returns {object} the functions that name a container, an address, a url or the network, bound to that set
 */
function bindSet(set) {
    const gatewayAddress = n => `${set.addressBase}.${10 + n}`
    const gatewayUrl = n => `http://${gatewayAddress(n)}:8080`
    const containerName = n => `${set.namePrefix}${n}`
    const addressPattern = new RegExp(`^${set.addressBase.replace(/\./g, '\\.')}\\.(\\d{1,3})$`)
    let removal = Promise.resolve()

    /**
     * @param {string} url - a gateway url
     * @returns {boolean} whether it names an address of this set's network
     */
    function inNetwork(url) {
        let hostname
        try {
            hostname = new URL(url).hostname
        } catch (err) {
            return false
        }
        const match = addressPattern.exec(hostname)
        return !!match && Number(match[1]) <= 255
    }

    /**
     * @param {{n: number, image: string, key: string}} spec - gateway number, image and the key it holds; an empty key
     * starts a gateway that checks nothing. The old image reads its key from GATEWAY_VALIDATION_KEY, every other image
     * from GATEWAY_SIGNING_KEY.
     * @returns {string[]} docker arguments that start the gateway
     */
    function runArgs({n, image, key}) {
        const setting = image === images.old ? 'GATEWAY_VALIDATION_KEY' : 'GATEWAY_SIGNING_KEY'
        return [
            'run', '-d', '--network', set.network.name, '--ip', gatewayAddress(n), '--name', containerName(n),
            '-e', `${setting}=${key}`, image
        ]
    }

    /**
     * Removes every container of this set, then its network: for the library's own exports the scenarios' set, for
     * forSet('checks') the checks program's; the containers and the network of the other set are left alone. Nothing
     * of it existing is not an error. Two removals asked for at the same time run one after the other, so the second
     * finds nothing left.
     * @returns {Promise<void>}
     */
    function removeAll() {
        const run = removal.then(removeNow)
        removal = run.catch(() => {})
        return run
    }

    async function removeNow() {
        const names = (await nodes.docker(['ps', '-a', '--filter', `name=${set.namePrefix}`, '--format', '{{.Names}}']))
            .split('\n').map(name => name.trim()).filter(name => name.startsWith(set.namePrefix))
        if (names.length)
            await nodes.docker(['rm', '-f', ...names])
        const networks = (await nodes.docker(['network', 'ls', '--filter', `name=${set.network.name}`, '--format', '{{.Name}}']))
            .split('\n').map(name => name.trim())
        if (networks.includes(set.network.name))
            await nodes.docker(['network', 'rm', set.network.name])
    }

    /**
     * Starts from nothing: what an earlier run left is removed first
     * @returns {Promise<void>}
     */
    async function createNetwork() {
        await removeAll()
        await nodes.docker(['network', 'create', '--subnet', set.network.subnet, set.network.name])
    }

    /**
     * @param {{n: number, image: string, key: string}} spec - see runArgs
     * @returns {Promise<void>}
     */
    async function start(spec) {
        await nodes.docker(runArgs(spec))
    }

    /**
     * Asks a gateway for its root from a container on the host network, which is how a node container reaches it
     * @param {number} n - gateway number
     * @returns {Promise<string>} the http status, or `failed` with the reason
     */
    function ask(n) {
        const {hostname, port} = new URL(gatewayUrl(n))
        const script = `require('http').get({host:'${hostname}',port:${port},path:'/',timeout:4000},r=>{console.log(r.statusCode);r.resume()})`
            + `.on('timeout',function(){this.destroy(new Error('timeout'))}).on('error',e=>console.log('failed '+(e.code||e.message)))`
        return nodes.docker(['run', '--rm', '--network', 'host', '--entrypoint', 'node', images.new, '-e', script])
    }

    /**
     * Reads the metrics of a gateway, with a key in the header, from a container on the host network. The key goes to
     * the container as an environment value, never on a command line the runner prints. A gateway empties its metrics
     * with every read, so a caller reads once.
     * @param {number} n - gateway number
     * @param {string} key - the key the gateway holds; for handing on, never for printing
     * @returns {Promise<object>} the parsed metrics
     */
    async function askMetrics(n, key) {
        const {hostname, port} = new URL(gatewayUrl(n))
        const script = `const o={host:'${hostname}',port:${port},path:'/metrics',timeout:4000,headers:{'x-gateway-validation':process.env.GATEWAY_KEY}};`
            + `require('http').get(o,r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>{let j=null;try{j=JSON.parse(b)}catch(e){}console.log(JSON.stringify({status:r.statusCode,body:j}))})})`
            + `.on('timeout',function(){this.destroy(new Error('timeout'))}).on('error',e=>console.log(JSON.stringify({status:'failed '+(e.code||e.message)})))`
        const out = await nodes.docker(['run', '--rm', '--network', 'host', '-e', `GATEWAY_KEY=${key}`, '--entrypoint', 'node', images.new, '-e', script])
        let answer = null
        try {
            answer = JSON.parse(out)
        } catch (err) {
            throw new Error(`The metrics of gateway ${containerName(n)} are unreadable`)
        }
        if (answer.status !== 200)
            throw new Error(`Gateway ${containerName(n)} answered its metrics request with ${answer.status}`)
        if (!answer.body || typeof answer.body !== 'object')
            throw new Error(`The metrics of gateway ${containerName(n)} are unreadable`)
        return answer.body
    }

    /**
     * Waits until every gateway answers. The 1.0.7 image starts its gateway ten seconds after the container.
     * @param {number[]} ns - gateway numbers
     * @param {number} [timeoutMs] - how long to wait
     * @returns {Promise<void>}
     */
    async function waitReady(ns, timeoutMs = 60000) {
        const deadline = Date.now() + timeoutMs
        let waiting = ns
        while (waiting.length) {
            const answers = await Promise.all(waiting.map(ask))
            waiting = waiting.filter((n, i) => !/^\d+$/.test(answers[i]))
            if (!waiting.length)
                return
            if (Date.now() > deadline)
                throw new Error(`Gateway container(s) ${waiting.map(containerName).join(', ')} did not answer within ${timeoutMs / 1000} s`)
            await new Promise(resolve => setTimeout(resolve, 2000))
        }
    }

    /**
     * For a program that starts gateways outside the runner: Ctrl-C removes them before the process ends with 130. The
     * runner has its own interrupt handling and calls a scenario's restore.
     * @param {function(): void} [onInterrupt] - called first when the interrupt comes
     */
    function removeOnInterrupt(onInterrupt = () => {}) {
        process.once('SIGINT', async () => {
            onInterrupt()
            try {
                await removeAll()
            } catch (err) {
                //the process ends either way, and the next run removes what is left before it starts
            }
            process.exit(130)
        })
    }

    return {
        network: set.network,
        gatewayUrl,
        inNetwork,
        containerName,
        runArgs,
        createNetwork,
        start,
        ask,
        askMetrics,
        waitReady,
        removeAll,
        removeOnInterrupt
    }
}

/**
 * Gives a node its gateway list for a scenario, with the challenge it has. The first call keeps a backup that
 * restoreNodeGateways puts back.
 * @param {number} index - node index
 * @param {string[]} urls - gateway urls
 * @param {boolean} [signedOnly] - whether the node sends only signed requests
 */
function setNodeGateways(index, urls, signedOnly = false) {
    if (!fs.existsSync(backupFile(index)))
        fs.copyFileSync(gatewaysFile(index), backupFile(index))
    writeJson(gatewaysFile(index), {urls, challenge: readJson(backupFile(index)).challenge, signedOnly})
}

/**
 * The gateway list a node had before any scenario gave it one: the backup setNodeGateways keeps when there is one, else
 * its gateways.json. The urls only; the challenge does not leave this function.
 * @param {number} index - node index
 * @returns {string[]} the urls; none when the node has no list
 * @throws {Error} when the file is not JSON; the text holds nothing of the file
 */
function ownGatewayUrls(index) {
    const file = fs.existsSync(backupFile(index)) ? backupFile(index) : gatewaysFile(index)
    if (!fs.existsSync(file))
        return []
    let list = null
    try {
        list = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
        //the parser's own text quotes the file, challenge and all
        throw new Error(`The gateway list of node${index} (${path.basename(file)}) cannot be read`)
    }
    return Array.isArray(list?.urls) ? list.urls.filter(url => typeof url === 'string') : []
}

/**
 * @param {number} index - node index
 * @returns {boolean} whether a backup was restored
 */
function restoreNodeGateways(index) {
    if (!fs.existsSync(backupFile(index)))
        return false
    fs.copyFileSync(backupFile(index), gatewaysFile(index))
    fs.unlinkSync(backupFile(index))
    return true
}

/**
 * @param {number} index - node index
 * @param {number} sinceMs - earliest entry time
 * @returns {Array<{host: string, mode: string}>} the modes the node settled for its gateways, oldest first
 */
function modeLines(index, sinceMs) {
    return nodes.readLogLines(index, sinceMs)
        .filter(entry => entry.msg === 'Gateway mode')
        .map(({host, mode}) => ({host, mode}))
}

/**
 * What each gateway of a node served, minute by minute: a gateway counts its requests and the node reads and
 * empties that count with every metrics round.
 * @param {number} index - node index
 * @param {number} sinceMs - earliest record time
 * @returns {Array<Array<number>>} one row per metrics round, one number per gateway in list order; -1 when it did not answer
 */
function gatewayCounts(index, sinceMs) {
    const dir = path.join(nodeHome(index), 'logs', 'metrics')
    if (!fs.existsSync(dir))
        return []
    const records = []
    for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.log'))) {
        for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
            if (!line)
                continue
            let record = null
            try {
                record = JSON.parse(line)
            } catch (err) {
                continue
            }
            if (record.gatewaysCount !== undefined && Array.isArray(record.metrics) && Date.parse(record.time) >= sinceMs)
                records.push(record)
        }
    }
    return records
        .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
        .map(record => record.metrics.map(metric => (Number.isFinite(metric?.totalCount) ? metric.totalCount : -1)))
}

const bound = Object.fromEntries(Object.entries(sets).map(([name, set]) => [name, bindSet(set)]))

/**
 * @param {'scenarios'|'checks'} name - the gateway set
 * @returns {object} the functions of the library that name a container, an address, a url or the network, working on
 * that set, with `images` and `nodeKeys` added
 */
function forSet(name) {
    if (!bound[name])
        throw new Error(`Unknown gateway set ${name}`)
    return {images, nodeKeys, ...bound[name]}
}

//the scenarios' set is what the library itself exports
module.exports = {
    ...forSet('scenarios'),
    forSet,
    nodeKeys,
    setNodeGateways,
    ownGatewayUrls,
    restoreNodeGateways,
    modeLines,
    gatewayCounts
}

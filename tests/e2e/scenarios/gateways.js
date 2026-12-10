const fs = require('fs')
const path = require('path')
const env = require('../lib/env')
const flow = require('../lib/flow')
const gateways = require('../lib/gateways')
const {contractOf} = require('../lib/config')
const subscriptions = require('./subscriptions')

const minute = 60000
//the module a node image has only from the release that talks to old and new gateways each in its own way
const modesModule = '/reflector-node/app/domain/gateway-modes.js'
//run in a process of its own inside a node container: prints the version of the exchanges connector the image holds
//and whether it takes a list of gateways to sign for. One that does not sends key 1 to a new gateway and gets 407.
const connectorDir = '/reflector-node/node_modules/@reflector/reflector-exchanges-connector'
const connectorProbe = `const c='${connectorDir}';console.log(require(c+'/package.json').version,`
    + `require(c+'/src/providers/price-provider-base').setGateway(null,null,false,{key:'probe',urls:[]})===true)`

/**
 * The three members the scenarios give gateways to, lowest index first
 * @param {object} raw - current config
 * @returns {{index: number, pubkey: string}[]}
 */
function membersOf(raw) {
    return env.listNodes().filter(node => raw.nodes[node.pubkey]).slice(0, 3)
}

/**
 * Which gateway each member gets: the first an old one, the second a new one, the third one of each
 * @param {{index: number}[]} members - three members
 * @returns {{n: number, index: number, kind: string}[]}
 */
function layout(members) {
    return [
        {n: 0, index: members[0].index, kind: 'old'},
        {n: 1, index: members[1].index, kind: 'new'},
        {n: 2, index: members[2].index, kind: 'old'},
        {n: 3, index: members[2].index, kind: 'new'}
    ]
}

const hostOf = n => new URL(gateways.gatewayUrl(n)).host

async function requires(ctx) {
    const {raw} = await flow.current(ctx)
    if (!contractOf(raw, 'oracle', 'exchanges'))
        return 'no exchanges oracle in the config'
    const members = membersOf(raw)
    if (members.length < 3)
        return 'fewer than three members have a home here'
    for (const image of Object.values(gateways.images)) {
        try {
            await ctx.nodes.docker(['image', 'inspect', '-f', '{{.Id}}', image])
        } catch (err) {
            return `gateway image ${image} is not on this machine`
        }
    }
    for (const {index} of members) {
        try {
            await ctx.nodes.docker(['exec', ctx.nodes.containerName(index), 'test', '-f', modesModule])
        } catch (err) {
            return `node${index} does not run an image that tells old and new gateways apart (set E2E_IMAGE and bootstrap)`
        }
        const connector = await ctx.nodes.docker(['exec', ctx.nodes.containerName(index), 'node', '-e', connectorProbe])
            .then(out => out.split('\n').pop().trim(), () => 'an unknown version')
        if (!connector.endsWith(' true'))
            return `node${index} runs exchanges connector ${connector.replace(/ false$/, '')}, which cannot sign gateway requests: `
                + '2.2.0-rc7 or later is needed (build the image with it, set E2E_IMAGE and bootstrap)'
    }
    try {
        await gateways.createNetwork()
        await gateways.start({n: 9, image: gateways.images.new, key: 'reachability-check'})
        //the gateway answers 407 to a request without a signature once it listens
        const answer = await gateways.waitReady([9], 30000).then(() => gateways.ask(9), err => err.message)
        if (answer !== '407')
            return `a container on the host network cannot reach the gateway network (${answer}); is Docker host networking enabled?`
    } finally {
        await gateways.removeAll()
    }
    return null
}

/**
 * Starts the four gateways, each with the key of the node that uses it, gives the three nodes their lists and
 * restarts them
 * @param {object} ctx - runner context
 * @returns {Promise<{members: object[], plan: object[], since: number, restartedAt: number}>} `since` is from
 * before the first restart, for reading logs; `restartedAt` from after the last one, for what all three nodes did
 * with their gateways
 */
async function giveGateways(ctx) {
    const {raw} = await flow.current(ctx)
    const members = membersOf(raw)
    const plan = layout(members)
    await gateways.createNetwork()
    for (const {n, index, kind} of plan) {
        const keys = gateways.nodeKeys(index)
        await gateways.start({n, image: gateways.images[kind], key: kind === 'new' ? keys.signingKey : keys.validationKey})
    }
    await gateways.waitReady(plan.map(g => g.n))
    const since = Date.now()
    for (const {index} of members) {
        gateways.setNodeGateways(index, plan.filter(g => g.index === index).map(g => gateways.gatewayUrl(g.n)))
        await ctx.nodes.restart(index)
    }
    const restartedAt = Date.now()
    ctx.log(`gateways: ${plan.map(g => `${hostOf(g.n)} ${g.kind} for node${g.index}`).join(', ')}`)
    return {members, plan, since, restartedAt}
}

/**
 * Notes a round read from the oracle. A read can be answered from an older ledger; that is not a round.
 * @param {number[]} seen - timestamps of the rounds so far, the newest last
 * @param {number} timestamp - the oracle's last timestamp as just read
 */
function noteRound(seen, timestamp) {
    if (timestamp > seen[seen.length - 1])
        seen.push(timestamp)
}

/**
 * @param {object} ctx - runner context
 * @param {number} index - node index
 * @param {number} since - earliest log entry
 * @param {string[]} hosts - the node's gateways
 * @returns {boolean} whether the node wrote that one webhook batch went through exactly these gateways
 */
function sentThroughBoth(ctx, index, since, hosts) {
    const wanted = [...hosts].sort().join(' ')
    return ctx.nodes.readLogLines(index, since)
        .some(entry => entry.msg === 'Webhook data sent to gateways' && [...(entry.hosts || [])].sort().join(' ') === wanted)
}

/**
 * Every gateway is in the mode its kind calls for: an old one gets the key, a new one signed requests
 * @param {object} ctx - runner context
 * @param {object[]} plan - gateways
 * @param {number} since - when the nodes were restarted
 * @returns {Promise<void>}
 */
async function modesSettled(ctx, plan, since) {
    const wanted = g => (g.kind === 'new' ? 'signed' : 'key')
    //the newest mode line per host decides
    const modeOf = g => gateways.modeLines(g.index, since).filter(line => line.host === hostOf(g.n)).pop()?.mode
    await ctx.wait(() => plan.every(g => modeOf(g) === wanted(g)), {
        timeout: 3 * minute, every: 5000, describe: 'every node to settle the mode of each of its gateways'
    }).catch(err => {
        throw new Error(`${err.message}; seen: ${plan.map(g => `node${g.index} ${hostOf(g.n)} ${modeOf(g) || 'no line'}`).join(', ')}`)
    })
    ctx.log(`modes: ${plan.map(g => `node${g.index} ${hostOf(g.n)} ${modeOf(g)}`).join(', ')}`)
}

/**
 * How often a text occurs in the logs a node wrote since a time
 * @param {number} index - node index
 * @param {number} since - earliest change of a log file
 * @param {string[]} texts - texts to look for
 * @returns {number}
 */
function occurrencesInLogs(index, since, texts) {
    const dir = path.join(env.nodeHome(index), 'logs')
    let count = 0
    for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.log'))) {
        const file = path.join(dir, name)
        if (fs.statSync(file).mtimeMs < since)
            continue
        const content = fs.readFileSync(file, 'utf8')
        for (const text of texts)
            count += content.split(text).length - 1
    }
    return count
}

/**
 * Gives every node its own gateway list back and removes the gateways. Each step is tried whatever became of the
 * others: a node that does not come back must leave neither another node on the test list nor the containers.
 * @param {object} ctx - runner context
 * @returns {Promise<void>}
 */
async function takeGatewaysAway(ctx) {
    const steps = env.listNodes().map(({index}) => async () => {
        if (gateways.restoreNodeGateways(index))
            await ctx.nodes.restart(index)
    })
    await flow.restoreAll(...steps, () => gateways.removeAll())
}

module.exports = [
    {
        id: 'GW1',
        title: 'Old and new gateways side by side',
        timeoutMs: 75 * minute,
        requires,
        async run(ctx) {
            const {raw} = await flow.current(ctx)
            const oracle = contractOf(raw, 'oracle', 'exchanges')
            const {members, plan, since, restartedAt} = await giveGateways(ctx)
            await modesSettled(ctx, plan, since)

            //the first update after the last restart is the starting point; six more must follow, none skipped
            const lastTimestamp = async () => (await ctx.chain.contractState(oracle.contractId)).lastTimestamp
            const first = await ctx.wait(async () => {
                const timestamp = await lastTimestamp()
                return timestamp > restartedAt ? timestamp : null
            }, {timeout: 3 * oracle.timeframe + 2 * minute, every: 15000, describe: 'the first exchanges update after the restarts'})
            const seen = [first]
            await ctx.wait(async () => {
                noteRound(seen, await lastTimestamp())
                return seen.length > 6
            }, {timeout: 8 * oracle.timeframe + 2 * minute, every: 20000, describe: 'six more exchanges updates'})
            const steps = seen.slice(1).map((timestamp, i) => timestamp - seen[i])
            if (steps.some(step => step !== oracle.timeframe))
                throw new Error(`An exchanges round was skipped: steps of ${steps.map(step => step / 1000).join(', ')} s for a timeframe of ${oracle.timeframe / 1000} s`)
            ctx.log(`six exchanges rounds in a row after ${new Date(first).toISOString()}`)

            //a node whose prices differed from the others' would never have its signature on an update that landed;
            //only updates from after the last restart count, when every node fetched through its test gateways
            const updates = (await ctx.chain.recentTransactions(oracle.admin, {since: restartedAt, knownPubkeys: flow.knownPubkeys(raw)}))
                .filter(tx => tx.successful && tx.calls.some(call => call.contract === oracle.contractId))
            const signedBy = pubkey => updates.filter(tx => tx.signers.includes(pubkey)).length
            ctx.log(`updates landed: ${updates.length}; signed by ${members.map(m => `node${m.index} ${signedBy(m.pubkey)}`).join(', ')}`)
            ctx.observed.push(...updates)
            const silent = members.filter(m => signedBy(m.pubkey) === 0)
            if (silent.length)
                throw new Error(`No landed exchanges update carries the signature of ${silent.map(m => `node${m.index}`).join(', ')}`)

            //the node with one gateway of each kind got answers from both, round after round
            const mixed = members[2].index
            const counts = gateways.gatewayCounts(mixed, since)
            const both = counts.filter(row => row.length === 2 && row[0] > 0 && row[1] > 0).length
            ctx.log(`node${mixed}: ${both} of ${counts.length} metrics rounds with requests through both gateways`)
            if (both < 3)
                throw new Error(`node${mixed} used both of its gateways in only ${both} metrics round(s): ${JSON.stringify(counts.slice(-8))}`)

            for (const {index} of members) {
                const refused = ctx.nodes.readLogLines(index, since).filter(entry => (entry.msg || '').startsWith('Gateway refuses both keys'))
                if (refused.length)
                    throw new Error(`node${index} wrote "Gateway refuses both keys" for ${refused.map(entry => entry.host).join(', ')}`)
                const keys = gateways.nodeKeys(index)
                const leaked = occurrencesInLogs(index, since, [keys.validationKey, keys.signingKey])
                if (leaked)
                    throw new Error(`A gateway key of node${index} is in its logs ${leaked} time(s)`)
            }
            ctx.log('no gateway refused both keys, and no gateway key is in a log')
        },
        restore: takeGatewaysAway
    },
    {
        id: 'GW2',
        title: 'Webhooks through an old and a new gateway',
        timeoutMs: 40 * minute,
        async requires(ctx) {
            return await requires(ctx) || await subscriptions[0].requires(ctx)
        },
        async run(ctx) {
            const {members, plan, since} = await giveGateways(ctx)
            await modesSettled(ctx, plan, since)
            //S1 creates a subscription and waits until a majority of the nodes has notified its webhook; with a
            //gateway list every node posts through its gateways
            await subscriptions[0].run(ctx)
            const mixed = members[2].index
            const hosts = plan.filter(g => g.index === mixed).map(g => hostOf(g.n)).sort()
            const batches = () => ctx.nodes.readLogLines(mixed, since)
                .filter(entry => entry.msg === 'Webhook data sent to gateways')
                .map(entry => [...(entry.hosts || [])].sort().join(' + '))
            //S1 returns when a majority has notified; this node may be the last, or post with the next trigger
            await ctx.wait(() => sentThroughBoth(ctx, mixed, since, hosts), {
                timeout: 7 * minute, every: 10000, describe: `node${mixed} to send a webhook batch through both of its gateways`
            }).catch(err => {
                throw new Error(`${err.message}; its batches went through: ${batches().join('; ') || 'nothing'}`)
            })
            ctx.log(`node${mixed}: webhook batch(es) through ${batches().join('; ')}`)
        },
        async restore(ctx) {
            //the gateway lists are put back also when the subscription cannot be cancelled
            await flow.restoreAll(() => subscriptions[0].restore(ctx), () => takeGatewaysAway(ctx))
        }
    }
]

module.exports.giveGateways = giveGateways
module.exports.noteRound = noteRound
module.exports.sentThroughBoth = sentThroughBoth

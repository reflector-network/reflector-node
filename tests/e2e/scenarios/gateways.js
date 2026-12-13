const fs = require('fs')
const path = require('path')
const env = require('../lib/env')
const flow = require('../lib/flow')
const gateways = require('../lib/gateways')
const {contractOf} = require('../lib/config')
const webhookSite = require('../lib/webhook-site')
const {verifyNotifications} = require('../lib/subscription')
const subscriptions = require('./subscriptions')

const minute = 60000
//the module a node image has only from the release that talks to old and new gateways each in its own way
const modesModule = '/reflector-node/app/domain/gateway-modes.js'
//the module that opens and seals webhook batches; an image built from a tree without it has no batch encryption,
//whatever release number its package carries
const batchModule = '/reflector-node/app/utils/batch-encryption.js'
//GW3 reads a node's log and metrics rows by the container's clock and compares them with times taken on the host
const maxClockDistance = 5000
//run in a node container: prints its clock
const clockProbe = 'console.log(Date.now())'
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

/**
 * @param {string} node - `node<i>`
 * @param {?string} printed - what the container printed for its clock, null when it could not be asked
 * @param {number} before - host time before the container was asked
 * @param {number} after - host time after it answered
 * @returns {?string} a skip reason, or null when the container's clock was within 5 s of the host's while it was asked
 */
function clockReason(node, printed, before, after) {
    const text = String(printed ?? '').trim().split('\n').pop().trim()
    if (!/^\d+$/.test(text))
        return `the clock of ${node} cannot be read`
    const at = Number(text)
    const distance = at < before ? before - at : at > after ? at - after : 0
    if (distance > maxClockDistance)
        return `the clock of ${node} differs from the host's by ${(distance / 1000).toFixed(1)} s (more than ${maxClockDistance / 1000} s)`
    return null
}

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
        try {
            await ctx.nodes.docker(['exec', ctx.nodes.containerName(index), 'test', '-f', batchModule])
        } catch (err) {
            return `node${index} runs an image without batch encryption (build the image from this tree, set E2E_IMAGE and bootstrap)`
        }
        const connector = await ctx.nodes.docker(['exec', ctx.nodes.containerName(index), 'node', '-e', connectorProbe])
            .then(out => out.split('\n').pop().trim(), () => 'an unknown version')
        if (!connector.endsWith(' true'))
            return `node${index} runs exchanges connector ${connector.replace(/ false$/, '')}, which cannot sign gateway requests: `
                + '2.2.0 or later is needed (build the image with it, set E2E_IMAGE and bootstrap)'
    }
    //A node whose own list names gateways of the test network fetches through them only; the network is removed below and
    //after the scenario, and the list put back names gateways that are gone. Every member counts, not only the three
    //that get a test list: nothing is removed while one of them depends on it.
    for (const {index} of env.listNodes().filter(node => raw.nodes[node.pubkey])) {
        if (gateways.ownGatewayUrls(index).some(gateways.inNetwork))
            return `node${index}'s own gateway list names gateways of the test network; empty the members' lists and remove those containers first`
    }
    for (const {index} of members) {
        const before = Date.now()
        const printed = await ctx.nodes.docker(['exec', ctx.nodes.containerName(index), 'node', '-e', clockProbe]).catch(() => null)
        const reason = clockReason(`node${index}`, printed, before, Date.now())
        if (reason)
            return reason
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

/**
 * @param {object[]} lines - log entries of a node
 * @param {string} host - `host:port` of a gateway
 * @returns {object[]} the lines that settled the host in key mode
 */
function keyModeLinesOf(lines, host) {
    return lines.filter(entry => entry.msg === 'Gateway mode' && entry.host === host && entry.mode === 'key')
}

/**
 * @param {object[]} lines - log entries of a node
 * @param {string} host - `host:port` of a gateway
 * @returns {object[]} the warnings that the host refuses signed requests
 */
function refusalWarningsOf(lines, host) {
    return lines.filter(entry => (entry.msg || '').startsWith('Gateway refuses signed requests') && entry.host === host)
}

/**
 * @param {object} [stats] - what the orchestrator holds of a node's statistics
 * @param {string} host - `host:port` of a gateway
 * @returns {boolean} whether the node reports that the gateway refuses signed requests
 */
function refusalIssueIn(stats, host) {
    return (stats?.connectionIssues || []).includes(`Gateway ${host} refuses signed requests`)
}

/**
 * @param {object} [stats] - what the orchestrator holds of a node's statistics
 * @param {string} host - `host:port` of a gateway
 * @returns {boolean} whether the node reports its issues and the gateway's refusal is not among them; no statistics or
 * no list of issues is "not known yet", not "gone"
 */
function refusalIssueGone(stats, host) {
    return Array.isArray(stats?.connectionIssues) && !refusalIssueIn(stats, host)
}

/**
 * @param {object[]} lines - log entries of a node, oldest first, from a time before it was restarted
 * @returns {object[]} the entries of the process that started last after that time: from its first start entry on
 * @throws {Error} when there is no start entry, which leaves nothing known of the new process
 */
function linesOfNewProcess(lines) {
    const at = lines.findIndex(entry => (entry.msg || '').startsWith('Starting reflector node'))
    if (at < 0)
        throw new Error('The node\'s log holds no start entry since the restart')
    return lines.slice(at)
}

/**
 * @param {object[]} lines - as for linesOfNewProcess
 * @returns {number} the time of the new process's start entry, by the clock of the container that wrote it
 * @throws {Error} when there is no start entry, or its time cannot be read
 */
function bootTimeOf(lines) {
    const at = Date.parse(linesOfNewProcess(lines)[0].time)
    if (!Number.isFinite(at))
        throw new Error('The start entry of the node\'s new process has no readable time')
    return at
}

/**
 * @param {Array<Array<number>>} rows - what gatewayCounts gives
 * @returns {Array<Array<number>>} the rows with columns: a node writes one row with none at boot, before its list is applied
 */
function withColumns(rows) {
    return rows.filter(row => row.length > 0)
}

/**
 * The node polls every gateway's /metrics once a minute and logs one number per gateway in list order, -1 when the
 * read failed. A 1.0.7 gateway answers /metrics only to key 1, so a number in the column of the refused gateway means
 * the node sent key 1, and an answer empties that gateway's numbers.
 * @param {Array<Array<number>>} rows - what gatewayCounts gives: one row per metrics round, the refused gateway first, the kept second
 * @returns {Array<Array<number>>} the rows it checked: those with columns
 * @throws {Error} when there is no row with columns yet, or the refused gateway was read in any round
 */
function checkRefusedColumn(rows) {
    const checked = withColumns(rows)
    if (!checked.length)
        throw new Error('The node logged no metrics rounds yet')
    if (checked.some(row => row.length !== 2))
        throw new Error(`Metrics rows without two columns: ${JSON.stringify(checked)}`)
    if (checked.some(row => row[0] !== -1))
        throw new Error('The node read the metrics of the old gateway, which a 1.0.7 gateway gives only to key 1: '
            + JSON.stringify(checked))
    return checked
}

/**
 * checkRefusedColumn, and the kept gateway's column shows that the feed went through it
 * @param {Array<Array<number>>} rows - see checkRefusedColumn
 * @throws {Error} when checkRefusedColumn does, or the kept gateway answered in fewer than three rounds
 */
function checkGatewayColumns(rows) {
    const checked = checkRefusedColumn(rows)
    const answered = checked.filter(row => row[1] > 0).length
    if (answered < 3)
        throw new Error(`The kept gateway served requests in only ${answered} metrics round(s): ${JSON.stringify(checked)}`)
}

/**
 * @param {string[]} verifiers - the members whose valid notification the webhook holds, as verifyNotifications gives them (public keys)
 * @param {{index: number, pubkey: string, gateways: string}[]} wanted - nodes, each with the words for its gateways
 * @returns {{index: number, pubkey: string, gateways: string}[]} the wanted nodes with no valid notification yet
 */
function missingNotifiers(verifiers, wanted) {
    return wanted.filter(node => !verifiers.includes(node.pubkey))
}

/**
 * Waits until the webhook of the subscription S1 ran last holds a valid notification of each node. S1 itself waits
 * for a majority only, which two nodes make without the third.
 * @param {object} ctx - runner context; `lastSubscription` is what S1 left
 * @param {{index: number, pubkey: string, gateways: string}[]} wanted - nodes, each with the words for its gateways
 * @returns {Promise<void>}
 */
async function waitNotifiedBy(ctx, wanted) {
    const subscription = ctx.lastSubscription
    if (!subscription)
        throw new Error('S1 left no subscription whose notifications could be read')
    const named = nodes => nodes.map(node => `node${node.index} (${node.gateways})`).join(', ')
    let missing = wanted
    await ctx.wait(async () => {
        const {verifiers} = verifyNotifications(await webhookSite.requests(subscription.hook), subscription)
        missing = missingNotifiers(verifiers, wanted)
        return missing.length === 0
    }, {
        timeout: 3 * minute, every: 15000,
        describe: `the notifications of subscription ${subscription.subscriptionId} from ${wanted.map(node => `node${node.index}`).join(', ')}`
    }).catch(err => {
        throw new Error(`${err.message}; no notification of ${named(missing)}`)
    })
    ctx.log(`the webhook got the notification of ${named(wanted)}`)
}

/**
 * @param {object[]} updates - transactions read from the chain
 * @param {string} contractId - the oracle
 * @param {string} pubkey - a node
 * @returns {object[]} the successful updates of the oracle that carry the node's signature
 */
function signedUpdates(updates, contractId, pubkey) {
    return updates.filter(tx => tx.successful && tx.calls.some(call => call.contract === contractId) && tx.signers.includes(pubkey))
}

/**
 * @param {object} ctx - runner context
 * @param {number} index - node index
 * @param {number} since - earliest log entry
 * @param {string} host - `host:port` of a gateway
 * @returns {number} how many webhook batches the node sent that went through the host
 */
function batchesNaming(ctx, index, since, host) {
    return ctx.nodes.readLogLines(index, since)
        .filter(entry => entry.msg === 'Webhook data sent to gateways' && (entry.hosts || []).includes(host)).length
}

/**
 * What a gateway of 1.0.7 says of its own work in /metrics: `totalCount` counts every request it proxied upstream (a
 * GET of /gateway under `dataStreams`, a webhook post under `webhooks`, which has one entry per destination host with
 * its own `totalCount`) after the key check; a request refused for its key (407) is not counted at all. `errors` maps
 * the text of a failure to how often it happened.
 * @param {object} metrics - the gateway's answer
 * @returns {{proxied: number, webhookPosts: number, errors: number}}
 * @throws {Error} when the object is not of that shape: not knowing is not "served nothing"
 */
function servedNumbers(metrics) {
    const unknown = () => new Error('the old gateway\'s metrics have an unknown shape')
    const isMap = value => value && typeof value === 'object' && !Array.isArray(value)
    if (!isMap(metrics) || !Number.isFinite(metrics.totalCount) || !isMap(metrics.errors))
        throw unknown()
    if (metrics.webhooks !== undefined && !isMap(metrics.webhooks))
        throw unknown()
    const count = value => (Number.isFinite(value) ? value : 0)
    const sum = map => Object.values(map || {}).reduce((total, entry) => total + count(entry?.totalCount), 0)
    return {
        proxied: metrics.totalCount,
        webhookPosts: sum(metrics.webhooks),
        errors: Object.values(metrics.errors).reduce((total, count) => total + (Number.isFinite(count) ? count : 0), 0)
    }
}

/**
 * @param {{proxied: number, webhookPosts: number}} numbers - see servedNumbers
 * @throws {Error} when the gateway proxied a request or attempted a webhook post
 */
function assertServedNothing(numbers) {
    if (numbers.proxied > 0 || numbers.webhookPosts > 0)
        throw new Error(`the old gateway served ${numbers.proxied} proxied request(s) and ${numbers.webhookPosts} webhook post(s)`)
}

/**
 * Waits until the node has landed more exchanges rounds in a row, each with its signature
 * @param {object} ctx - runner context
 * @param {object} oracle - the exchanges oracle of the config
 * @param {{pubkey: string}} member - the node
 * @param {object} raw - current config
 * @param {number} after - only updates from this time on count
 * @param {number} count - rounds wanted
 * @returns {Promise<void>}
 */
async function signedRoundsInARow(ctx, oracle, member, raw, after, count) {
    const lastTimestamp = async () => (await ctx.chain.contractState(oracle.contractId)).lastTimestamp
    const first = await ctx.wait(async () => {
        const timestamp = await lastTimestamp()
        return timestamp > after ? timestamp : null
    }, {timeout: 3 * oracle.timeframe + 2 * minute, every: 15000, describe: `the first exchanges update after ${new Date(after).toISOString()}`})
    const seen = [first]
    await ctx.wait(async () => {
        noteRound(seen, await lastTimestamp())
        return seen.length > count
    }, {timeout: (count + 2) * oracle.timeframe + 2 * minute, every: 20000, describe: `${count} more exchanges updates`})
    const steps = seen.slice(1).map((timestamp, i) => timestamp - seen[i])
    if (steps.some(step => step !== oracle.timeframe))
        throw new Error(`An exchanges round was skipped: steps of ${steps.map(step => step / 1000).join(', ')} s for a timeframe of ${oracle.timeframe / 1000} s`)
    const updates = (await ctx.chain.recentTransactions(oracle.admin, {since: after, knownPubkeys: flow.knownPubkeys(raw)}))
    const mine = signedUpdates(updates, oracle.contractId, member.pubkey)
    ctx.observed.push(...updates.filter(tx => tx.successful))
    if (mine.length < count)
        throw new Error(`Only ${mine.length} of the ${count} exchanges rounds in a row carry the signature of node${member.index}`)
    ctx.log(`${count + 1} exchanges rounds in a row after ${new Date(after).toISOString()}; node${member.index} signed ${mine.length} update(s)`)
}

/**
 * Replaces a gateway's container with another at the same address
 * @param {object} ctx - runner context
 * @param {number} n - gateway number
 * @param {string} kind - `old` or `new`
 * @param {string} key - the key the new container holds
 * @returns {Promise<void>}
 */
async function replaceGateway(ctx, n, kind, key) {
    await ctx.nodes.docker(['rm', '-f', gateways.containerName(n)])
    await gateways.start({n, image: gateways.images[kind], key})
    await gateways.waitReady([n])
    ctx.log(`gateway ${hostOf(n)} is now a ${kind} one`)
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
            //S1's own requirements first: the gateway check removes containers
            return await subscriptions[0].requires(ctx) || await requires(ctx)
        },
        async run(ctx) {
            const {members, plan, since} = await giveGateways(ctx)
            await modesSettled(ctx, plan, since)
            //S1 creates a subscription and waits until a majority of the nodes has notified its webhook; with a
            //gateway list every node posts through its gateways
            await subscriptions[0].run(ctx)
            //that majority can be made without either node of one gateway; each is the one witness of its kind of
            //gateway up to the subscriber. The first member has only an old gateway, the second only a new one (layout).
            await waitNotifiedBy(ctx, members.slice(0, 2).map(({index, pubkey}) => ({
                index, pubkey, gateways: plan.find(g => g.index === index).kind === 'old' ? 'only an old gateway' : 'only a new gateway'
            })))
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
    },
    {
        id: 'GW3',
        title: 'A node with the signedOnly flag never sends its key',
        timeoutMs: 100 * minute,
        async requires(ctx) {
            //S1's own requirements first: the gateway check removes containers
            return await subscriptions[0].requires(ctx) || await requires(ctx)
        },
        async run(ctx) {
            const {raw} = await flow.current(ctx)
            const oracle = contractOf(raw, 'oracle', 'exchanges')
            const member = membersOf(raw)[0]
            const {index} = member
            //the first gateway is replaced by an old one later, the second stays
            const [replaced, kept] = [0, 1]
            const [replacedHost, keptHost] = [hostOf(replaced), hostOf(kept)]
            const node = `node${index}`
            const stats = async () => (await ctx.orch.statistics()).nodeStatistics?.[member.pubkey]

            //1. two new gateways with the key of the second kind, the flag on, the node restarted
            await gateways.createNetwork()
            const keys = gateways.nodeKeys(index)
            for (const n of [replaced, kept])
                await gateways.start({n, image: gateways.images.new, key: keys.signingKey})
            await gateways.waitReady([replaced, kept])
            const since = Date.now()
            gateways.setNodeGateways(index, [replaced, kept].map(gateways.gatewayUrl), true)
            await ctx.nodes.restart(index)
            const restartedAt = Date.now()

            //2. both settle in signed mode, then two rounds in a row carry the node's signature
            const signedBoth = () => [replacedHost, keptHost].every(host =>
                gateways.modeLines(index, since).filter(line => line.host === host).pop()?.mode === 'signed')
            await ctx.wait(signedBoth, {timeout: 3 * minute, every: 5000, describe: `${node} to settle both gateways in signed mode`})
            await signedRoundsInARow(ctx, oracle, member, raw, restartedAt, 2)

            //3. the first gateway becomes an old one at the same address; the node restarts, so it remembers nothing
            await replaceGateway(ctx, replaced, 'old', keys.validationKey)
            //the old process gets the refusals too, between the swap and the restart; only the new process's own lines
            //count for the key mode and the one warning, and its boot probe is the moment a broken flag would take key mode
            const beforeRestart = Date.now()
            await ctx.nodes.restart(index)
            //for the rounds on the chain and the webhook batches of step 7
            const again = Date.now()
            //The new process's log and metrics rows are read by the container's own clock. The log from a minute before the
            //restart holds no start entry of the old process, which started in step 1, at least twenty minutes earlier; the
            //rows count from the time of the new process's start entry.
            const logSinceRestart = () => ctx.nodes.readLogLines(index, beforeRestart - minute)
            const bootAt = await ctx.wait(() => bootTimeOf(logSinceRestart()), {
                timeout: 2 * minute, every: 5000, describe: `the start entry of ${node}'s new process`
            })
            const rowsSinceBoot = () => gateways.gatewayCounts(index, bootAt)

            //4. five metrics rounds later the node never sent its key, warned once and reports the refusal
            await ctx.wait(() => withColumns(rowsSinceBoot()).length >= 5, {
                timeout: 12 * minute, every: 15000, describe: `five metrics rounds of ${node} after its restart`
            })
            const lines = linesOfNewProcess(logSinceRestart())
            const inKeyMode = keyModeLinesOf(lines, replacedHost)
            if (inKeyMode.length)
                throw new Error(`${node} settled ${replacedHost} in key mode ${inKeyMode.length} time(s)`)
            const warnings = refusalWarningsOf(lines, replacedHost)
            if (warnings.length !== 1)
                throw new Error(`${node} wrote ${warnings.length} warning(s) that ${replacedHost} refuses signed requests, not one`)
            await ctx.wait(async () => refusalIssueIn(await stats(), replacedHost), {
                timeout: 5 * minute, every: 15000, describe: `the orchestrator to show that ${node} reports ${replacedHost} refusing signed requests`
            })
            ctx.log(`${node}: no key mode for ${replacedHost}, one warning, the refusal is in its connection issues`)
            //the node polls every gateway's metrics each minute; the refused gateway's column must be -1 in every round, or
            //the node sent key 1 and emptied the old gateway's numbers, and the single read of step 5 would cover only a
            //minute or less. The kept gateway's column shows that the feed went through it.
            const rows = rowsSinceBoot()
            checkGatewayColumns(rows)
            const counted = withColumns(rows)
            ctx.log(`${node}: ${counted.length} metrics rounds since its start at ${new Date(bootAt).toISOString()}; `
                + `${replacedHost} never read, ${keptHost} served in ${counted.filter(row => row[1] > 0).length}`)

            //5. the old gateway's own numbers must show that it served nothing. Step 4 showed that no metrics read of the node
            //passed its key check, so nothing but this read empties the window and one read covers the whole time since the
            //gateway started. Reading the metrics empties them, so each read here is made once.
            const served = servedNumbers(await gateways.askMetrics(replaced, keys.validationKey))
            ctx.log(`old gateway ${replacedHost}: ${served.proxied} proxied, ${served.webhookPosts} webhook post(s), ${served.errors} error(s) since it started`)
            assertServedNothing(served)

            //6. two more rounds in a row with the node's signature, through the gateway that is left
            await signedRoundsInARow(ctx, oracle, member, raw, again, 2)

            //7. a webhook batch goes only to the gateway that is left
            await subscriptions[0].run(ctx)
            await ctx.wait(() => sentThroughBoth(ctx, index, again, [keptHost]), {
                timeout: 7 * minute, every: 10000, describe: `${node} to send a webhook batch through ${keptHost} alone`
            })
            if (batchesNaming(ctx, index, again, replacedHost))
                throw new Error(`${node} sent a webhook batch through ${replacedHost}, which refuses signed requests`)
            ctx.log(`${node}: webhook batches went through ${keptHost} only`)
            //the batch line shows that a gateway took the batch; this, that the subscriber got the node's notification
            await waitNotifiedBy(ctx, [{index, pubkey: member.pubkey, gateways: `signedOnly, through ${keptHost} alone`}])

            //8. a new gateway replaces the old one at its address; no new list, no restart of the node. The old one's numbers
            //are read once more first, so they also cover the webhook batch of step 7. That read rests on the rows as the
            //first did: a number in the refused column would have emptied the numbers, so they are checked again first.
            checkRefusedColumn(rowsSinceBoot())
            const servedLater = servedNumbers(await gateways.askMetrics(replaced, keys.validationKey))
            ctx.log(`old gateway ${replacedHost}: ${servedLater.proxied} proxied, ${servedLater.webhookPosts} webhook post(s), ${servedLater.errors} error(s) since step 5`)
            assertServedNothing(servedLater)
            await replaceGateway(ctx, replaced, 'new', keys.signingKey)
            const swappedAt = Date.now()
            await ctx.wait(async () => refusalIssueGone(await stats(), replacedHost), {
                timeout: 15 * minute, every: 20000, describe: `the connection issue of ${replacedHost} to be gone from the statistics of ${node}`
            })
            await subscriptions[0].run(ctx)
            await ctx.wait(() => sentThroughBoth(ctx, index, swappedAt, [replacedHost, keptHost]), {
                timeout: 7 * minute, every: 10000, describe: `${node} to send a webhook batch through both gateways again`
            })
            ctx.log(`${node}: webhook batches went through both gateways again, with no restart since ${new Date(swappedAt).toISOString()}`)
            await waitNotifiedBy(ctx, [{index, pubkey: member.pubkey, gateways: `signedOnly, through ${replacedHost} and ${keptHost}`}])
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
module.exports.keyModeLinesOf = keyModeLinesOf
module.exports.refusalWarningsOf = refusalWarningsOf
module.exports.refusalIssueIn = refusalIssueIn
module.exports.refusalIssueGone = refusalIssueGone
module.exports.clockReason = clockReason
module.exports.linesOfNewProcess = linesOfNewProcess
module.exports.bootTimeOf = bootTimeOf
module.exports.withColumns = withColumns
module.exports.checkRefusedColumn = checkRefusedColumn
module.exports.checkGatewayColumns = checkGatewayColumns
module.exports.missingNotifiers = missingNotifiers
module.exports.waitNotifiedBy = waitNotifiedBy
module.exports.signedUpdates = signedUpdates
module.exports.batchesNaming = batchesNaming
module.exports.servedNumbers = servedNumbers
module.exports.assertServedNothing = assertServedNothing

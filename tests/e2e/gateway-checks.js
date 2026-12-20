//Checks old and new gateways with the real code of every caller, in containers. Run: node tests/e2e/gateway-checks.js
//It starts gateway containers of both versions, runs the node's gateway code inside the node image and the
//orchestrator's gateway check inside a plain Node.js container, posts encrypted batches (also the largest one) and has a
//sink container record their notifications, starts one gateway from the admin dashboard's script,
//prints one line per check, writes a report under tests/e2e/reports and exits with 1 when a check fails.
//It needs no cluster. The keys are those of the first node home; they are handed to containers and never printed.
//Ctrl-C removes the containers and the network before the program ends.
const fs = require('fs')
const path = require('path')
const {pathToFileURL} = require('url')
const env = require('./lib/env')
const nodes = require('./lib/nodes')
const gateways = require('./lib/gateways').forSet('checks')

const nodeImage = process.env.E2E_IMAGE || 'reflector-node-gwtest'
const plainImage = 'node:24-alpine3.23'
const checksDir = path.join(__dirname, 'gateway-checks')
const dashboardScript = path.resolve(__dirname, '..', '..', '..', 'admin-dashboard', 'views', 'gateway', 'gateway-script.mjs')

const newVersion = '1.2.1'
const largestJson = 1048576
const sinkNumber = 6
const outdated = 'Gateway is outdated: create it again with the current script of the admin dashboard'
let interrupted = false
const refusesBoth = 'Gateway refuses both keys'

//the sink: records the JSON of every post it gets, and gives the list back on GET /received
const sinkScript = `const received=[];require('http').createServer((req,res)=>{if(req.method==='GET'){res.setHeader('content-type','application/json');return res.end(JSON.stringify(received))}`
    + `let text='';req.on('data',c=>text+=c);req.on('end',()=>{try{received.push(JSON.parse(text))}catch(e){}res.end('ok')})}).listen(8080)`

/**
 * Runs one of the scripts of gateway-checks/ in a container on the host network and parses its line of JSON
 * @param {string} image - image that has Node.js
 * @param {string} script - script name
 * @param {object} variables - environment of the script
 * @param {string[]} mounts - further volumes
 * @returns {Promise<object>}
 */
async function runInside(image, script, variables, mounts = []) {
    const args = ['run', '--rm', '--network', 'host', '-v', `${checksDir}:/checks:ro`]
    for (const mount of mounts)
        args.push('-v', mount)
    for (const [name, value] of Object.entries(variables))
        args.push('-e', `${name}=${value}`)
    const out = await nodes.docker([...args, '--entrypoint', 'node', image, `/checks/${script}`])
    return JSON.parse(out.split('\n').filter(Boolean).pop())
}

async function main() {
    const results = []
    const check = (name, pass, detail = '') => {
        results.push({name, pass: !!pass, detail})
        console.log(`${pass ? 'pass' : 'fail'}  ${name}${detail ? `  (${detail})` : ''}`)
    }
    const firstNode = env.listNodes()[0]
    if (!firstNode)
        throw new Error(`No node home under ${env.clusterDir}`)
    const keys = gateways.nodeKeys(firstNode.index)
    const variables = {GW_KEY1: keys.validationKey, GW_KEY2: keys.signingKey}
    //A a new gateway; B a new gateway started with key 1; C an old gateway started with an empty key; D an old gateway
    const kinds = [
        {n: 0, image: gateways.images.new, key: keys.signingKey},
        {n: 1, image: gateways.images.new, key: keys.validationKey},
        {n: 2, image: gateways.images.old, key: ''},
        {n: 3, image: gateways.images.old, key: keys.validationKey}
    ]
    const [a, b, c, d] = kinds.map(kind => gateways.gatewayUrl(kind.n))
    const notes = []
    gateways.removeOnInterrupt(() => {
        interrupted = true
        console.log('Interrupted: removing the gateway containers and their network')
    })
    try {
        await gateways.createNetwork()
        for (const kind of kinds)
            await gateways.start(kind)
        await gateways.waitReady(kinds.map(kind => kind.n))

        //the new gateway image has to be the 1.2.1 build, or the checks below prove nothing
        const asked = await runInside(nodeImage, 'node-side.js', {...variables, GW_PHASE: 'version', GW_URLS: JSON.stringify([a])})
        check(`new gateway: its signed answer to / names version ${newVersion}`, asked.version === newVersion, asked.version || asked.reason)
        if (asked.version !== newVersion)
            throw new Error(`The new gateway image is not ${newVersion}: build it from ../gateway`)

        //a container on the gateways' network that records what it is sent, for the notification a gateway posts
        const sinkUrl = gateways.gatewayUrl(sinkNumber)
        await nodes.docker(['run', '-d', '--network', gateways.network.name, '--ip', new URL(sinkUrl).hostname, '--name', gateways.containerName(sinkNumber),
            '--entrypoint', 'node', plainImage, '-e', sinkScript])
        await gateways.waitReady([sinkNumber])

        //the node's own code, in the node image
        const node = await runInside(nodeImage, 'node-side.js', {...variables, GW_URLS: JSON.stringify([a, b, c, d]), SINK_URL: sinkUrl})
        notes.push(`node image ${nodeImage}, exchanges connector ${node.connectorVersion}`)
        const warned = (url, text) => node.lines.some(line => line.host === new URL(url).host && line.msg.startsWith(text))
        check('node: a new gateway gets signed requests and answers', node.modes[a] === 'signed' && node.metrics[a].answered && !warned(a, refusesBoth) && !warned(a, outdated))
        //what the node reads from the new gateway's metrics, and what that gateway sent for them: the detail names the
        //content type and the size, never the body
        const sent = node.metricsAsSent
        const read = typeof node.metrics[a].totalCount === 'number'
        check('node: the metrics of a new gateway come back encrypted and are read',
            read && sent.status === 200 && String(sent.contentType || '').split(';')[0].trim() === 'application/octet-stream' && sent.json === false && sent.firstByte === 1,
            `read ${read ? 'with a numeric totalCount' : node.metrics[a].reason || 'without a numeric totalCount'}; sent ${sent.status} ${sent.contentType || 'no content type'}, ${sent.bytes} bytes`)
        check('node: a new gateway refuses the key in a header, whichever key', node.plain.key1 === 407 && node.plain.key2 === 407, `${node.plain.key1}, ${node.plain.key2}`)
        check('node: a new gateway started with key 1 is refused and warned about', node.modes[b] === 'signed' && !node.metrics[b].answered && warned(b, refusesBoth), node.metrics[b].reason)
        check('node: an old gateway gets the key, answers and is named as outdated', node.modes[d] === 'key' && node.metrics[d].answered && warned(d, outdated),
            node.lines.filter(line => line.host === new URL(d).host).map(line => `${line.msg.slice(0, 19)} ${line.mode || line.version || ''}`).join('; '))
        //an old gateway started with an empty key checks nothing: it answers a request without any key, and its answer to
        //the node's signed request carries no signature. The node has to treat that like a refusal and give it the key.
        check('node: an old gateway that checks nothing gets the key and answers',
            node.plain.keylessOldWithoutKey === 200 && node.modes[c] === 'key' && node.metrics[c].answered && warned(c, outdated),
            `without a key ${node.plain.keylessOldWithoutKey}, mode ${node.modes[c]}, metrics ${node.metrics[c].answered ? 'answered' : node.metrics[c].reason}`)
        const mixed = node.mixed
        check('node: the connector takes the list of gateways to sign for', mixed.tookSigningList === true && mixed.signedUrls.length === 1 && mixed.signedUrls[0] === a)
        check('node: with an old and a new gateway in one list, six price requests succeed', mixed.fetched === 6 && mixed.failures.length === 0, mixed.failures.join(', '))
        check('node: both gateways of that list served price requests', mixed.served[d] > 0 && mixed.served[a] > 0, `old ${mixed.served[d]}, new ${mixed.served[a]}`)
        check('node: the same closed minute came back the same through both gateways', mixed.candleFound && mixed.sameCandle)
        check('batch: the new gateway with key 2 takes an encrypted batch and answers ok, verified',
            node.webhook[a].taken && node.webhook[a].data?.ok === 1, node.webhook[a].reason || JSON.stringify(node.webhook[a].data))
        check('batch: the same batch signed and clear is refused with 415 batch.content-type',
            node.clearBatch.taken === false && node.clearBatch.status === 415 && node.clearBatch.error === 'batch.content-type',
            `${node.clearBatch.taken ? 'taken' : node.clearBatch.status} ${node.clearBatch.error || ''}`)
        check('batch: the old gateway with key 1 takes a batch with the key in the header',
            node.webhook[d].taken && node.webhook[d].data?.ok === 1, node.webhook[d].reason || JSON.stringify(node.webhook[d].data))
        const update = node.sink.update || {}
        check('batch: the notification of an encrypted batch reaches the sink with its event, events, root, contract and verifier',
            node.sink.taken && node.sink.count === 1 && update.event === 'gateway-checks-event' && JSON.stringify(update.events) === JSON.stringify(['event-one', 'event-two'])
            && update.root === 'gateway-checks-root' && update.contract === 'gateway-checks-contract' && node.sink.verifier === 'gateway-checks-verifier',
            `${node.sink.count} post(s) received`)
        check('node: no gateway key is in the node log', node.keyInLog === false)

        //the orchestrator's own check
        const orchestrator = await runInside(plainImage, 'orchestrator-side.js', {...variables, GW_URLS: JSON.stringify([a, b, c, d])},
            [`${env.settings.orchestratorDir}:/orch:ro`])
        const status = (set, url) => orchestrator[set][url]?.status
        const error = (set, url) => orchestrator[set][url]?.error || ''
        check('orchestrator: a new gateway is healthy', status('notAdding', a) === 'healthy' && !error('notAdding', a), `${status('notAdding', a)} ${error('notAdding', a)}`)
        check('orchestrator: a new gateway started with key 1 refuses both keys', status('notAdding', b) === 'unreachable' && error('notAdding', b).startsWith('Gateway refused both keys'), error('notAdding', b))
        check('orchestrator: an old gateway is outdated and told to be created again', status('notAdding', d) === 'outdated' && error('notAdding', d).includes('Create it again with the current script'), error('notAdding', d))
        check('orchestrator: its check tells the new gateway from the old one by kind', orchestrator.notAdding[a]?.kind === 'new' && orchestrator.notAdding[d]?.kind === 'old',
            `${orchestrator.notAdding[a]?.kind}, ${orchestrator.notAdding[d]?.kind}`)
        check('orchestrator: only a new gateway may be added', status('adding', a) === 'healthy'
            && [b, c, d].every(url => status('adding', url) === 'unreachable' && error('adding', url).startsWith('Gateway did not take a signed request')),
        [b, c, d].map(url => status('adding', url)).join(', '))
        check('orchestrator: a check without key 2 is refused for every gateway',
            [a, b, c, d].every(url => status('keyOnly', url) === 'unreachable'
                && error('keyOnly', url) === 'signingKey is required. Load the current admin dashboard to check gateways.'),
            [a, b, c, d].map(url => `${status('keyOnly', url)} ${error('keyOnly', url)}`).join('; '))

        //a gateway started with the line the admin dashboard prints
        const {formatCloudInit, gatewayImage} = await import(pathToFileURL(dashboardScript).href)
        const line = formatCloudInit({keys: [keys.signingKey], port: '8080'}).split('\n').find(text => text.includes('docker run'))
        const args = line.trim().replace(/^- docker /, '').split(' ')
        const published = await nodes.docker(['image', 'inspect', '-f', '{{.Id}}', gatewayImage]).then(() => true, () => false)
        if (!published)
            notes.push(`the image the script names, ${gatewayImage}, is not on this machine; the script's line was run with ${gateways.images.new} in its place`)
        const fifth = gateways.runArgs({n: 4, image: published ? gatewayImage : gateways.images.new, key: ''})
        const scripted = args.flatMap((arg, i) => {
            if (arg === '-p' || arg === '--name')
                return []
            if (args[i - 1] === '-p')
                return ['--network', gateways.network.name, '--ip', fifth[fifth.indexOf('--ip') + 1]]
            if (args[i - 1] === '--name')
                return ['--name', gateways.containerName(4)]
            return i === args.length - 1 && !published ? [gateways.images.new] : [arg]
        })
        const hardened = ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges'].every(option => scripted.includes(option))
        await nodes.docker(scripted)
        await gateways.waitReady([4])
        const e = gateways.gatewayUrl(4)
        const added = await runInside(plainImage, 'orchestrator-side.js', {...variables, GW_URLS: JSON.stringify([e])}, [`${env.settings.orchestratorDir}:/orch:ro`])
        check("dashboard: the script's docker line, with its hardening options, starts a gateway that may be added", hardened && added.adding[e]?.status === 'healthy',
            `${added.adding[e]?.status} ${added.adding[e]?.error || ''}`)

        //a new gateway with the notification limit set to the size of the largest JSON, which is below what its body needs
        const sixth = gateways.runArgs({n: 5, image: gateways.images.new, key: keys.signingKey})
        await nodes.docker([...sixth.slice(0, -1), '-e', `GATEWAY_MAX_NOTIFICATION_BYTES=${largestJson}`, sixth[sixth.length - 1]])
        await gateways.waitReady([5])
        const f = gateways.gatewayUrl(5)
        //its one notification goes to the sink, which gets it from each gateway in turn
        const largest = await runInside(nodeImage, 'node-side.js', {...variables, GW_PHASE: 'largest', GW_URLS: JSON.stringify([e, f]), SINK_URL: sinkUrl})
        const posted = url => largest.posts[url]
        const sunk = url => posted(url).sunk?.received === true && posted(url).sunk?.whole === true
        const sinkDetail = url => `sink ${posted(url).sunk?.received ? (posted(url).sunk.whole ? 'received it whole' : 'received it cut') : 'received nothing'}`
        check('batch: the largest batch, JSON of 1048576 bytes encrypted, is taken by the gateway of the dashboard script, whose body is 1048605 bytes, and its notification reaches the sink',
            largest.jsonBytes === largestJson && posted(e).taken && posted(e).data?.ok === 1 && posted(e).requestBytes === largestJson + 29
            && sunk(e),
            `json ${largest.jsonBytes}, body ${posted(e).requestBytes}, ${posted(e).reason || JSON.stringify(posted(e).data)}, ${sinkDetail(e)}`)
        check('batch: the same batch is taken by a gateway started with GATEWAY_MAX_NOTIFICATION_BYTES=1048576, and its notification reaches the sink',
            posted(f).taken && posted(f).data?.ok === 1 && sunk(f), `${posted(f).reason || JSON.stringify(posted(f).data)}, ${sinkDetail(f)}`)
    } finally {
        await gateways.removeAll()
    }

    const failed = results.filter(result => !result.pass)
    const report = [
        '# Gateway checks with real containers',
        '',
        `Run at ${new Date().toISOString()}. Gateway images: ${gateways.images.old} and ${gateways.images.new}.`,
        '',
        '| Check | Result | Detail |',
        '| --- | --- | --- |',
        ...results.map(result => `| ${result.name} | ${result.pass ? 'pass' : 'FAIL'} | ${result.detail.replace(/\|/g, '/')} |`),
        '',
        ...notes.map(note => `- ${note}`),
        ''
    ].join('\n')
    const file = path.join(__dirname, 'reports', `gateway-checks-${new Date().toISOString().replace(/[:.]/g, '-')}.md`)
    fs.mkdirSync(path.dirname(file), {recursive: true})
    fs.writeFileSync(file, report)
    for (const note of notes)
        console.log(`note  ${note}`)
    console.log(`${results.length - failed.length} of ${results.length} checks passed; report ${file}`)
    return failed.length ? 1 : 0
}

main().then(code => process.exit(code), err => {
    //after Ctrl-C the docker calls in flight fail; that is not a failure to report
    if (!interrupted)
        console.error(err.message)
    process.exit(interrupted ? 130 : 1)
})

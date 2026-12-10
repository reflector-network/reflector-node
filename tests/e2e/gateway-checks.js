//Checks old and new gateways with the real code of every caller, in containers. Run: node tests/e2e/gateway-checks.js
//It starts gateway containers of both versions, runs the node's gateway code inside the node image and the
//orchestrator's gateway check inside a plain Node.js container, starts one gateway from the admin dashboard's script,
//prints one line per check, writes a report under tests/e2e/reports and exits with 1 when a check fails.
//It needs no cluster. The keys are those of the first node home; they are handed to containers and never printed.
//Ctrl-C removes the containers and the network before the program ends.
const fs = require('fs')
const path = require('path')
const {pathToFileURL} = require('url')
const env = require('./lib/env')
const nodes = require('./lib/nodes')
const gateways = require('./lib/gateways')

const nodeImage = process.env.E2E_IMAGE || 'reflector-node-gwtest'
const plainImage = 'node:24-alpine3.23'
const checksDir = path.join(__dirname, 'gateway-checks')
const dashboardScript = path.resolve(__dirname, '..', '..', '..', 'admin-dashboard', 'views', 'gateway', 'gateway-script.mjs')

const outdated = 'Gateway is outdated: create it again with the current script of the admin dashboard'
let interrupted = false
const refusesBoth = 'Gateway refuses both keys'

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
    //A a new gateway; B a 1.1.0 gateway started with the old key; C an old gateway started with an empty key; D an old gateway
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

        //the node's own code, in the node image
        const node = await runInside(nodeImage, 'node-side.js', {...variables, GW_URLS: JSON.stringify([a, b, c, d])})
        notes.push(`node image ${nodeImage}, exchanges connector ${node.connectorVersion}`)
        const warned = (url, text) => node.lines.some(line => line.host === new URL(url).host && line.msg.startsWith(text))
        check('node: a new gateway gets signed requests and answers', node.modes[a] === 'signed' && node.metrics[a].answered && !warned(a, refusesBoth) && !warned(a, outdated))
        check('node: a new gateway refuses the key in a header, whichever key', node.plain.key1 === 407 && node.plain.key2 === 407, `${node.plain.key1}, ${node.plain.key2}`)
        check('node: a 1.1.0 gateway started with the old key is refused and warned about', node.modes[b] === 'signed' && !node.metrics[b].answered && warned(b, refusesBoth), node.metrics[b].reason)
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
        check('node: a webhook batch is taken by the old gateway with the key and by the new gateway signed',
            node.webhook[d].taken && node.webhook[a].taken, [d, a].map(url => node.webhook[url].reason).filter(Boolean).join('; '))
        check('node: no gateway key is in the node log', node.keyInLog === false)

        //the orchestrator's own check
        const orchestrator = await runInside(plainImage, 'orchestrator-side.js', {...variables, GW_URLS: JSON.stringify([a, b, c, d])},
            [`${env.settings.orchestratorDir}:/orch:ro`])
        const status = (set, url) => orchestrator[set][url]?.status
        const error = (set, url) => orchestrator[set][url]?.error || ''
        check('orchestrator: a new gateway is healthy', status('notAdding', a) === 'healthy' && !error('notAdding', a), `${status('notAdding', a)} ${error('notAdding', a)}`)
        check('orchestrator: a 1.1.0 gateway started with the old key refuses both keys', status('notAdding', b) === 'unreachable' && error('notAdding', b).startsWith('Gateway refused both keys'), error('notAdding', b))
        check('orchestrator: an old gateway is outdated and told to be created again', status('notAdding', d) === 'outdated' && error('notAdding', d).includes('Create it again with the current script'), error('notAdding', d))
        check('orchestrator: only a new gateway may be added', status('adding', a) === 'healthy'
            && [b, c, d].every(url => status('adding', url) === 'unreachable' && error('adding', url).startsWith('Gateway did not take a signed request')),
        [b, c, d].map(url => status('adding', url)).join(', '))
        check('orchestrator: for the released dashboard an old gateway keeps working and the advice is to update first',
            status('keyOnly', d) === 'outdated' && error('keyOnly', d).includes('keeps working') && status('keyOnly', a) !== 'healthy' && status('keyOnly', b) !== 'healthy', error('keyOnly', d))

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

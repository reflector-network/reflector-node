/*eslint-disable no-undef */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const {Keypair} = require('@stellar/stellar-sdk')
const {validateGatewayUrl} = require('../../../src/utils/ssrf-validator')

let dir
let gateways
let keypair

function home(index) {
    return path.join(dir, `node${index}`, 'reflector-home')
}

function writeHome(index, gatewaysFile) {
    fs.mkdirSync(path.join(home(index), 'logs', 'metrics'), {recursive: true})
    fs.writeFileSync(path.join(home(index), 'app.config.json'), JSON.stringify({secret: keypair.secret(), port: 30447}))
    fs.writeFileSync(path.join(home(index), 'gateways.json'), JSON.stringify(gatewaysFile))
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-gateways-'))
    process.env.E2E_CLUSTER_DIR = dir
    jest.resetModules()
    gateways = require('./gateways')
    keypair = Keypair.random()
    writeHome(2, {urls: [], challenge: 'c'})
})

afterEach(() => {
    delete process.env.E2E_CLUSTER_DIR
    fs.rmSync(dir, {recursive: true, force: true})
})

describe('gateways', () => {
    test('a gateway container runs on the test network at its own address with its key', () => {
        expect(gateways.runArgs({n: 3, image: gateways.images.new, key: 'abc'})).toEqual([
            'run', '-d', '--network', 'reflector-e2e-gw', '--ip', '203.0.114.13', '--name', 'reflector-e2e-gw-3',
            '-e', 'GATEWAY_SIGNING_KEY=abc', 'reflector-gateway-e2e:1.2.1'
        ])
        expect(gateways.runArgs({n: 3, image: gateways.images.old, key: 'abc'})).toEqual([
            'run', '-d', '--network', 'reflector-e2e-gw', '--ip', '203.0.114.13', '--name', 'reflector-e2e-gw-3',
            '-e', 'GATEWAY_VALIDATION_KEY=abc', 'reflectornet/reflector-gateway:v1.0.7'
        ])
        expect(gateways.gatewayUrl(3)).toBe('http://203.0.114.13:8080')
        expect(gateways.containerName(3)).toBe('reflector-e2e-gw-3')
        expect(gateways.images.old).toBe('reflectornet/reflector-gateway:v1.0.7')
        expect(gateways.network).toEqual({name: 'reflector-e2e-gw', subnet: '203.0.114.0/24'})
        expect(gateways.images.new).toBe('reflector-gateway-e2e:1.2.1')
    })

    test('the gateway lists of a node carry the signedOnly flag, false unless asked, and nothing else', () => {
        const file = path.join(home(2), 'gateways.json')
        gateways.setNodeGateways(2, ['http://203.0.114.10:8080'])
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({urls: ['http://203.0.114.10:8080'], challenge: 'c', signedOnly: false})
        gateways.setNodeGateways(2, ['http://203.0.114.10:8080'], true)
        const written = JSON.parse(fs.readFileSync(file, 'utf8'))
        expect(written).toEqual({urls: ['http://203.0.114.10:8080'], challenge: 'c', signedOnly: true})
        expect(Object.keys(written).sort()).toEqual(['challenge', 'signedOnly', 'urls'])
        gateways.restoreNodeGateways(2)
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({urls: [], challenge: 'c'})
    })

    describe('the two gateway sets', () => {
        const checks = () => gateways.forSet('checks')

        test('the set of the scenarios is what it was, name for name', () => {
            const set = gateways.forSet('scenarios')
            expect(set.network).toEqual({name: 'reflector-e2e-gw', subnet: '203.0.114.0/24'})
            expect(set.containerName(4)).toBe('reflector-e2e-gw-4')
            expect(set.gatewayUrl(4)).toBe('http://203.0.114.14:8080')
        })

        test('the set of the checks program has its own network, subnet, names and addresses', () => {
            expect(checks().network).toEqual({name: 'reflector-e2e-gwcheck', subnet: '203.0.115.0/24'})
            expect(checks().containerName(4)).toBe('reflector-e2e-gwcheck-4')
            expect(checks().gatewayUrl(4)).toBe('http://203.0.115.14:8080')
            expect(checks().runArgs({n: 4, image: 'img', key: 'k'})).toEqual([
                'run', '-d', '--network', 'reflector-e2e-gwcheck', '--ip', '203.0.115.14', '--name', 'reflector-e2e-gwcheck-4',
                '-e', 'GATEWAY_SIGNING_KEY=k', 'img'
            ])
            expect(checks().images).toEqual(gateways.images)
        })

        test('the sets share no network name, subnet, container name or address', () => {
            const a = gateways.forSet('scenarios')
            const b = checks()
            expect(a.network.name).not.toBe(b.network.name)
            expect(a.network.subnet).not.toBe(b.network.subnet)
            for (let n = 0; n < 12; n++) {
                expect(a.containerName(n)).not.toBe(b.containerName(n))
                expect(new URL(a.gatewayUrl(n)).host).not.toBe(new URL(b.gatewayUrl(n)).host)
                for (let m = 0; m < 12; m++)
                    expect(a.containerName(n)).not.toBe(b.containerName(m))
            }
        })

        /**
         * Docker that holds the containers and networks of both sets and records what is removed
         * @returns {{docker: jest.SpyInstance, removed: string[]}}
         */
        function bothSetsPresent() {
            const all = [0, 1, 4].flatMap(n => [gateways.forSet('scenarios').containerName(n), checks().containerName(n)])
            const networks = [gateways.forSet('scenarios').network.name, checks().network.name]
            const removed = []
            const docker = jest.spyOn(require('./nodes'), 'docker').mockImplementation(args => Promise.resolve().then(() => {
                if (args[0] === 'ps')
                    return all.filter(name => name.includes(args[args.indexOf('--filter') + 1].replace('name=', ''))).join('\n')
                if (args[0] === 'network' && args[1] === 'ls')
                    return networks.filter(name => name.includes(args[args.indexOf('--filter') + 1].replace('name=', ''))).join('\n')
                if (args[0] === 'rm')
                    removed.push(...args.slice(2))
                if (args[0] === 'network' && args[1] === 'rm')
                    removed.push(args[2])
                return ''
            }))
            return {docker, removed}
        }

        test('removing the checks set leaves the containers and the network of the scenarios alone', async () => {
            const {removed} = bothSetsPresent()
            await checks().removeAll()
            expect(removed).toEqual([...[0, 1, 4].map(n => checks().containerName(n)), 'reflector-e2e-gwcheck'])
        })

        test('removing the set of the scenarios leaves the containers and the network of the checks alone', async () => {
            const {removed} = bothSetsPresent()
            await gateways.removeAll()
            expect(removed).toEqual([...[0, 1, 4].map(n => gateways.containerName(n)), 'reflector-e2e-gw'])
        })

        test('creating the network of the checks removes and creates nothing of the scenarios', async () => {
            const {docker} = bothSetsPresent()
            await checks().createNetwork()
            expect(docker).toHaveBeenCalledWith(['network', 'create', '--subnet', '203.0.115.0/24', 'reflector-e2e-gwcheck'])
            const words = docker.mock.calls.map(call => call[0].join(' ')).join('\n')
            expect(words).not.toContain('reflector-e2e-gw-')
            expect(words).not.toMatch(/(^|\s)reflector-e2e-gw(\s|$)/m)
        })

        test('a gateway of the checks set is asked at its own address', async () => {
            const docker = jest.spyOn(require('./nodes'), 'docker').mockResolvedValue('407')
            await checks().ask(1)
            expect(docker.mock.calls[0][0].join(' ')).toContain('203.0.115.11')
            await checks().waitReady([1])
            expect(docker).toHaveBeenCalledTimes(2)
        })
    })

    describe('reading the metrics of a gateway', () => {
        const key = 'secret-key-value'
        const answer = (status, body) => JSON.stringify({status, body})

        afterEach(() => jest.restoreAllMocks())

        test('the key goes to the container as an -e value only, at the url of the set, and the answer is parsed', async () => {
            const docker = jest.spyOn(require('./nodes'), 'docker').mockResolvedValue(answer(200, {totalCount: 0}))
            expect(await gateways.askMetrics(0, key)).toEqual({totalCount: 0})
            const args = docker.mock.calls[0][0]
            const at = args.indexOf(`GATEWAY_KEY=${key}`)
            expect(args[at - 1]).toBe('-e')
            expect(args.filter(arg => arg.includes(key))).toEqual([`GATEWAY_KEY=${key}`])
            expect(args.join(' ')).toContain(new URL(gateways.gatewayUrl(0)).hostname)
            expect(args.join(' ')).toContain('/metrics')
        })

        test('a status other than 200 is an error whose text holds no key', async () => {
            jest.spyOn(require('./nodes'), 'docker').mockResolvedValue(answer(407, {error: 'no'}))
            const err = await gateways.askMetrics(0, key).catch(e => e)
            expect(err.message).toContain('407')
            expect(err.message).not.toContain(key)
        })

        test('output that cannot be parsed is an error whose text holds no key', async () => {
            jest.spyOn(require('./nodes'), 'docker').mockResolvedValue(`not json ${key}`)
            const err = await gateways.askMetrics(0, key).catch(e => e)
            expect(err.message).toContain('unreadable')
            expect(err.message).not.toContain(key)
        })
    })

    test('a gateway that checks nothing is started with an empty key', () => {
        expect(gateways.runArgs({n: 0, image: gateways.images.old, key: ''})).toContain('GATEWAY_VALIDATION_KEY=')
    })

    test('the address rules of the node accept a test gateway', () => {
        expect(() => validateGatewayUrl(gateways.gatewayUrl(0))).not.toThrow()
    })

    test('the address rules of the node accept a gateway of the checks set', () => {
        expect(() => validateGatewayUrl(gateways.forSet('checks').gatewayUrl(0))).not.toThrow()
    })

    test('the keys of a node follow the rule the node uses', () => {
        writeHome(2, {urls: [], challenge: 'abc'})
        //written out here on its own: sha256 of `<public key>:<the text as JSON>`, signed with the node key
        const sign = text => Buffer.from(keypair.sign(
            crypto.createHash('sha256').update(`${keypair.publicKey()}:${JSON.stringify(text)}`).digest()
        )).toString('base64')
        const keys = gateways.nodeKeys(2)
        expect(keys).toEqual({validationKey: sign('abc'), signingKey: sign('gateway-signing:abc')})
        expect(keys.signingKey).not.toBe(keys.validationKey)
    })

    test('a home gets its gateway list and gets its own file back', () => {
        const file = path.join(home(2), 'gateways.json')
        const backup = path.join(home(2), 'gateways.e2e-backup.json')
        gateways.setNodeGateways(2, ['http://203.0.114.10:8080'])
        gateways.setNodeGateways(2, ['http://203.0.114.10:8080', 'http://203.0.114.11:8080'])
        expect(JSON.parse(fs.readFileSync(file, 'utf8')))
            .toEqual({urls: ['http://203.0.114.10:8080', 'http://203.0.114.11:8080'], challenge: 'c', signedOnly: false})
        expect(JSON.parse(fs.readFileSync(backup, 'utf8'))).toEqual({urls: [], challenge: 'c'})
        expect(gateways.restoreNodeGateways(2)).toBe(true)
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({urls: [], challenge: 'c'})
        expect(fs.existsSync(backup)).toBe(false)
        expect(gateways.restoreNodeGateways(2)).toBe(false)
    })

    describe('the own gateway list of a node, the one it had before any scenario', () => {
        const file = () => path.join(home(2), 'gateways.json')

        test('a list that names a gateway of the test network gives its urls, and nothing of the challenge', () => {
            writeHome(2, {urls: ['https://gw.example.com', gateways.gatewayUrl(3)], challenge: 'made-up-challenge'})
            const urls = gateways.ownGatewayUrls(2)
            expect(urls).toEqual(['https://gw.example.com', 'http://203.0.114.13:8080'])
            expect(urls.some(gateways.inNetwork)).toBe(true)
            expect(JSON.stringify(urls)).not.toContain('made-up-challenge')
        })

        test('a list without an address of the test network', () => {
            //the checks program's network and a host name that only starts like an address are not the test network
            const urls = ['https://gw.example.com', gateways.forSet('checks').gatewayUrl(0), 'http://203.0.114.10.example.com:8080']
            writeHome(2, {urls, challenge: 'c'})
            expect(gateways.ownGatewayUrls(2)).toEqual(urls)
            expect(gateways.ownGatewayUrls(2).some(gateways.inNetwork)).toBe(false)
        })

        test('an empty list', () => {
            expect(gateways.ownGatewayUrls(2)).toEqual([])
        })

        test('no file at all', () => {
            fs.unlinkSync(file())
            expect(gateways.ownGatewayUrls(2)).toEqual([])
            expect(gateways.ownGatewayUrls(7)).toEqual([])
        })

        test('a backup that exists is the own list, whatever gateways.json holds now', () => {
            writeHome(2, {urls: ['https://gw.example.com'], challenge: 'c'})
            gateways.setNodeGateways(2, [gateways.gatewayUrl(0)])
            expect(gateways.ownGatewayUrls(2)).toEqual(['https://gw.example.com'])
            gateways.restoreNodeGateways(2)
            writeHome(2, {urls: [gateways.gatewayUrl(1)], challenge: 'c'})
            gateways.setNodeGateways(2, [])
            expect(gateways.ownGatewayUrls(2)).toEqual([gateways.gatewayUrl(1)])
        })

        test('a file that cannot be read is an error whose text holds nothing of the file', () => {
            fs.writeFileSync(file(), '{"urls": [], "challenge": "made-up-challenge"')
            const err = (() => {
                try {
                    gateways.ownGatewayUrls(2)
                } catch (e) {
                    return e
                }
            })()
            expect(err.message).toContain('node2')
            expect(err.message).not.toContain('made-up-challenge')
        })

        test('an address belongs to the network of its own set only', () => {
            const checks = gateways.forSet('checks')
            expect(gateways.inNetwork('http://203.0.114.255:8080')).toBe(true)
            expect(gateways.inNetwork('http://203.0.115.10:8080')).toBe(false)
            expect(checks.inNetwork('http://203.0.115.10:8080')).toBe(true)
            expect(checks.inNetwork(gateways.gatewayUrl(0))).toBe(false)
            expect(gateways.inNetwork('not a url')).toBe(false)
        })
    })

    test('mode lines are read from the node log after a time, the newest per host last', () => {
        const line = (time, msg, extra) => JSON.stringify({level: 30, time, msg, ...extra})
        fs.writeFileSync(path.join(home(2), 'logs', '20261201-1200-01-combined.log'), [
            line('2026-12-01T11:59:00.000Z', 'Gateway mode', {host: '203.0.114.12:8080', mode: 'signed'}),
            line('2026-12-01T12:00:01.000Z', 'Gateway mode', {host: '203.0.114.12:8080', mode: 'key'}),
            line('2026-12-01T12:00:02.000Z', 'Something else', {host: '203.0.114.12:8080'}),
            line('2026-12-01T12:00:03.000Z', 'Gateway mode', {host: '203.0.114.13:8080', mode: 'signed'})
        ].join('\n') + '\n')
        expect(gateways.modeLines(2, Date.parse('2026-12-01T12:00:00.000Z'))).toEqual([
            {host: '203.0.114.12:8080', mode: 'key'},
            {host: '203.0.114.13:8080', mode: 'signed'}
        ])
    })

    test('gateway counts are read per metrics record after a time; a gateway that did not answer counts as -1', () => {
        const record = (time, metrics) => JSON.stringify({level: 30, time, gatewaysCount: metrics.length, from: time, to: time, metrics})
        fs.writeFileSync(path.join(home(2), 'logs', 'metrics', 'metrics.log'), [
            record('2026-12-01T11:59:00.000Z', [{totalCount: 9}, {totalCount: 9}]),
            record('2026-12-01T12:00:30.000Z', [{totalCount: 4, statusCodes: {200: 4}}, 'n/a']),
            JSON.stringify({level: 30, time: '2026-12-01T12:00:40.000Z', msg: 'not a gateway record'}),
            record('2026-12-01T12:01:30.000Z', [{totalCount: 0}, {totalCount: 7}])
        ].join('\n') + '\n')
        expect(gateways.gatewayCounts(2, Date.parse('2026-12-01T12:00:00.000Z'))).toEqual([[4, -1], [0, 7]])
    })

    /**
     * Makes the Docker call of the library answer per gateway
     * @param {Object<number, string[]>} answers - gateway number to the answers it gives, the last one repeated
     * @returns {jest.SpyInstance}
     */
    function answering(answers) {
        return jest.spyOn(require('./nodes'), 'docker').mockImplementation(args => {
            const n = Object.keys(answers).find(key => args.join(' ').includes(new URL(gateways.gatewayUrl(Number(key))).hostname))
            return Promise.resolve(answers[n].length > 1 ? answers[n].shift() : answers[n][0])
        })
    }

    test('waiting ends when every gateway gave an http status, a refusal too', async () => {
        const docker = answering({0: ['407'], 3: ['200']})
        await gateways.waitReady([0, 3])
        expect(docker).toHaveBeenCalledTimes(2)
    })

    test('a gateway that does not listen yet is asked again, and the one that answered is not', async () => {
        jest.useFakeTimers()
        try {
            const docker = answering({0: ['407'], 3: ['failed ECONNREFUSED', 'failed ECONNREFUSED', '200']})
            const waiting = gateways.waitReady([0, 3])
            await jest.advanceTimersByTimeAsync(4000)
            await waiting
            expect(docker).toHaveBeenCalledTimes(4)
        } finally {
            jest.useRealTimers()
        }
    })

    test('waiting stops with the name of the gateway that never answered', async () => {
        answering({0: ['407'], 3: ['failed ECONNREFUSED']})
        await expect(gateways.waitReady([0, 3], -1)).rejects.toThrow(`Gateway container(s) ${gateways.containerName(3)} did not answer`)
    })

    test('two removals asked for at once do not trip over each other', async () => {
        let left = [gateways.containerName(0)]
        const docker = jest.spyOn(require('./nodes'), 'docker').mockImplementation(async args => {
            await new Promise(resolve => setTimeout(resolve, 5))
            if (args[0] === 'ps')
                return left.join('\n')
            if (args[0] === 'rm') {
                if (!left.length)
                    throw new Error('No such container')
                left = []
            }
            return ''
        })
        await Promise.all([gateways.removeAll(), gateways.removeAll()])
        expect(docker.mock.calls.filter(call => call[0][0] === 'rm')).toHaveLength(1)
    })

    test('an interrupt removes the containers and the network, then ends the process with 130', async () => {
        const docker = jest.spyOn(require('./nodes'), 'docker').mockImplementation(args => Promise.resolve(
            args[0] === 'ps' ? `${gateways.containerName(0)}\n${gateways.containerName(3)}` : args.join(' ') === `network ls --filter name=${gateways.network.name} --format {{.Name}}` ? gateways.network.name : ''))
        const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
        const before = process.listeners('SIGINT')
        try {
            gateways.removeOnInterrupt()
            const added = process.listeners('SIGINT').filter(listener => !before.includes(listener))
            expect(added).toHaveLength(1)
            await added[0]()
            expect(docker).toHaveBeenCalledWith(['rm', '-f', gateways.containerName(0), gateways.containerName(3)])
            expect(docker).toHaveBeenCalledWith(['network', 'rm', gateways.network.name])
            expect(exit).toHaveBeenCalledWith(130)
        } finally {
            for (const listener of process.listeners('SIGINT').filter(l => !before.includes(l)))
                process.removeListener('SIGINT', listener)
            exit.mockRestore()
        }
    })

    test('an interrupt ends the process also when the removal fails', async () => {
        jest.spyOn(require('./nodes'), 'docker').mockRejectedValue(new Error('docker is gone'))
        const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
        const before = process.listeners('SIGINT')
        try {
            gateways.removeOnInterrupt()
            await process.listeners('SIGINT').find(listener => !before.includes(listener))()
            expect(exit).toHaveBeenCalledWith(130)
        } finally {
            for (const listener of process.listeners('SIGINT').filter(l => !before.includes(l)))
                process.removeListener('SIGINT', listener)
            exit.mockRestore()
        }
    })

    test('the secret of a node is in no string the library returns', () => {
        gateways.setNodeGateways(2, [gateways.gatewayUrl(0)])
        const keys = gateways.nodeKeys(2)
        const returned = JSON.stringify([gateways.runArgs({n: 0, image: gateways.images.old, key: keys.validationKey}), keys])
        expect(returned).not.toContain(keypair.secret())
    })
})

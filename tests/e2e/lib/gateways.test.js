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
            '-e', 'GATEWAY_VALIDATION_KEY=abc', 'reflector-gateway-e2e:1.1.0'
        ])
        expect(gateways.gatewayUrl(3)).toBe('http://203.0.114.13:8080')
        expect(gateways.containerName(3)).toBe('reflector-e2e-gw-3')
        expect(gateways.images.old).toBe('reflectornet/reflector-gateway:v1.0.7')
        expect(gateways.network).toEqual({name: 'reflector-e2e-gw', subnet: '203.0.114.0/24'})
    })

    test('a gateway that checks nothing is started with an empty key', () => {
        expect(gateways.runArgs({n: 0, image: gateways.images.old, key: ''})).toContain('GATEWAY_VALIDATION_KEY=')
    })

    test('the address rules of the node accept a test gateway', () => {
        expect(() => validateGatewayUrl(gateways.gatewayUrl(0))).not.toThrow()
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
            .toEqual({urls: ['http://203.0.114.10:8080', 'http://203.0.114.11:8080'], challenge: 'c'})
        expect(JSON.parse(fs.readFileSync(backup, 'utf8'))).toEqual({urls: [], challenge: 'c'})
        expect(gateways.restoreNodeGateways(2)).toBe(true)
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({urls: [], challenge: 'c'})
        expect(fs.existsSync(backup)).toBe(false)
        expect(gateways.restoreNodeGateways(2)).toBe(false)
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

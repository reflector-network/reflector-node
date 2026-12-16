/*eslint-disable no-undef */
const fs = require('fs')
const path = require('path')
const {Keypair} = require('@stellar/stellar-sdk')
const {Config} = require('@reflector/reflector-shared')

//the settings manager resolves its file paths from container.homeDir when it is loaded, so the home is a fresh
//temporary directory, emptied file by file after each test
jest.mock('../../src/domain/container', () => ({
    homeDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'reflector-persistence-')),
    settingsManager: null,
    tradesManager: {setNodes: jest.fn()}
}))
jest.mock('../../src/ws-server/nonce-manager', () => ({
    getNonce: jest.fn(() => 0),
    setNonce: jest.fn(),
    nonceTypes: {CONFIG: 'config', PENDING_CONFIG: 'pendingConfig', GATEWAYS: 'gateways', CONFIG_FLOOR: 'configFloor'}
}))
jest.mock('../../src/domain/runners/runner-manager', () => ({setContracts: jest.fn(), start: jest.fn()}))
jest.mock('../../src/domain/nodes/nodes-manager', () => ({setNodes: jest.fn(), broadcast: jest.fn(), sendTo: jest.fn(), getConnectedNodes: jest.fn(() => [])}))
jest.mock('../../src/domain/statistics-manager', () => ({setContractIds: jest.fn(), setLastProcessedTimestamp: jest.fn()}))
jest.mock('../../src/domain/data-sources-manager', () => ({setDataSources: jest.fn(), setGateways: jest.fn(), get: jest.fn()}))

const logger = require('../../src/logger')
const container = require('../../src/domain/container')
const nonceManager = require('../../src/ws-server/nonce-manager')
const SettingsManager = require('../../src/domain/settings-manager')

const home = container.homeDir
const file = name => path.join(home, name)
const kps = [Keypair.random(), Keypair.random(), Keypair.random()]
const systemAccount = Keypair.random().publicKey()
const posixTest = process.platform === 'win32' ? test.skip : test

/**
 * @param {number} decimals - distinguishes one config from another
 * @returns {object} a valid raw cluster config
 */
function rawConfig(decimals) {
    const nodes = {}
    kps.forEach((kp, i) => {
        nodes[kp.publicKey()] = {pubkey: kp.publicKey(), url: `ws://127.0.0.1:300${i}`, domain: `node${i}.example.com`}
    })
    return {contracts: {}, nodes, wasmHash: {oracle: 'a'.repeat(64)}, minDate: 0, systemAccount, network: 'testnet', decimals}
}

/**
 * @param {number} decimals - config to store as the current one
 */
function storeCurrent(decimals) {
    fs.writeFileSync(file('.config.json'), JSON.stringify(new Config(rawConfig(decimals)).toPlainObject()))
}

/**
 * @param {object} raw - raw config
 * @param {Keypair} kp - signer
 * @param {number} nonce - signature nonce
 * @returns {object} raw signature entry
 */
function sign(raw, kp, nonce) {
    const hash = new Config(raw).getSignaturePayloadHash(kp.publicKey(), nonce, false)
    return {pubkey: kp.publicKey(), nonce, signature: Buffer.from(kp.sign(Buffer.from(hash, 'hex'))).toString('hex')}
}

beforeEach(() => {
    for (const name of fs.readdirSync(home))
        fs.rmSync(file(name), {force: true})
    fs.writeFileSync(file('app.config.json'), JSON.stringify({
        secret: kps[0].secret(),
        dataSources: {exchanges: {type: 'api', name: 'exchanges', providers: ['binance']}}
    }))
    logger.error.mockClear()
    logger.warn.mockClear()
})

afterAll(() => {
    for (const name of fs.readdirSync(home))
        fs.rmSync(file(name), {force: true})
    fs.rmdirSync(home)
})

describe('SettingsManager boot with a pending config it cannot use', () => {
    test('a pending config equal to the current one is dropped instead of stopping the boot', async () => {
        storeCurrent(14)
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: rawConfig(14), signatures: [], timestamp: 1}))
        const manager = new SettingsManager()

        await manager.init()

        expect(manager.pendingConfig).toBeFalsy()
        expect(fs.existsSync(file('.pending.config.json'))).toBe(false)
        expect(manager.config.decimals).toBe(14)
    })

    test('on that path the floor applyPendingUpdate would have raised is raised', async () => {
        storeCurrent(14)
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: rawConfig(14), signatures: [], timestamp: 1}))
        const manager = new SettingsManager()
        const raise = jest.spyOn(manager, 'raisePendingConfigFloor')

        await manager.init()

        expect(raise).toHaveBeenCalledWith(0) //no counted signature in this fixture
    })

    test('with signed votes, the floor is the lowest counted nonce and is stored', async () => {
        storeCurrent(14)
        const raw = rawConfig(14)
        const outsider = Keypair.random()
        const signatures = [sign(raw, kps[0], 5_000), sign(raw, kps[1], 7_000), sign(raw, kps[2], 6_000), sign(raw, outsider, 9_000)]
        signatures.push(sign(raw, Keypair.random(), 1_000)) //a second outsider, below every counted nonce
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: raw, signatures, timestamp: 1}))
        nonceManager.setNonce.mockClear()

        await new SettingsManager().init()

        //the outsiders' entries are not counted against the adopted set
        expect(nonceManager.setNonce).toHaveBeenCalledWith('pendingConfig', 5_000)
        expect(nonceManager.setNonce).toHaveBeenCalledWith('configFloor', 5_000)
        expect(fs.existsSync(file('.pending.config.json'))).toBe(false)
    })

    test('a floor that cannot be stored stops the boot and keeps the pending file for the next one', async () => {
        storeCurrent(14)
        const raw = rawConfig(14)
        const content = JSON.stringify({config: raw, signatures: [sign(raw, kps[0], 5_000), sign(raw, kps[1], 7_000)], timestamp: 1})
        fs.writeFileSync(file('.pending.config.json'), content)
        nonceManager.setNonce.mockImplementationOnce(() => {
            throw new Error('ENOSPC: no space left on device')
        })

        await expect(new SettingsManager().init()).rejects.toThrow('ENOSPC')

        expect(fs.readFileSync(file('.pending.config.json'), 'utf8')).toBe(content)
        expect(fs.existsSync(file('.pending.config.json.corrupt'))).toBe(false)
    })

    test('a torn pending file is moved aside, kept byte for byte, and the node boots', async () => {
        storeCurrent(14)
        fs.writeFileSync(file('.pending.config.json'), '{"config": {')
        const manager = new SettingsManager()

        await manager.init()

        expect(manager.pendingConfig).toBeFalsy()
        expect(fs.existsSync(file('.pending.config.json'))).toBe(false)
        expect(fs.readFileSync(file('.pending.config.json.corrupt'), 'utf8')).toBe('{"config": {')
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
            msg: expect.stringContaining('moved aside'),
            err: 'not valid JSON'
        }))
    })

    test('a pending config with no current config beside it is moved aside', async () => {
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: rawConfig(15), signatures: [], timestamp: 1}))

        await new SettingsManager().init()

        expect(fs.existsSync(file('.pending.config.json.corrupt'))).toBe(true)
    })

    test('a valid pending update is still scheduled', async () => {
        storeCurrent(14)
        const raw = rawConfig(15)
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: raw, signatures: [sign(raw, kps[0], 5_000)], timestamp: 1}))
        const manager = new SettingsManager()

        await manager.init()

        expect(manager.pendingConfig.config.decimals).toBe(15)
        expect(fs.existsSync(file('.pending.config.json.corrupt'))).toBe(false)
    })
})

describe('SettingsManager boot with a stored update its operator did not approve', () => {
    const raw = rawConfig(15)
    const forgedOwn = {pubkey: kps[0].publicKey(), nonce: 9_000, signature: 'ab'.repeat(64)}

    test.each([
        ['no signature of this node', [sign(raw, kps[1], 5_000), sign(raw, kps[2], 6_000)]],
        ['an entry under this node\'s key that does not verify', [sign(raw, kps[1], 5_000), sign(raw, kps[2], 6_000), forgedOwn]]
    ])('an update stored with %s is removed and the node boots on its current config', async (_, signatures) => {
        storeCurrent(14)
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: raw, signatures, timestamp: 1}))
        nonceManager.setNonce.mockClear()
        const manager = new SettingsManager()

        await manager.init()

        expect(manager.pendingConfig).toBeFalsy()
        expect(manager.config.decimals).toBe(14)
        expect(fs.existsSync(file('.pending.config.json'))).toBe(false)
        expect(fs.existsSync(file('.pending.config.json.corrupt'))).toBe(false)
        expect(nonceManager.setNonce).not.toHaveBeenCalled()
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({hash: new Config(raw).getHash()}))
    })

    test('an update that carries this node\'s approval is kept although the current config\'s node set does not list this node', async () => {
        const others = {}
        const otherKeys = [kps[1], kps[2], Keypair.random()]
        otherKeys.forEach((kp, i) => {
            others[kp.publicKey()] = {pubkey: kp.publicKey(), url: `ws://127.0.0.1:301${i}`, domain: `n${i}.example.com`}
        })
        const current = {...rawConfig(14), nodes: others}
        fs.writeFileSync(file('.config.json'), JSON.stringify(new Config(current).toPlainObject()))
        const signatures = [sign(raw, kps[0], 5_000), sign(raw, kps[1], 6_000), sign(raw, kps[2], 7_000)]
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: raw, signatures, timestamp: 1}))
        const manager = new SettingsManager()

        await manager.init()

        expect(manager.config.nodes.has(kps[0].publicKey())).toBe(false)
        expect(manager.pendingConfig.config.decimals).toBe(15)
        expect(fs.existsSync(file('.pending.config.json'))).toBe(true)
    })
})

describe('SettingsManager writes secrets owner-only and whole', () => {
    test('init restricts the home directory to its owner', async () => {
        const chmod = jest.spyOn(fs, 'chmodSync')
        try {
            await new SettingsManager().init()
            expect(chmod).toHaveBeenCalledWith(home, 0o700)
        } finally {
            chmod.mockRestore()
        }
    })

    test('the cluster config is replaced whole, leaving no temporary file', async () => {
        const manager = new SettingsManager()
        await manager.init()
        await manager.setConfig(new Config(rawConfig(16)), null)

        expect(JSON.parse(fs.readFileSync(file('.config.json'), 'utf8')).decimals).toBe(16)
        expect(fs.readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([])
    })

    test('every home file the manager writes goes through a temporary file renamed over it', async () => {
        const rename = jest.spyOn(fs, 'renameSync')
        try {
            const manager = new SettingsManager()
            await manager.init() //writes gateways.json on a first boot
            await manager.setConfig(new Config(rawConfig(16)), null)
            manager.setPendingConfig(new (require('@reflector/reflector-shared').ConfigEnvelope)({config: rawConfig(17), signatures: [], timestamp: 1}), null)
            //the platform check keeps this test meaningful where the owner-only test below is skipped
            expect(rename.mock.calls.map(([from, to]) => [path.basename(from), path.basename(to)])).toEqual(
                ['gateways.json', '.config.json', '.pending.config.json'].map(name => [`${name}.${process.pid}.tmp`, name])
            )
        } finally {
            rename.mockRestore()
        }
    })

    posixTest('the cluster config, the pending config and the gateways file are owner-only', async () => {
        const manager = new SettingsManager()
        await manager.init() //writes gateways.json on a first boot
        await manager.setConfig(new Config(rawConfig(16)), null)
        manager.setPendingConfig(new (require('@reflector/reflector-shared').ConfigEnvelope)({config: rawConfig(17), signatures: [], timestamp: 1}), null)

        for (const name of ['.config.json', '.pending.config.json', 'gateways.json'])
            expect(fs.statSync(file(name)).mode & 0o777).toBe(0o600)
    })
})

describe('a trace toggle left by an earlier release', () => {
    const leftoverWarning = {msg: '.state.json is no longer read and can be deleted; the node always logs at trace level'}

    test.each([JSON.stringify({trace: false}), 'not json'])('.state.json holding %s is ignored with a warning and left as it is', async content => {
        fs.writeFileSync(file('.state.json'), content)
        const manager = new SettingsManager()

        await manager.init()

        expect(logger.warn).toHaveBeenCalledWith(leftoverWarning)
        expect(fs.readFileSync(file('.state.json'), 'utf8')).toBe(content)
        expect(manager.setTrace).toBeUndefined()
        expect(Object.keys(manager.appConfig)).not.toContain('trace')
    })

    test('a home without the file gets no such warning, and the node writes none', async () => {
        await new SettingsManager().init()

        expect(logger.warn).not.toHaveBeenCalledWith(leftoverWarning)
        expect(fs.existsSync(file('.state.json'))).toBe(false)
    })
})

describe('the boot recovery path raises the CONFIG floor too', () => {
    test('a stop between applying the update and storing its floors is recovered at the next boot', async () => {
        storeCurrent(14)
        const raw = rawConfig(15)
        const signatures = [sign(raw, kps[0], 5_000), sign(raw, kps[1], 7_000), sign(raw, kps[2], 6_000)]
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: raw, signatures, timestamp: 1}))
        const manager = new SettingsManager()
        await manager.init()
        expect(manager.pendingConfig.config.decimals).toBe(15)
        //the first floor write fails: the config is applied and nothing else is
        nonceManager.setNonce.mockImplementationOnce(() => {
            throw new Error('ENOSPC: no space left on device')
        })

        await expect(manager.applyPendingUpdate(0)).rejects.toThrow('ENOSPC')

        expect(JSON.parse(fs.readFileSync(file('.config.json'), 'utf8')).decimals).toBe(15)
        expect(fs.existsSync(file('.pending.config.json'))).toBe(true)

        nonceManager.setNonce.mockClear()
        await new SettingsManager().init()

        expect(nonceManager.setNonce).toHaveBeenCalledWith('pendingConfig', 5_000)
        expect(nonceManager.setNonce).toHaveBeenCalledWith('configFloor', 5_000)
        expect(fs.existsSync(file('.pending.config.json'))).toBe(false)
    })

    test('a pending config equal to the current one raises the CONFIG floor as applyPendingUpdate would', async () => {
        storeCurrent(14)
        fs.writeFileSync(file('.pending.config.json'), JSON.stringify({config: rawConfig(14), signatures: [], timestamp: 1}))
        const manager = new SettingsManager()
        const raise = jest.spyOn(manager, 'raiseConfigFloor')

        await manager.init()

        expect(raise).toHaveBeenCalledWith(0) //no counted signature in this fixture
    })
})

describe('a valid-symbols.json left in the home directory', () => {
    const leftoverWarning = {msg: 'valid-symbols.json is no longer read and can be deleted; subscriptions are served for the assets the cluster config lists'}

    test('is ignored with a warning at boot and left as it is', async () => {
        const content = '{"exchanges": ["BTC"], "forex": "*"}'
        fs.writeFileSync(file('valid-symbols.json'), content)

        await new SettingsManager().init()

        expect(logger.warn).toHaveBeenCalledWith(leftoverWarning)
        expect(fs.readFileSync(file('valid-symbols.json'), 'utf8')).toBe(content)
    })

    test('a home without the file gets no such warning', async () => {
        await new SettingsManager().init()

        expect(logger.warn).not.toHaveBeenCalledWith(leftoverWarning)
    })
})

describe('setConfig takes a config in full or not at all', () => {
    const runnerManager = require('../../src/domain/runners/runner-manager')
    const nodesManager = require('../../src/domain/nodes/nodes-manager')
    const statisticsManager = require('../../src/domain/statistics-manager')
    const switchMocks = [
        runnerManager.setContracts, nodesManager.setNodes, statisticsManager.setContractIds, container.tradesManager.setNodes
    ]
    const hashA = new Config(rawConfig(1)).getHash()
    const hashB = new Config(rawConfig(2)).getHash()

    /**
     * @returns {Promise<SettingsManager>} a manager booted on config A, with every mock cleared after the boot
     */
    async function bootOnA() {
        storeCurrent(1)
        const manager = new SettingsManager()
        await manager.init()
        for (const mock of [...switchMocks, runnerManager.start, nonceManager.setNonce])
            mock.mockClear()
        return manager
    }

    test('a failing write of .config.json keeps the old config, changes no runner, peer or trades list, and stores no nonce', async () => {
        const manager = await bootOnA()
        const realOpen = fs.openSync
        let failed = false
        const open = jest.spyOn(fs, 'openSync').mockImplementation((target, ...rest) => {
            if (!failed && path.basename(String(target)).startsWith('.config.json.')) {
                failed = true
                throw Object.assign(new Error('ENOSPC: no space left on device'), {code: 'ENOSPC'})
            }
            return realOpen(target, ...rest)
        })
        try {
            await expect(manager.setConfig(new Config(rawConfig(2)), 5_000)).rejects.toThrow('ENOSPC')

            expect(manager.config.getHash()).toBe(hashA)
            for (const mock of [...switchMocks, runnerManager.start, nonceManager.setNonce])
                expect(mock).not.toHaveBeenCalled()

            await manager.setConfig(new Config(rawConfig(2)), 5_000)
            expect(manager.config.getHash()).toBe(hashB)
        } finally {
            open.mockRestore()
        }
    })

    test('a normal adoption writes the file, then the nonce, and reports the new hash only once every part is set', async () => {
        const manager = await bootOnA()
        const order = []
        const seen = {}
        const record = (name, mock) => mock.mockImplementationOnce(() => {
            order.push(name)
            seen[name] = manager.config?.getHash()
        })
        record('setContracts', runnerManager.setContracts)
        record('setNodes', nodesManager.setNodes)
        record('setContractIds', statisticsManager.setContractIds)
        record('tradesSetNodes', container.tradesManager.setNodes)
        record('start', runnerManager.start)
        nonceManager.setNonce.mockImplementationOnce(() => order.push('nonce'))
        const realRename = fs.renameSync
        const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            realRename(from, to)
            if (path.basename(to) === '.config.json')
                order.push('file')
        })
        try {
            await manager.setConfig(new Config(rawConfig(2)), 5_000)
        } finally {
            rename.mockRestore()
        }

        expect(order).toEqual(['file', 'nonce', 'setContracts', 'setNodes', 'setContractIds', 'tradesSetNodes', 'start'])
        for (const name of ['setContracts', 'setNodes', 'setContractIds', 'tradesSetNodes'])
            expect(seen[name]).toBe(hashA)
        expect(seen.start).toBe(hashB)
        expect(manager.config.getHash()).toBe(hashB)
    })

    test('a throw in the switch step keeps the old hash reported and logs an error', async () => {
        const manager = await bootOnA()
        runnerManager.start.mockImplementationOnce(() => {
            throw new Error('start failed')
        })

        await expect(manager.setConfig(new Config(rawConfig(2)), 1)).rejects.toThrow('start failed')

        expect(manager.config.getHash()).toBe(hashA)
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Failed to switch to the new cluster config; the node keeps the previous config hash',
            hash: hashB
        }))
        expect(JSON.parse(fs.readFileSync(file('.config.json'), 'utf8')).decimals).toBe(2)
    })

    test('at boot nothing is written and no nonce is stored', async () => {
        storeCurrent(1)
        const before = fs.statSync(file('.config.json')).mtimeMs
        nonceManager.setNonce.mockClear()

        await new SettingsManager().init()

        expect(nonceManager.setNonce).not.toHaveBeenCalled()
        expect(fs.statSync(file('.config.json')).mtimeMs).toBe(before)
    })
})

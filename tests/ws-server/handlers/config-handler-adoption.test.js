/*eslint-disable no-undef */
const fs = require('fs')
const path = require('path')
const {Keypair} = require('@stellar/stellar-sdk')
const {Config} = require('@reflector/reflector-shared')

jest.mock('../../../src/domain/container', () => ({
    homeDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'reflector-adoption-')),
    settingsManager: null,
    tradesManager: {setNodes: jest.fn()}
}))
jest.mock('../../../src/ws-server/nonce-manager', () => ({
    getNonce: jest.fn(() => 0),
    setNonce: jest.fn(),
    nonceTypes: {CONFIG: 'config', PENDING_CONFIG: 'pendingConfig', GATEWAYS: 'gateways', CONFIG_FLOOR: 'configFloor'}
}))
jest.mock('../../../src/domain/runners/runner-manager', () => ({setContracts: jest.fn(), start: jest.fn()}))
jest.mock('../../../src/domain/nodes/nodes-manager', () => ({setNodes: jest.fn(), broadcast: jest.fn(), sendTo: jest.fn(), getConnectedNodes: jest.fn(() => [])}))
jest.mock('../../../src/domain/statistics-manager', () => ({setContractIds: jest.fn(), setLastProcessedTimestamp: jest.fn()}))
jest.mock('../../../src/domain/data-sources-manager', () => ({setDataSources: jest.fn(), setGateways: jest.fn(), get: jest.fn()}))

const logger = require('../../../src/logger')
const container = require('../../../src/domain/container')
const SettingsManager = require('../../../src/domain/settings-manager')
const ConfigHandler = require('../../../src/ws-server/handlers/config-handler')

const home = container.homeDir
const kps = [Keypair.random(), Keypair.random(), Keypair.random()]
const systemAccount = Keypair.random().publicKey()

/**
 * @param {object} [overrides] - fields merged over the defaults
 * @param {string} [url] - node URL of the first node
 * @returns {object} a raw cluster config
 */
function rawConfig(overrides = {}, url = 'ws://127.0.0.1:3000') {
    const nodes = {}
    kps.forEach((kp, i) => {
        nodes[kp.publicKey()] = {pubkey: kp.publicKey(), url: i === 0 ? url : `ws://127.0.0.1:300${i}`, domain: `node${i}.example.com`}
    })
    return {contracts: {}, nodes, wasmHash: {oracle: 'a'.repeat(64)}, minDate: 1_700_000_000_000, systemAccount, network: 'testnet', decimals: 14, ...overrides}
}

/**
 * @param {object} raw - raw config
 * @param {Keypair} kp - signer
 * @returns {object} raw signature entry
 */
function sign(raw, kp) {
    const nonce = 1_700_000_050_000
    const hash = new Config(raw).getSignaturePayloadHash(kp.publicKey(), nonce, false)
    return {pubkey: kp.publicKey(), nonce, signature: Buffer.from(kp.sign(Buffer.from(hash, 'hex'))).toString('hex')}
}

/**
 * @param {object} raw - raw config
 * @returns {object} an envelope signed by a majority including this node
 */
function envelope(raw) {
    return {config: raw, signatures: [sign(raw, kps[0]), sign(raw, kps[1])], timestamp: 1_700_000_100_000, allowEarlySubmission: false}
}

let manager
const configA = rawConfig()

beforeEach(async () => {
    for (const name of fs.readdirSync(home))
        fs.rmSync(path.join(home, name), {force: true})
    fs.writeFileSync(path.join(home, 'app.config.json'), JSON.stringify({
        secret: kps[0].secret(),
        dataSources: {exchanges: {type: 'api', name: 'exchanges', providers: ['binance']}}
    }))
    fs.writeFileSync(path.join(home, '.config.json'), JSON.stringify(new Config(configA).toPlainObject()))
    manager = new SettingsManager()
    await manager.init()
    container.settingsManager = manager
    logger.error.mockClear()
})

afterAll(() => {
    for (const name of fs.readdirSync(home))
        fs.rmSync(path.join(home, name), {force: true})
    fs.rmdirSync(home)
})

describe('ConfigHandler with a real SettingsManager', () => {
    const hashA = new Config(configA).getHash()

    test('after a failed adoption, the next CONFIG message with the same config adopts it', async () => {
        const configB = rawConfig({decimals: 15})
        const handler = new ConfigHandler()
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
            await handler.handle({}, {data: {currentConfig: envelope(configB)}})
            expect(manager.config.getHash()).toBe(hashA)

            await handler.handle({}, {data: {currentConfig: envelope(configB)}})
            expect(manager.config.getHash()).toBe(new Config(configB).getHash())
        } finally {
            open.mockRestore()
        }
    })

    test('a current config with a node URL a node cannot dial is refused', async () => {
        const bad = rawConfig({decimals: 16}, 'host:30347')

        await new ConfigHandler().handle({}, {data: {currentConfig: envelope(bad)}})

        expect(manager.config.getHash()).toBe(hashA)
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({msg: 'Config is not valid. Issues:'}))
    })

    test('a scheduled config with a cluster key the node cannot use is refused', async () => {
        const bad = rawConfig({decimals: 17, clusterSecret: 'not base64'})

        await new ConfigHandler().handle({}, {data: {currentConfig: envelope(configA), pendingConfig: envelope(bad)}})

        expect(manager.pendingConfig).toBeFalsy()
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({msg: 'Config is not valid. Issues:'}))
    })
})

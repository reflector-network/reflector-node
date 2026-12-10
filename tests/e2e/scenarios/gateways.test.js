/*eslint-disable no-undef */
jest.mock('../lib/gateways', () => ({
    ...jest.requireActual('../lib/gateways'),
    createNetwork: jest.fn(),
    start: jest.fn(),
    ask: jest.fn(),
    waitReady: jest.fn(),
    removeAll: jest.fn(),
    nodeKeys: jest.fn(),
    setNodeGateways: jest.fn(),
    restoreNodeGateways: jest.fn()
}))
jest.mock('./subscriptions', () => [{requires: jest.fn(), run: jest.fn(), restore: jest.fn()}])
jest.mock('../lib/env', () => ({...jest.requireActual('../lib/env'), listNodes: jest.fn()}))
jest.mock('../lib/flow', () => ({...jest.requireActual('../lib/flow'), current: jest.fn()}))
jest.mock('../lib/config', () => ({...jest.requireActual('../lib/config'), contractOf: jest.fn()}))

const gateways = require('../lib/gateways')
const env = require('../lib/env')
const flow = require('../lib/flow')
const {contractOf} = require('../lib/config')
const subscriptions = require('./subscriptions')
const scenarios = require('./gateways')

const [gw1, gw2] = scenarios
const members = [{index: 0, pubkey: 'A'}, {index: 1, pubkey: 'B'}, {index: 3, pubkey: 'C'}]

/**
 * A runner context whose Docker calls are answered by a function
 * @param {function(string[]): (string|Promise<string>)} [docker] - answers a docker call; throws to fail it
 * @returns {object}
 */
function context(docker = () => '') {
    return {
        nodes: {
            docker: jest.fn(args => Promise.resolve().then(() => docker(args))),
            containerName: index => `node${index}`,
            restart: jest.fn(() => Promise.resolve()),
            readLogLines: jest.fn(() => [])
        },
        sleep: jest.fn(() => Promise.resolve()),
        log: jest.fn()
    }
}

beforeEach(() => {
    jest.clearAllMocks()
    env.listNodes.mockReturnValue(members)
    flow.current.mockResolvedValue({raw: {nodes: {A: {}, B: {}, C: {}}}})
    contractOf.mockReturnValue({contractId: 'CORACLE', timeframe: 300000, admin: 'GADMIN'})
    gateways.nodeKeys.mockReturnValue({validationKey: 'key-1', signingKey: 'key-2'})
    gateways.createNetwork.mockResolvedValue()
    gateways.start.mockResolvedValue()
    gateways.removeAll.mockResolvedValue()
    gateways.waitReady.mockResolvedValue()
    gateways.ask.mockResolvedValue('407')
    gateways.restoreNodeGateways.mockReturnValue(true)
})

describe('what GW1 and GW2 need', () => {
    //a node container answers the question about its connector with the version and whether it took a signing list
    const signing = args => (args[0] === 'exec' && args.includes('node') ? '2.2.0-rc7 true' : '')

    test('nodes that tell the gateways apart and sign, both images and a reachable gateway network are enough', async () => {
        expect(await gw1.requires(context(signing))).toBeNull()
        expect(gateways.removeAll).toHaveBeenCalled()
    })

    test('a node whose exchanges connector cannot sign is named with its connector version', async () => {
        const ctx = context(args => (args[0] === 'exec' && args.includes('node') ? (args[1] === 'node1' ? '2.2.0-rc6 false' : '2.2.0-rc7 true') : ''))
        const reason = await gw1.requires(ctx)
        expect(reason).toContain('node1')
        expect(reason).toContain('2.2.0-rc6')
        expect(reason).toContain('cannot sign')
        expect(gateways.start).not.toHaveBeenCalled()
    })

    test('a node image without the gateway modes is named', async () => {
        const ctx = context(args => {
            if (args[0] === 'exec' && args[1] === 'node3' && args.includes('test'))
                throw new Error('exit 1')
            return signing(args)
        })
        expect(await gw1.requires(ctx)).toContain('node3 does not run an image that tells old and new gateways apart')
    })

    test('a gateway that needs longer than three seconds to start is waited for', async () => {
        const ctx = context(signing)
        expect(await gw1.requires(ctx)).toBeNull()
        expect(gateways.waitReady).toHaveBeenCalledWith([9], expect.any(Number))
        expect(ctx.sleep).not.toHaveBeenCalled()
    })

    test('a gateway network that cannot be reached is said so, and the probe gateway is removed', async () => {
        gateways.waitReady.mockRejectedValue(new Error('Gateway container(s) x did not answer within 30 s'))
        expect(await gw1.requires(context(signing))).toContain('is Docker host networking enabled?')
        expect(gateways.removeAll).toHaveBeenCalled()
    })
})

describe('taking the gateways away', () => {
    test('a node that does not restart stops neither the other restarts nor the removal of the containers', async () => {
        const ctx = context()
        ctx.nodes.restart.mockImplementation(index => (index === 0 ? Promise.reject(new Error('node0 port not open')) : Promise.resolve()))
        await expect(gw1.restore(ctx)).rejects.toThrow('node0 port not open')
        expect(ctx.nodes.restart.mock.calls.map(call => call[0])).toEqual([0, 1, 3])
        expect(gateways.removeAll).toHaveBeenCalled()
    })

    test('GW2 puts the gateway lists back also when the subscription cannot be cancelled', async () => {
        const ctx = context()
        subscriptions[0].restore.mockRejectedValue(new Error('rpc down'))
        await expect(gw2.restore(ctx)).rejects.toThrow('rpc down')
        expect(gateways.restoreNodeGateways).toHaveBeenCalledTimes(3)
        expect(ctx.nodes.restart).toHaveBeenCalledTimes(3)
        expect(gateways.removeAll).toHaveBeenCalled()
    })
})

describe('giving the gateways', () => {
    test('the time for counting rounds and signatures is taken after the last node restarted', async () => {
        const ctx = context()
        let lastRestart = 0
        ctx.nodes.restart.mockImplementation(async () => {
            await new Promise(resolve => setTimeout(resolve, 15))
            lastRestart = Date.now()
        })
        const {since, restartedAt, plan} = await scenarios.giveGateways(ctx)
        expect(restartedAt).toBeGreaterThanOrEqual(lastRestart)
        expect(since).toBeLessThan(restartedAt)
        expect(plan.map(g => `${g.index} ${g.kind}`)).toEqual(['0 old', '1 new', '3 old', '3 new'])
        expect(gateways.start.mock.calls.map(call => call[0].key)).toEqual(['key-1', 'key-2', 'key-1', 'key-2'])
    })
})

describe('reading rounds', () => {
    test('a round is noted once, and an answer from an older ledger is not a round', () => {
        const seen = [1000]
        for (const timestamp of [1000, 301000, 1000, 301000, 601000])
            scenarios.noteRound(seen, timestamp)
        expect(seen).toEqual([1000, 301000, 601000])
    })
})

describe('the webhook batch of the node with both gateways', () => {
    const hosts = [3, 2].map(n => new URL(gateways.gatewayUrl(n)).host)
    const line = sentTo => ({msg: 'Webhook data sent to gateways', hosts: sentTo})

    test('a batch through both gateways is found, in whatever order the node used them', () => {
        const ctx = context()
        ctx.nodes.readLogLines.mockReturnValue([line([hosts[0]]), {msg: 'other'}, line([hosts[1], hosts[0]])])
        expect(scenarios.sentThroughBoth(ctx, 3, 0, hosts)).toBe(true)
    })

    test('batches through one gateway each are not enough', () => {
        const ctx = context()
        ctx.nodes.readLogLines.mockReturnValue([line([hosts[0]]), line([hosts[1]])])
        expect(scenarios.sentThroughBoth(ctx, 3, 0, hosts)).toBe(false)
    })
})

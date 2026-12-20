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
    ownGatewayUrls: jest.fn(),
    restoreNodeGateways: jest.fn()
}))
jest.mock('./subscriptions', () => [{requires: jest.fn(), run: jest.fn(), restore: jest.fn()}])
jest.mock('../lib/env', () => ({...jest.requireActual('../lib/env'), listNodes: jest.fn()}))
jest.mock('../lib/flow', () => ({...jest.requireActual('../lib/flow'), current: jest.fn()}))
jest.mock('../lib/config', () => ({...jest.requireActual('../lib/config'), contractOf: jest.fn()}))
jest.mock('../lib/webhook-site', () => ({create: jest.fn(), requests: jest.fn()}))
jest.mock('../lib/subscription', () => ({...jest.requireActual('../lib/subscription'), verifyNotifications: jest.fn()}))

const gateways = require('../lib/gateways')
const env = require('../lib/env')
const flow = require('../lib/flow')
const {contractOf} = require('../lib/config')
const webhookSite = require('../lib/webhook-site')
const {verifyNotifications} = require('../lib/subscription')
const subscriptions = require('./subscriptions')
const scenarios = require('./gateways')

const [gw1, gw2, gw3] = scenarios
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
        //one look at the condition: what it does not give at once has timed out
        wait: jest.fn(async (fn, {describe}) => {
            const value = await fn()
            if (!value)
                throw new Error(`Timed out after 180 s waiting for ${describe}`)
            return value
        }),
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
    gateways.ownGatewayUrls.mockReturnValue([])
    subscriptions[0].requires.mockResolvedValue(null)
})

//the docker calls that remove or create something
const changing = ctx => ctx.nodes.docker.mock.calls.map(([args]) => args).filter(args => args[0] === 'rm' || args[0] === 'run' || args[0] === 'network')

describe('what GW1 and GW2 need', () => {
    const isClockProbe = args => args[0] === 'exec' && args.includes('console.log(Date.now())')
    //a node container answers the question about its clock with its time, and the one about its connector with the
    //version and whether it took a signing list
    const signing = args => (isClockProbe(args) ? String(Date.now()) : args[0] === 'exec' && args.includes('node') ? '2.2.0 true' : '')

    test('nodes that tell the gateways apart and sign, both images and a reachable gateway network are enough', async () => {
        expect(await gw1.requires(context(signing))).toBeNull()
        expect(gateways.removeAll).toHaveBeenCalled()
    })

    test('a node image without batch encryption is named with the node and no release', async () => {
        const ctx = context(args => {
            if (args[0] === 'exec' && args[1] === 'node1' && args.includes('test') && args.includes('/reflector-node/app/utils/batch-encryption.js'))
                throw new Error('exit 1')
            return signing(args)
        })
        const reason = await gw1.requires(ctx)
        expect(reason).toContain('node1')
        expect(reason).toContain('batch encryption')
        expect(reason).not.toMatch(/\d+\.\d+|rc\d/)
        expect(gateways.start).not.toHaveBeenCalled()
    })

    test('a member whose own gateway list names a gateway of the test network stops the scenario before anything is removed', async () => {
        gateways.ownGatewayUrls.mockImplementation(index => (index === 1 ? ['https://gw.example.com', gateways.gatewayUrl(4)] : []))
        const ctx = context(signing)
        expect(await gw1.requires(ctx)).toBe('node1\'s own gateway list names gateways of the test network; '
            + 'empty the members\' lists and remove those containers first')
        expect(gateways.ownGatewayUrls).toHaveBeenCalledWith(1)
        expect(gateways.createNetwork).not.toHaveBeenCalled()
        expect(gateways.removeAll).not.toHaveBeenCalled()
        expect(gateways.start).not.toHaveBeenCalled()
        expect(changing(ctx)).toEqual([])
    })

    test('own gateway lists elsewhere, or none, do not stop the scenario', async () => {
        gateways.ownGatewayUrls.mockImplementation(index => (index === 3 ? ['https://gw.example.com', gateways.forSet('checks').gatewayUrl(0)] : []))
        expect(await gw1.requires(context(signing))).toBeNull()
        expect(gateways.ownGatewayUrls.mock.calls.map(call => call[0])).toEqual([0, 1, 3])
    })

    test('a member whose clock is more than 5 s off the host\'s stops the scenario before anything is removed', async () => {
        const ctx = context(args => (isClockProbe(args) && args[1] === 'node3' ? String(Date.now() + 9000) : signing(args)))
        const reason = await gw1.requires(ctx)
        expect(reason).toContain('node3')
        expect(reason).toMatch(/\b[89]\.\d s\b/)
        expect(gateways.createNetwork).not.toHaveBeenCalled()
        expect(gateways.removeAll).not.toHaveBeenCalled()
        expect(changing(ctx)).toEqual([])
    })

    test('a member whose clock cannot be read stops the scenario before anything is removed', async () => {
        const ctx = context(args => {
            if (isClockProbe(args) && args[1] === 'node0')
                throw new Error('exit 1')
            return signing(args)
        })
        const reason = await gw1.requires(ctx)
        expect(reason).toContain('node0')
        expect(reason).toContain('cannot be read')
        expect(gateways.createNetwork).not.toHaveBeenCalled()
        expect(changing(ctx)).toEqual([])
    })

    test('the clock is asked of every member through the runner\'s docker, after the own lists', async () => {
        const ctx = context(signing)
        await gw1.requires(ctx)
        const probes = ctx.nodes.docker.mock.calls.map(([args]) => args).filter(isClockProbe)
        expect(probes.map(args => args.slice(0, 3))).toEqual([['exec', 'node0', 'node'], ['exec', 'node1', 'node'], ['exec', 'node3', 'node']])
    })

    for (const [name, scenario] of [['GW2', () => gw2], ['GW3', () => gw3]])
        test(`${name} asks the subscription scenario's requirements first, and removes nothing when it cannot run`, async () => {
            subscriptions[0].requires.mockResolvedValue('no subscriptions contract')
            const ctx = context(signing)
            expect(await scenario().requires(ctx)).toBe('no subscriptions contract')
            expect(ctx.nodes.docker).not.toHaveBeenCalled()
            expect(gateways.createNetwork).not.toHaveBeenCalled()
            expect(gateways.removeAll).not.toHaveBeenCalled()
            subscriptions[0].requires.mockResolvedValue(null)
            expect(await scenario().requires(context(signing))).toBeNull()
        })

    test('a node whose exchanges connector cannot sign is named with its connector version', async () => {
        const ctx = context(args => (args[0] === 'exec' && args.includes('node') ? (args[1] === 'node1' ? '2.2.0-rc6 false' : '2.2.0 true') : ''))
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

describe('the clock of a member against the host\'s', () => {
    const before = 1765000000000
    const after = before + 800

    test('a clock within 5 s of the host\'s time while the container was asked is good', () => {
        for (const at of [before, before + 400, after, before - 5000, after + 5000])
            expect(scenarios.clockReason('node1', String(at), before, after)).toBeNull()
    })

    test('a clock ahead or behind by more than 5 s is named with the node and the distance in seconds', () => {
        expect(scenarios.clockReason('node1', String(after + 7200), before, after)).toBe('the clock of node1 differs from the host\'s by 7.2 s (more than 5 s)')
        expect(scenarios.clockReason('node3', String(before - 5100), before, after)).toBe('the clock of node3 differs from the host\'s by 5.1 s (more than 5 s)')
    })

    test('the last line of what the container printed is its time', () => {
        expect(scenarios.clockReason('node0', `a warning\n${before + 1}\n`, before, after)).toBeNull()
    })

    test('a clock that cannot be read is a reason too', () => {
        for (const printed of [null, undefined, '', 'abc', '12.5e3x', '-5'])
            expect(scenarios.clockReason('node0', printed, before, after)).toBe('the clock of node0 cannot be read')
    })
})

describe('the webhook notifications of single nodes', () => {
    const nodeA = {index: 0, pubkey: 'A', gateways: 'only an old gateway'}
    const nodeB = {index: 1, pubkey: 'B', gateways: 'only a new gateway'}

    test('the nodes without a valid notification yet are the missing ones; another node\'s does not count', () => {
        expect(scenarios.missingNotifiers(['A'], [nodeA, nodeB])).toEqual([nodeB])
        expect(scenarios.missingNotifiers([], [nodeA, nodeB])).toEqual([nodeA, nodeB])
        expect(scenarios.missingNotifiers(['C'], [nodeA, nodeB])).toEqual([nodeA, nodeB])
        expect(scenarios.missingNotifiers(['B', 'C', 'A'], [nodeA, nodeB])).toEqual([])
    })

    const lastSubscription = {hook: 'made-up-hook', contractId: 'CSUBS', subscriptionId: '7', members: ['A', 'B', 'C']}

    test('the webhook of the subscription S1 left is read and judged for the members of that run', async () => {
        const ctx = {...context(), lastSubscription}
        webhookSite.requests.mockResolvedValue([{method: 'POST', content: '{}'}])
        verifyNotifications.mockReturnValue({verifiers: ['B', 'A'], problems: []})
        await scenarios.waitNotifiedBy(ctx, [nodeA, nodeB])
        expect(webhookSite.requests).toHaveBeenCalledWith('made-up-hook')
        expect(verifyNotifications).toHaveBeenCalledWith([{method: 'POST', content: '{}'}],
            expect.objectContaining({contractId: 'CSUBS', subscriptionId: '7', members: ['A', 'B', 'C']}))
        expect(ctx.wait.mock.calls[0][1].timeout).toBe(3 * 60000)
    })

    test('on a timeout the error names the node that is missing and its kind of gateway', async () => {
        const ctx = {...context(), lastSubscription}
        webhookSite.requests.mockResolvedValue([])
        verifyNotifications.mockReturnValue({verifiers: ['A'], problems: []})
        const err = await scenarios.waitNotifiedBy(ctx, [nodeA, nodeB]).catch(e => e)
        expect(err.message).toContain('Timed out')
        expect(err.message).toContain('node1 (only a new gateway)')
        expect(err.message).not.toContain('only an old gateway')
    })

    test('without what S1 leaves there is nothing to read', async () => {
        await expect(scenarios.waitNotifiedBy(context(), [nodeA])).rejects.toThrow('S1 left no subscription')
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

describe('GW3, a node with the signedOnly flag', () => {
    const host = '203.0.114.10:8080'
    const other = '203.0.114.11:8080'
    const refusal = 'Gateway refuses signed requests: wrong key, clock more than 2 minutes off, or not a gateway of 1.2.0 or later.'

    test('it is the third gateway scenario, with the title of the plan and a time limit of 100 minutes', () => {
        expect(gw3).toMatchObject({id: 'GW3', title: 'A node with the signedOnly flag never sends its key'})
        expect(gw3.timeoutMs).toBe(100 * 60000)
    })

    test('GW3 puts the gateway lists back also when the subscription cannot be cancelled', async () => {
        const ctx = context()
        subscriptions[0].restore.mockRejectedValue(new Error('rpc down'))
        await expect(gw3.restore(ctx)).rejects.toThrow('rpc down')
        expect(subscriptions[0].restore).toHaveBeenCalledTimes(1)
        expect(gateways.restoreNodeGateways).toHaveBeenCalledTimes(3)
        expect(ctx.nodes.restart).toHaveBeenCalledTimes(3)
        expect(gateways.removeAll).toHaveBeenCalled()
    })

    test('the lines of the new process start at its first start entry, and none before', () => {
        const old = {msg: refusal, host}
        const start = {msg: 'Starting reflector node v0.14.0-rc5'}
        const mode = {msg: 'Gateway mode', host, mode: 'signed'}
        expect(scenarios.linesOfNewProcess([{msg: 'x'}, old, start, mode, old])).toEqual([start, mode, old])
        expect(scenarios.linesOfNewProcess([old, start, {msg: 'a'}, {msg: 'Starting reflector node v1'}])
            .map(entry => entry.msg)).toEqual([start.msg, 'a', 'Starting reflector node v1'])
    })

    test('without a start entry nothing is known of the new process', () => {
        expect(() => scenarios.linesOfNewProcess([{msg: refusal, host}])).toThrow('no start entry')
        expect(() => scenarios.linesOfNewProcess([])).toThrow('no start entry')
    })

    test('the boot time is the time of the new process\'s first start entry, by the clock that wrote it', () => {
        const lines = [
            {msg: 'x', time: '2026-12-13T10:00:00.000Z'},
            {msg: 'Starting reflector node v0.14.0-rc4', time: '2026-12-13T10:00:11.250Z'},
            {msg: 'a', time: '2026-12-13T10:00:12.000Z'},
            {msg: 'Starting reflector node v0.14.0-rc4', time: '2026-12-13T10:05:00.000Z'}
        ]
        expect(scenarios.bootTimeOf(lines)).toBe(Date.parse('2026-12-13T10:00:11.250Z'))
        expect(() => scenarios.bootTimeOf([{msg: refusal, host, time: '2026-12-13T10:00:00.000Z'}])).toThrow('no start entry')
        expect(() => scenarios.bootTimeOf([{msg: 'Starting reflector node v1'}])).toThrow('no readable time')
        expect(() => scenarios.bootTimeOf([{msg: 'Starting reflector node v1', time: 'soon'}])).toThrow('no readable time')
    })

    test('the metrics columns: the refused gateway is never read, the kept one answers in at least three rounds', () => {
        const ok = [[-1, 4], [-1, 0], [-1, 7], [-1, 2], [-1, 1]]
        expect(() => scenarios.checkGatewayColumns(ok)).not.toThrow()
        expect(() => scenarios.checkGatewayColumns([[-1, 1], [0, 1], [-1, 1], [-1, 1], [-1, 1]]))
            .toThrow('read the metrics of the old gateway')
        expect(() => scenarios.checkGatewayColumns([[-1, 1], [5, 1], [-1, 1], [-1, 1], [-1, 1]]))
            .toThrow('only to key 1')
        expect(() => scenarios.checkGatewayColumns([[-1, 1], [-1, 0], [-1, -1], [-1, 0], [-1, 1]])).toThrow('kept gateway')
        expect(() => scenarios.checkGatewayColumns([[-1, 1], [-1, 1], [-1, 1], [-1]])).toThrow('two columns')
        expect(() => scenarios.checkGatewayColumns([])).toThrow('no metrics rounds')
    })

    test('the row a node writes at boot, before its list is applied, has no columns and is left out', () => {
        expect(() => scenarios.checkGatewayColumns([[], [-1, 4], [-1, 1], [-1, 2]])).not.toThrow()
        expect(() => scenarios.checkGatewayColumns([[-1, 4], [], [-1, 1], [-1, 2]])).not.toThrow()
        expect(scenarios.withColumns([[], [-1, 4], [], [-1]])).toEqual([[-1, 4], [-1]])
    })

    test('rows with no columns only are no rows yet', () => {
        expect(() => scenarios.checkGatewayColumns([[]])).toThrow('no metrics rounds yet')
        expect(() => scenarios.checkGatewayColumns([[], []])).toThrow('no metrics rounds yet')
    })

    test('a failure shows every row it checked, the first ones too', () => {
        const good = Array(9).fill([-1, 1])
        const idle = Array(9).fill([-1, 0])
        expect(() => scenarios.checkGatewayColumns([[], [3, 1], ...good])).toThrow(JSON.stringify([[3, 1], ...good]))
        expect(() => scenarios.checkGatewayColumns([[], [-1], ...good])).toThrow(JSON.stringify([[-1], ...good]))
        expect(() => scenarios.checkGatewayColumns([[-1, 1], ...idle])).toThrow(JSON.stringify([[-1, 1], ...idle]))
    })

    test('the refused column alone: -1 in every round, whatever the kept gateway served', () => {
        expect(scenarios.checkRefusedColumn([[], [-1, 0], [-1, 0]])).toEqual([[-1, 0], [-1, 0]])
        expect(() => scenarios.checkRefusedColumn([[-1, 0], [2, 0]])).toThrow('only to key 1')
        expect(() => scenarios.checkRefusedColumn([[-1, 0], [-1]])).toThrow('two columns')
        expect(() => scenarios.checkRefusedColumn([[]])).toThrow('no metrics rounds yet')
    })

    test('the issue is gone only when the node reports an array that does not hold it', () => {
        const issue = `Gateway ${host} refuses signed requests`
        expect(scenarios.refusalIssueGone({connectionIssues: [issue]}, host)).toBe(false)
        expect(scenarios.refusalIssueGone({connectionIssues: ['other']}, host)).toBe(true)
        expect(scenarios.refusalIssueGone({connectionIssues: []}, host)).toBe(true)
        expect(scenarios.refusalIssueGone({}, host)).toBe(false)
        expect(scenarios.refusalIssueGone(undefined, host)).toBe(false)
    })

    test('lines of key mode are found for the one host only', () => {
        const lines = [
            {msg: 'Gateway mode', host, mode: 'signed'},
            {msg: 'Gateway mode', host: other, mode: 'key'},
            {msg: 'Gateway mode', host, mode: 'key'},
            {msg: 'other', host, mode: 'key'}
        ]
        expect(scenarios.keyModeLinesOf(lines, host)).toEqual([lines[2]])
        expect(scenarios.keyModeLinesOf([lines[0], lines[1]], host)).toEqual([])
    })

    test('warnings that a gateway refuses signed requests are found for the one host only', () => {
        const lines = [
            {msg: refusal, host, reason: 'status 407'},
            {msg: refusal, host: other},
            {msg: 'Gateway refuses both keys', host},
            {msg: 'something else', host}
        ]
        expect(scenarios.refusalWarningsOf(lines, host)).toEqual([lines[0]])
        expect(scenarios.refusalWarningsOf([], host)).toEqual([])
    })

    test('the connection issue is read from the statistics of a node', () => {
        const stats = {connectionIssues: ['Connection data for network x not found', `Gateway ${host} refuses signed requests`]}
        expect(scenarios.refusalIssueIn(stats, host)).toBe(true)
        expect(scenarios.refusalIssueIn(stats, other)).toBe(false)
        expect(scenarios.refusalIssueIn({connectionIssues: []}, host)).toBe(false)
        expect(scenarios.refusalIssueIn({}, host)).toBe(false)
        expect(scenarios.refusalIssueIn(undefined, host)).toBe(false)
    })

    test('only successful updates of the oracle with the signature of the node count', () => {
        const update = (signers, extra = {}) => ({successful: true, signers, calls: [{contract: 'CORACLE'}], ...extra})
        const updates = [
            update(['A', 'B']),
            update(['B']),
            update(['A'], {successful: false}),
            update(['A'], {calls: [{contract: 'COTHER'}]}),
            update(['A', 'C'])
        ]
        expect(scenarios.signedUpdates(updates, 'CORACLE', 'A')).toEqual([updates[0], updates[4]])
        expect(scenarios.signedUpdates([], 'CORACLE', 'A')).toEqual([])
    })

    test('the batches that went to a gateway are told from the others', () => {
        const ctx = context()
        const line = hosts => ({msg: 'Webhook data sent to gateways', hosts})
        ctx.nodes.readLogLines.mockReturnValue([line([other]), line([host, other]), {msg: 'other', hosts: [host]}])
        expect(scenarios.batchesNaming(ctx, 0, 0, host)).toBe(1)
        expect(scenarios.batchesNaming(ctx, 0, 0, '203.0.114.12:8080')).toBe(0)
    })

    //the shape of a 1.0.7 gateway's /metrics: totals, and per method (`dataStreams` for GET, `webhooks` for POST) per host
    const window = (extra = {}) => ({totalCount: 0, slowResponseCount: 0, statusCodes: {}, errors: {}, ...extra})
    const hostEntry = totalCount => ({urls: {}, statusCodes: {200: totalCount}, totalCount, slowResponseCount: 0})

    test('an empty window of a 1.0.7 gateway served nothing', () => {
        expect(scenarios.servedNumbers(window())).toEqual({proxied: 0, webhookPosts: 0, errors: 0})
        expect(() => scenarios.assertServedNothing(scenarios.servedNumbers(window()))).not.toThrow()
    })

    test('a proxied request is counted, and fails the check', () => {
        const numbers = scenarios.servedNumbers(window({totalCount: 1, statusCodes: {200: 1}, dataStreams: {'api.example.com': hostEntry(1)}}))
        expect(numbers).toEqual({proxied: 1, webhookPosts: 0, errors: 0})
        expect(() => scenarios.assertServedNothing(numbers)).toThrow('served 1 proxied request(s)')
    })

    test('a webhook post is counted, and fails the check', () => {
        const numbers = scenarios.servedNumbers(window({totalCount: 2, webhooks: {'a.example.com': hostEntry(1), 'b.example.com': hostEntry(1)}}))
        expect(numbers).toEqual({proxied: 2, webhookPosts: 2, errors: 0})
        expect(() => scenarios.assertServedNothing(numbers)).toThrow('2 webhook post(s)')
    })

    test('errors are only counted, not a reason to fail', () => {
        const numbers = scenarios.servedNumbers(window({errors: {'refused': 3, other: 1}}))
        expect(numbers.errors).toBe(4)
        expect(() => scenarios.assertServedNothing(numbers)).not.toThrow()
    })

    test('a shape that is not known is an error and not "served nothing"', () => {
        for (const metrics of [null, 'text', [], {}, {totalCount: '0'}, {totalCount: 0, errors: 'x'}, window({webhooks: 'x'})])
            expect(() => scenarios.servedNumbers(metrics)).toThrow('the old gateway\'s metrics have an unknown shape')
    })
})

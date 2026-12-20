/*eslint-disable no-undef */
jest.mock('@reflector/reflector-shared', () => ({
    ...jest.requireActual('@reflector/reflector-shared'),
    SubscriptionsClient: jest.fn().mockImplementation(() => ({
        createSubscription: jest.fn().mockResolvedValue('create-tx'),
        cancel: jest.fn().mockResolvedValue('cancel-tx')
    }))
}))
jest.mock('../lib/flow', () => ({...jest.requireActual('../lib/flow'), current: jest.fn()}))
jest.mock('../lib/config', () => ({...jest.requireActual('../lib/config'), contractOf: jest.fn()}))
jest.mock('../lib/webhook-site', () => ({create: jest.fn(), requests: jest.fn()}))
jest.mock('../lib/subscription', () => ({tokenIssuer: jest.fn(), encryptWebhook: jest.fn(), verifyNotifications: jest.fn(), retentionFee: jest.fn()}))

const flow = require('../lib/flow')
const {contractOf} = require('../lib/config')
const webhookSite = require('../lib/webhook-site')
const subscription = require('../lib/subscription')
const [s1] = require('./subscriptions')

describe('S1', () => {
    test('before it cancels its subscription it leaves on ctx what reads the notifications again, and no key', async () => {
        const owner = {publicKey: () => 'GOWNER', secret: () => 'made-up-owner-secret'}
        flow.current.mockResolvedValue({raw: {nodes: {A: {}, B: {}, C: {}}, clusterSecret: 'made-up-cluster-secret'}})
        contractOf.mockReturnValue({contractId: 'CSUBS', token: 'CTOKEN', baseFee: '100', admin: 'GADMIN'})
        subscription.tokenIssuer.mockReturnValue(owner)
        subscription.encryptWebhook.mockResolvedValue(new Uint8Array([1]))
        subscription.retentionFee.mockReturnValue(1n)
        subscription.verifyNotifications.mockReturnValue({verifiers: ['A', 'B'], problems: []})
        webhookSite.create.mockResolvedValue({uuid: 'made-up-hook', url: 'https://webhook.site/made-up-hook', view: 'view'})
        webhookSite.requests.mockResolvedValue([])
        let leftAtCancel = null
        const ctx = {
            observed: [],
            log: jest.fn(),
            wait: fn => Promise.resolve().then(fn),
            chain: {
                account: jest.fn().mockResolvedValue({}),
                recentTransactions: jest.fn().mockResolvedValue([{successful: true, calls: [{contract: 'CSUBS', fn: 'trigger'}]}]),
                submit: jest.fn(tx => {
                    if (tx !== 'cancel-tx')
                        return Promise.resolve({returnValue: ['7']})
                    leftAtCancel = ctx.lastSubscription
                    return Promise.resolve({})
                })
            }
        }
        await s1.run(ctx)
        expect(leftAtCancel).toEqual({hook: 'made-up-hook', contractId: 'CSUBS', subscriptionId: '7', members: ['A', 'B', 'C']})
        expect(ctx.lastSubscription).toEqual(leftAtCancel)
        expect(ctx.subscription).toBeNull()
        expect(JSON.stringify(ctx.lastSubscription)).not.toMatch(/made-up-(owner|cluster)-secret|GOWNER/)
    })
})

/*eslint-disable no-undef */
/*
 * The exchanges connector the lockfile installs, not a stand-in. The node hands it the gateways of version 1.1.0
 * beside the list of all gateways. A connector before 2.2.0 does not take that list: its price requests would not
 * reach those gateways, and the node logs that the connector has to be updated.
 */
const dataSourcesManager = require('../../src/domain/data-sources-manager')
const logger = require('../../src/logger')

describe('the installed exchanges connector', () => {
    afterAll(() => {
        //no gateways, as on a node without a gateways.json, and no timer of the connector left running
        dataSourcesManager.setGateways({urls: null, gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'})
        dataSourcesManager.get('exchanges').instance.dispose?.()
    })

    test('takes the list of gateways of version 1.1.0 from the node', () => {
        const newGateway = 'http://203.0.113.10:8080'
        const oldGateway = 'http://203.0.113.11:8080'

        const took = dataSourcesManager.setGateways(
            {urls: [newGateway, oldGateway], gatewayValidationKey: 'key-1', gatewaySigningKey: 'key-2'},
            [newGateway]
        )

        expect(took).toBe(true)
        expect(logger.error).not.toHaveBeenCalled()
    })
})

/*eslint-disable no-undef */
const fs = require('fs')
const path = require('path')

describe('gateway-checks program', () => {
    const text = fs.readFileSync(path.join(__dirname, 'gateway-checks.js'), 'utf8')

    //the scenarios' set belongs to the cluster the runner tests: a program that took it would remove the gateways of a
    //running cluster, and nothing else would fail
    test('takes the gateway set of the checks and not the one of the scenarios', () => {
        expect(text).toMatch(/require\('\.\/lib\/gateways'\)\.forSet\('checks'\)/)
        const bare = text.split('\n').filter(line => /=\s*require\('\.\/lib\/gateways'\)\s*$/.test(line))
        expect(bare).toEqual([])
    })
})

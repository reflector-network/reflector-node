/*eslint-disable no-undef */
const {isVersionBelow} = require('../../src/utils/utils')

describe('isVersionBelow', () => {
    test.each([
        ['1.0.7', '1.2.0', true],
        ['1.0.99', '1.2.0', true],
        ['0.9.0', '1.2.0', true],
        ['1.2.0', '1.2.0', false],
        ['1.2.1', '1.2.0', false],
        ['1.3.0', '1.2.0', false],
        ['1.10.0', '1.2.0', false], //compared as numbers, not as text
        ['2.0.0', '1.2.0', false],
        ['1.10.0', '1.9.0', false], //compared as numbers, not as text
        ['1.9.0', '1.10.0', true]
    ])('%s against %s: %s', (version, minimum, below) => {
        expect(isVersionBelow(version, minimum)).toBe(below)
    })

    test('only the first three numbers count, so a pre-release of the minimum is not below it', () => {
        expect(isVersionBelow('1.2.0-rc.1', '1.2.0')).toBe(false)
        expect(isVersionBelow('v1.2.0', '1.2.0')).toBe(false)
        expect(isVersionBelow('1.0.7-rc.9', '1.2.0')).toBe(true)
    })

    test('a version that cannot be read is below any minimum', () => {
        for (const version of [undefined, null, '', 'latest', '1.2', 120, {}, ['1.2.0']])
            expect(isVersionBelow(version, '1.2.0')).toBe(true)
    })
})

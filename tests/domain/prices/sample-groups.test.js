/*eslint-disable no-undef */
const {chooseGroup, nodeBit, maxNodes} = require('../../../src/domain/prices/sample-groups')

/**
 * @param {...number} indexes - node positions in pubkey order
 * @return {number}
 */
function set(...indexes) {
    return indexes.reduce((mask, i) => mask | nodeBit(i, 7), 0)
}

describe('sample-groups', () => {
    test('a node without the newest minute does not remove it', () => {
        const counts = new Map([[set(0, 1, 2, 3, 4, 5, 6), 80], [set(0, 1, 2, 3, 4, 5), 20]])
        expect(chooseGroup(counts, 7, 4)).toMatchObject({shared: 100, holders: set(0, 1, 2, 3, 4, 5)})
    })

    test('four nodes with the same data win over any mix with the other three', () => {
        const counts = new Map([[set(0, 1, 2, 3), 90], [set(0, 1, 2, 3, 4, 5, 6), 10], [set(0, 4, 5, 6), 0]])
        expect(chooseGroup(counts, 7, 4)).toEqual({group: set(0, 1, 2, 3), shared: 100, holders: set(0, 1, 2, 3)})
    })

    test('a set below the majority never counts', () => {
        expect(chooseGroup(new Map([[set(0, 1, 2), 500]]), 7, 4)).toBeNull()
    })

    test('an empty map gives null', () => {
        expect(chooseGroup(new Map(), 7, 4)).toBeNull()
    })

    test('a set with a count of 0 gives null', () => {
        expect(chooseGroup(new Map([[set(0, 1, 2, 3), 0]]), 7, 4)).toBeNull()
    })

    test('equally many samples: the set that more nodes hold wins', () => {
        const counts = new Map([[set(0, 1, 2, 3), 5], [set(2, 3, 4, 5, 6), 5]])
        expect(chooseGroup(counts, 7, 4).holders).toBe(set(2, 3, 4, 5, 6))
    })

    test('still equal: the group whose public keys sort first wins, whatever the insertion order', () => {
        const entries = [[set(0, 1, 2, 5), 5], [set(0, 1, 3, 4), 5]]
        expect(chooseGroup(new Map(entries), 7, 4).group).toBe(set(0, 1, 2, 5))
        expect(chooseGroup(new Map(entries.reverse()), 7, 4).group).toBe(set(0, 1, 2, 5))
    })

    test('a count of 0 does not change the holders', () => {
        const counts = new Map([[set(0, 1, 2, 3, 4), 7], [set(0, 1, 2, 3), 0]])
        expect(chooseGroup(counts, 7, 4)).toMatchObject({shared: 7, holders: set(0, 1, 2, 3, 4)})
    })

    test('one node alone is its own majority', () => {
        expect(chooseGroup(new Map([[1, 3]]), 1, 1)).toEqual({group: 1, shared: 3, holders: 1})
    })

    test('two nodes with a majority of two', () => {
        expect(chooseGroup(new Map([[3, 4], [1, 9]]), 2, 2)).toEqual({group: 3, shared: 4, holders: 3})
        expect(chooseGroup(new Map([[1, 9]]), 2, 2)).toBeNull()
    })

    test('the first public key has the highest bit', () => {
        expect(nodeBit(0, 7)).toBe(64)
        expect(nodeBit(6, 7)).toBe(1)
        expect(nodeBit(0, 20)).toBe(1 << 19)
    })

    test('more than 20 nodes is an error that names the limit', () => {
        expect(maxNodes).toBe(20)
        expect(() => chooseGroup(new Map(), 21, 11)).toThrow('at most 20')
    })

    test('20 nodes with 600 different sets finish within 5 s', () => {
        let seed = 12345 //fixed generator, so the run is the same every time
        const next = () => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
            return seed
        }
        const counts = new Map()
        while (counts.size < 600) {
            let mask = 0
            for (let i = 0; i < 20; i++) {
                if (next() % 100 < 85) mask |= 1 << i
            }
            counts.set(mask, 1 + next() % 50)
        }
        const started = Date.now()
        const result = chooseGroup(counts, 20, 11)
        expect(Date.now() - started).toBeLessThan(5000)
        expect(result.shared).toBeGreaterThan(0)
        expect(result.holders & result.group).toBe(result.group)
    }, 20000) //a loaded machine must not fail the test on time alone

    test('the winner is the same as a brute-force search over every group of 5 of 9 nodes', () => {
        const n = 9
        const majority = 5
        let seed = 777
        const next = () => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
            return seed >>> 8
        }
        const holdsAll = (mask, indexes) => indexes.every(i => mask & nodeBit(i, n))
        //reference: works on lists of node positions, and compares lists instead of masks
        const reference = counts => {
            const entries = [...counts].filter(([, count]) => count > 0)
            const subsets = [[]]
            for (let i = 0; i < n; i++) {
                subsets.push(...subsets.map(s => [...s, i]))
            }
            let best = null
            for (const group of subsets.filter(s => s.length === majority)) {
                const shared = entries.filter(([mask]) => holdsAll(mask, group))
                if (!shared.length)
                    continue
                const holders = []
                for (let i = 0; i < n; i++) {
                    if (shared.every(([mask]) => mask & nodeBit(i, n))) holders.push(i)
                }
                const candidate = {
                    group,
                    holders,
                    shared: shared.reduce((sum, [, count]) => sum + count, 0)
                }
                const firstKeys = (a, b) => { //negative when list a sorts before list b
                    for (let i = 0; i < a.length; i++) {
                        if (a[i] !== b[i]) return a[i] - b[i]
                    }
                    return 0
                }
                if (!best || candidate.shared > best.shared ||
                    (candidate.shared === best.shared && (candidate.holders.length > best.holders.length ||
                        (candidate.holders.length === best.holders.length && firstKeys(candidate.group, best.group) < 0)))) {
                    best = candidate
                }
            }
            return best
        }
        const toIndexes = mask => {
            const list = []
            for (let i = 0; i < n; i++) {
                if (mask & nodeBit(i, n)) list.push(i)
            }
            return list
        }
        for (let round = 0; round < 50; round++) {
            const counts = new Map()
            const sets = 3 + next() % 12
            for (let k = 0; k < sets; k++) {
                let mask = 0
                for (let i = 0; i < n; i++) {
                    if (next() % 100 < 75) mask |= nodeBit(i, n)
                }
                counts.set(mask, next() % 6) //0 happens, and a count of 0 must not matter
            }
            const expected = reference(counts)
            const actual = chooseGroup(counts, n, majority)
            if (!expected) {
                expect(actual).toBeNull()
                continue
            }
            expect({group: toIndexes(actual.group), shared: actual.shared, holders: toIndexes(actual.holders)})
                .toEqual(expected)
        }
    })
})

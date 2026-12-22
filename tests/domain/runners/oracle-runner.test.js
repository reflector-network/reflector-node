/*eslint-disable no-undef */
const {ContractTypes} = require('@reflector/reflector-shared')
const logger = require('../../../src/logger')
const OracleRunner = require('../../../src/domain/runners/oracle-runner')

const CONTRACT_ID = 'CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN'
const TIMEFRAME_5M = 5 * 60 * 1000
const HEARTBEAT_2H = 2 * 60 * 60 * 1000

const ASSET_COUNT = 10

function asset(code, threshold = 0) {
    return {code, threshold}
}

function makeAssets(count = ASSET_COUNT) {
    return Array(count).fill(null).map((_, i) => asset(`A${i}`))
}

/**
 * Builds an OracleRunner with __loadPriceUpdateHistory stubbed, so tests
 * don't touch the RPC/container layer. The loaded entries are populated directly.
 * The entries go into __lastLoadedEntries, which the heartbeat decision and the per-asset reference both read.
 * @param {Object} [opts]
 * @param {string} [opts.type] Contract type. Defaults to ORACLE_BEAM.
 * @param {Array<[number, bigint[]]>} [opts.cache] Entries this tick loaded.
 * @returns {OracleRunner}
 */
function makeRunner({type = ContractTypes.ORACLE_BEAM, cache = []} = {}) {
    const runner = new OracleRunner(CONTRACT_ID, type)
    runner.__loadPriceUpdateHistory = async () => {}
    for (const [ts, prices] of cache) {
        runner.__lastLoadedEntries.set(ts, prices)
    }
    return runner
}

describe('OracleRunner', () => {
    describe('__contractType', () => {
        test('returns the type passed to the constructor', () => {
            const runner = new OracleRunner(CONTRACT_ID, ContractTypes.ORACLE_BEAM)
            expect(runner.__contractType).toBe(ContractTypes.ORACLE_BEAM)
        })

        test('falls back to ORACLE when no type is provided', () => {
            const runner = new OracleRunner(CONTRACT_ID)
            expect(runner.__contractType).toBe(ContractTypes.ORACLE)
        })
    })

    describe('constructor', () => {
        test('throws if contractId is missing', () => {
            expect(() => new OracleRunner()).toThrow(/contractId is required/)
        })
    })

    describe('__delay', () => {
        test('is 20 seconds — gives price-runner gossip time to land before the oracle tick', () => {
            const runner = new OracleRunner(CONTRACT_ID, ContractTypes.ORACLE)
            expect(runner.__delay).toBe(20_000)
        })
    })

    describe('__getNextTimestamp and __roundLength', () => {
        const minute = 60 * 1000
        const t = 1_800_000_000_000 //on the five-minute grid

        function runnerWith(timeframe, isInitialized) {
            const runner = new OracleRunner(CONTRACT_ID, ContractTypes.ORACLE)
            //__timeframe reads from the contract config (container-backed); override it so this test stays hermetic
            Object.defineProperty(runner, '__timeframe', {value: timeframe})
            if (isInitialized !== undefined)
                runner.__isInitialized = isInitialized
            return runner
        }

        test('an initialized contract ticks at the next boundary of its timeframe', () => {
            const runner = runnerWith(TIMEFRAME_5M, true)
            expect(runner.__getNextTimestamp(t)).toBe(t + TIMEFRAME_5M)
            //an init that landed on a minute tick: the next tick is back on the timeframe grid
            expect(runner.__getNextTimestamp(t + 3 * minute)).toBe(t + TIMEFRAME_5M)
        })

        test('a one-minute contract ticks every minute', () => {
            expect(runnerWith(minute, true).__getNextTimestamp(t + minute)).toBe(t + 2 * minute)
        })

        test('an uninitialized contract ticks every minute, so an init is retried quickly', () => {
            expect(runnerWith(TIMEFRAME_5M, false).__getNextTimestamp(t + 3 * minute)).toBe(t + 4 * minute)
        })

        test('a runner that has not read its contract yet ticks every minute', () => {
            const runner = runnerWith(TIMEFRAME_5M)
            expect(runner.__isInitialized).toBe(false)
            expect(runner.__getNextTimestamp(t)).toBe(t + minute)
        })

        test('a round lasts the timeframe once the contract is initialized, one minute before', () => {
            expect(runnerWith(TIMEFRAME_5M, true).__roundLength).toBe(TIMEFRAME_5M)
            expect(runnerWith(TIMEFRAME_5M, false).__roundLength).toBe(minute)
            expect(runnerWith(minute, true).__roundLength).toBe(minute)
        })
    })

    describe('__getPricesToUpdate', () => {
        describe('for ORACLE type', () => {
            const tick = 2 * HEARTBEAT_2H + TIMEFRAME_5M
            const lastRound = tick - TIMEFRAME_5M
            const row = values => {
                const prices = Array(ASSET_COUNT).fill(0n)
                values.forEach((value, i) => {
                    prices[i] = value
                })
                return prices
            }
            const publish = (cache, current, assets = makeAssets()) =>
                makeRunner({type: ContractTypes.ORACLE, cache}).__getPricesToUpdate(row(current), tick, HEARTBEAT_2H, TIMEFRAME_5M, assets)

            beforeEach(() => logger.warn.mockClear())

            test('a price within one step of the last price on chain is published as calculated', async () => {
                const out = await publish([[lastRound, row([1_000_000_000n])]], [1_050_000_000n])
                expect(out[0]).toBe(1_050_000_000n)
                expect(logger.warn).not.toHaveBeenCalled()
            })

            test('a price beyond the step is published at the step, up and down, with a warning', async () => {
                const out = await publish([[lastRound, row([1_000_000_000n, 2_000_000_000n])]], [1_200_000_000n, 1_000_000_000n])
                expect(out[0]).toBe(1_100_000_000n)
                expect(out[1]).toBe(1_800_000_000n)
                expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Price step limited', contract: CONTRACT_ID, timestamp: tick, asset: 'A0',
                    last: '1000000000', calculated: '1200000000', published: '1100000000'
                }))
                expect(logger.warn).toHaveBeenCalledTimes(2)
            })

            test('when the previous round is missing, the newest older price is the reference and the step is the same', async () => {
                const out = await publish([[tick - 3 * TIMEFRAME_5M, row([1_000_000_000n])]], [1_200_000_000n])
                expect(out[0]).toBe(1_100_000_000n)
            })

            test('an older entry is the reference for an asset that the newest entry holds no price for', async () => {
                const cache = [[lastRound, row([0n, 2_000_000_000n])], [tick - 2 * TIMEFRAME_5M, row([1_000_000_000n, 1n])]]
                const out = await publish(cache, [1_200_000_000n, 2_500_000_000n])
                expect(out[0]).toBe(1_100_000_000n)
                expect(out[1]).toBe(2_200_000_000n)
            })

            test.each([
                ['no entries', []],
                ['entries without a price for the asset', [[lastRound, row([])]]]
            ])('with %s the asset is published as calculated', async (label, cache) => {
                const out = await publish(cache, [1_200_000_000n])
                expect(out[0]).toBe(1_200_000_000n)
            })

            test('an asset whose index is past the stored prices is published as calculated', async () => {
                const out = await publish([[lastRound, [1_000_000_000n]]], [1_200_000_000n, 777n])
                expect(out[0]).toBe(1_100_000_000n)
                expect(out[1]).toBe(777n)
            })

            test('an asset without a calculated price stays without one', async () => {
                const out = await publish([[lastRound, row([1_000_000_000n])]], [0n])
                expect(out[0]).toBe(0n)
            })

            test('an inactive asset is left as it is', async () => {
                const assets = makeAssets()
                assets[0] = null
                const out = await publish([[lastRound, row([1_000_000_000n])]], [1_200_000_000n], assets)
                expect(out[0]).toBe(1_200_000_000n)
            })

            test('a small move is still published: this type has no threshold', async () => {
                const assets = makeAssets()
                assets[0] = asset('A0', 10_000_000)
                const out = await publish([[lastRound, row([1_000_000_000n])]], [1_000_000_001n], assets)
                expect(out[0]).toBe(1_000_000_001n)
            })

            test('the loaded entries are traced for this type too', async () => {
                logger.trace.mockClear()
                await publish([[lastRound, row([1_000_000_000n])], [tick - 2 * TIMEFRAME_5M, row([1n])]], [1_000_000_000n])
                expect(logger.trace).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Checking price updates', contract: CONTRACT_ID, timestamp: tick, entries: 2, mostRecentLoaded: lastRound
                }))
            })

            test('a failed load makes the node abstain', async () => {
                const runner = makeRunner({type: ContractTypes.ORACLE})
                runner.__loadPriceUpdateHistory = () => {
                    runner.__historyLoadFailed = true
                    return Promise.resolve()
                }
                await expect(runner.__getPricesToUpdate(row([1n]), tick, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()))
                    .rejects.toThrow('Price history load failed; abstaining from this tick')
            })
        })

        describe('for ORACLE_BEAM type', () => {
            describe('heartbeat detection', () => {
                test('empty cache → heartbeat update', async () => {
                    const runner = makeRunner({cache: []})
                    const prices = Array(ASSET_COUNT).fill(0n)
                    prices[0] = 100n
                    const out = await runner.__getPricesToUpdate(
                        prices, 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    //Heartbeat path keeps the non-zero current price; zero slots fall back to 0n.
                    expect(out[0]).toBe(100n)
                    for (let i = 1; i < ASSET_COUNT; i++)
                        expect(out[i]).toBe(0n)
                })

                test('most-recent cached entry before heartbeat boundary → heartbeat fires', async () => {
                    const boundary = 2 * HEARTBEAT_2H
                    const tickBeforeBoundary = boundary - TIMEFRAME_5M
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[3] = 555n
                    const runner = makeRunner({cache: [[tickBeforeBoundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    const out = await runner.__getPricesToUpdate(
                        current, boundary, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    //heartbeat fill-in pulls cached price for assets with no current price
                    expect(out[3]).toBe(555n)
                })

                test('most-recent cached entry at or after boundary → NOT a heartbeat', async () => {
                    const boundary = 2 * HEARTBEAT_2H
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[3] = 555n
                    const runner = makeRunner({cache: [[boundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    //Tick one timeframe past the boundary.
                    const out = await runner.__getPricesToUpdate(
                        current, boundary + TIMEFRAME_5M, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    //Non-heartbeat branch: price is 0n so `continue` — no fill-in applied.
                    expect(out[3]).toBe(0n)
                })

                test('heartbeat retries on every tick while there is a gap past the boundary', async () => {
                    //Gap scenario: heartbeat tick failed; no new entry landed. The next
                    //worker tick (not on the boundary) must still fire as a heartbeat
                    //so the cluster catches up instead of waiting a full heartbeat window.
                    const boundary = 2 * HEARTBEAT_2H
                    const tickBeforeBoundary = boundary - TIMEFRAME_5M
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[3] = 555n
                    const runner = makeRunner({cache: [[tickBeforeBoundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    const out = await runner.__getPricesToUpdate(
                        current, boundary + TIMEFRAME_5M, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    expect(out[3]).toBe(555n)
                })
            })

            describe('heartbeat fill-in', () => {
                test('keeps the current price when it is non-zero', async () => {
                    const runner = makeRunner({cache: []})
                    const prices = Array(ASSET_COUNT).fill(0n)
                    prices[2] = 777n
                    const out = await runner.__getPricesToUpdate(
                        prices, 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    expect(out[2]).toBe(777n)
                })

                test('falls back to 0n (not undefined) when no cached value exists', async () => {
                    const runner = makeRunner({cache: []})
                    const prices = Array(ASSET_COUNT).fill(0n)
                    const out = await runner.__getPricesToUpdate(
                        prices, 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    //The `price !== 0n` filter in __workerFn depends on this — without
                    //the 0n fallback, undefined would leak through as "non-zero".
                    for (const p of out)
                        expect(typeof p).toBe('bigint')
                })

                test('pulls the most recent non-zero cached price across entries', async () => {
                    const boundary = 2 * HEARTBEAT_2H
                    const olderPrices = Array(ASSET_COUNT).fill(0n)
                    olderPrices[1] = 100n
                    const newerPrices = Array(ASSET_COUNT).fill(0n)
                    newerPrices[1] = 200n //most recent value for asset 1
                    const runner = makeRunner({
                        cache: [
                            [boundary - 2 * TIMEFRAME_5M, olderPrices],
                            [boundary - TIMEFRAME_5M, newerPrices]
                        ]
                    })
                    const current = Array(ASSET_COUNT).fill(0n)
                    const out = await runner.__getPricesToUpdate(
                        current, boundary, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    expect(out[1]).toBe(200n)
                })

                test('falls back to older cached entries when the newest has zero at that index', async () => {
                    const boundary = 2 * HEARTBEAT_2H
                    const olderPrices = Array(ASSET_COUNT).fill(0n)
                    olderPrices[1] = 100n
                    const newerPrices = Array(ASSET_COUNT).fill(0n) //asset 1 is zero here
                    const runner = makeRunner({
                        cache: [
                            [boundary - 2 * TIMEFRAME_5M, olderPrices],
                            [boundary - TIMEFRAME_5M, newerPrices]
                        ]
                    })
                    const current = Array(ASSET_COUNT).fill(0n)
                    const out = await runner.__getPricesToUpdate(
                        current, boundary, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                    )
                    expect(out[1]).toBe(100n)
                })
            })

            describe('non-heartbeat threshold gating', () => {
                //Non-heartbeat tick: last cached entry is AT the boundary, worker tick is past.
                const boundary = 2 * HEARTBEAT_2H
                const nonHeartbeatTick = boundary + TIMEFRAME_5M

                test('zeroes out prices whose diff vs last cached is below threshold', async () => {
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[0] = 1_000_000_000n
                    const runner = makeRunner({cache: [[boundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    current[0] = 1_000_000_001n //1 ppb diff
                    const assets = makeAssets()
                    assets[0] = asset('A0', 10_000_000) //large threshold

                    const out = await runner.__getPricesToUpdate(
                        current, nonHeartbeatTick, HEARTBEAT_2H, TIMEFRAME_5M, assets
                    )
                    expect(out[0]).toBe(0n)
                })

                test('keeps prices whose diff vs last cached exceeds threshold', async () => {
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[0] = 1_000_000_000n
                    const runner = makeRunner({cache: [[boundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    current[0] = 1_030_000_000n //3% diff, inside the 10% step
                    const assets = makeAssets()
                    assets[0] = asset('A0', 1) //tiny threshold

                    const out = await runner.__getPricesToUpdate(
                        current, nonHeartbeatTick, HEARTBEAT_2H, TIMEFRAME_5M, assets
                    )
                    expect(out[0]).toBe(1_030_000_000n)
                })

                test('skips assets with no current price (leaves them as 0n)', async () => {
                    const cached = Array(ASSET_COUNT).fill(0n)
                    cached[0] = 1_000_000_000n
                    const runner = makeRunner({cache: [[boundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n) //asset 0 absent
                    const assets = makeAssets()
                    assets[0] = asset('A0', 1)

                    const out = await runner.__getPricesToUpdate(
                        current, nonHeartbeatTick, HEARTBEAT_2H, TIMEFRAME_5M, assets
                    )
                    expect(out[0]).toBe(0n)
                })

                test('skips assets with no cached last price (keeps current value)', async () => {
                    //Cache is at boundary but asset 0 slot is 0n → no previous price to compare.
                    const cached = Array(ASSET_COUNT).fill(0n)
                    const runner = makeRunner({cache: [[boundary, cached]]})

                    const current = Array(ASSET_COUNT).fill(0n)
                    current[0] = 42n
                    const assets = makeAssets()
                    assets[0] = asset('A0', 10_000_000) //any threshold; won't apply

                    const out = await runner.__getPricesToUpdate(
                        current, nonHeartbeatTick, HEARTBEAT_2H, TIMEFRAME_5M, assets
                    )
                    expect(out[0]).toBe(42n)
                })
            })

            describe('the step limit', () => {
                const boundary = 2 * HEARTBEAT_2H
                const oneMinute = 60 * 1000
                const row = values => {
                    const prices = Array(ASSET_COUNT).fill(0n)
                    values.forEach((value, i) => {
                        prices[i] = value
                    })
                    return prices
                }
                const assets = () => {
                    const list = makeAssets()
                    list[0] = asset('A0', 2) //0.2%, below the 2% step
                    list[1] = asset('A1', 30) //3%, above the 2% step
                    return list
                }

                test('the threshold is checked with the calculated price and the price at the step is published', async () => {
                    const runner = makeRunner({cache: [[boundary, row([1_000_000_000n, 2_000_000_000n])]]})
                    const current = row([1_050_000_000n, 2_100_000_000n])
                    const out = await runner.__getPricesToUpdate(current, boundary + oneMinute, HEARTBEAT_2H, oneMinute, assets())
                    expect(out[0]).toBe(1_020_000_000n)
                    expect(out[1]).toBe(2_040_000_000n)
                })

                test('a calculated price below the threshold is not published', async () => {
                    const runner = makeRunner({cache: [[boundary, row([1_000_000_000n, 2_000_000_000n])]]})
                    const current = row([1_001_000_000n, 2_040_000_000n])
                    const out = await runner.__getPricesToUpdate(current, boundary + oneMinute, HEARTBEAT_2H, oneMinute, assets())
                    expect(out[0]).toBe(0n)
                    expect(out[1]).toBe(0n)
                })

                test('a heartbeat tick publishes the price at the step, and the last price where nothing was calculated', async () => {
                    const runner = makeRunner({cache: [[boundary - oneMinute, row([1_000_000_000n, 2_000_000_000n])]]})
                    const out = await runner.__getPricesToUpdate(row([1_200_000_000n, 0n]), boundary, HEARTBEAT_2H, oneMinute, assets())
                    expect(out[0]).toBe(1_020_000_000n)
                    expect(out[1]).toBe(2_000_000_000n)
                })
            })

            test('skips inactive (null) assets', async () => {
                const runner = makeRunner({cache: []})
                const prices = Array(ASSET_COUNT).fill(0n)
                prices[0] = 42n
                const assets = makeAssets()
                assets[0] = null //inactive
                const out = await runner.__getPricesToUpdate(
                    prices, 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, assets
                )
                //Inactive asset is left untouched (the original non-zero carries through).
                expect(out[0]).toBe(42n)
            })

            test('nodes with matching cache state produce identical output (deterministic across cluster)', async () => {
                const cache = [[2 * HEARTBEAT_2H - TIMEFRAME_5M, Array(ASSET_COUNT).fill(0n)]]
                cache[0][1][5] = 999n
                const nodeA = makeRunner({cache: [[cache[0][0], [...cache[0][1]]]]})
                const nodeB = makeRunner({cache: [[cache[0][0], [...cache[0][1]]]]})

                const current = Array(ASSET_COUNT).fill(0n)
                const outA = await nodeA.__getPricesToUpdate(
                    [...current], 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                )
                const outB = await nodeB.__getPricesToUpdate(
                    [...current], 2 * HEARTBEAT_2H, HEARTBEAT_2H, TIMEFRAME_5M, makeAssets()
                )
                expect(outA).toEqual(outB)
            })
        })
    })
})

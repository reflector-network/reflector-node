/*eslint-disable no-undef */
const fetchRecords = require('../../../src/domain/prices/fetch-records')

const minute = 60 * 1000
const exchanges = {source: 'exchanges', baseAsset: {code: 'USD'}}
const forex = {source: 'forex', baseAsset: {code: 'USD'}}

beforeEach(() => fetchRecords.clear())

test('the last five records of a key are kept, oldest first, whatever order they were written in', () => {
    for (const i of [2, 1, 3, 4, 7, 6, 5])
        fetchRecords.add(exchanges, i * minute, 'ok', 6000 + i)
    expect(fetchRecords.getAll()).toEqual([{
        source: 'exchanges',
        baseAsset: 'USD',
        records: [3, 4, 5, 6, 7].map(i => ({timestamp: i * minute, outcome: 'ok', duration: 6000 + i}))
    }])
    expect(fetchRecords.maxRecordsPerKey).toBe(5)
})

test('a tick has one record, a skipped one has no duration, and a duration is whole milliseconds', () => {
    fetchRecords.add(exchanges, minute, 'skipped', 12)
    expect(fetchRecords.getAll()[0].records).toEqual([{timestamp: minute, outcome: 'skipped'}])
    fetchRecords.add(exchanges, minute, 'failed', 90000.4)
    expect(fetchRecords.getAll()[0].records).toEqual([{timestamp: minute, outcome: 'failed', duration: 90000}])
})

test('keys are kept apart by source and base asset, retain drops the ones not listed, and getAll hands out copies', () => {
    fetchRecords.add(exchanges, minute, 'ok', 6000)
    fetchRecords.add(forex, minute, 'ok', 900)
    fetchRecords.add({source: 'forex', baseAsset: {code: 'EUR'}}, minute, 'ok', 800)
    expect(fetchRecords.getAll().map(entry => [entry.source, entry.baseAsset])).toEqual([['exchanges', 'USD'], ['forex', 'USD'], ['forex', 'EUR']])
    fetchRecords.retain([forex])
    fetchRecords.getAll()[0].records[0].duration = 1
    expect(fetchRecords.getAll()).toEqual([{source: 'forex', baseAsset: 'USD', records: [{timestamp: minute, outcome: 'ok', duration: 900}]}])
})

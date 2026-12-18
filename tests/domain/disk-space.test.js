/*eslint-disable no-undef */
const fs = require('fs')
const logger = require('../../src/logger')
const diskSpace = require('../../src/domain/disk-space')

const {lowSpaceBytes, checkIntervalMs} = diskSpace
const mb = 1024 * 1024

/**
 * @param {number} freeBytes - free bytes the read reports
 * @returns {object} what fs.promises.statfs resolves to
 */
const statfsFree = freeBytes => ({bsize: 4096, bavail: Math.floor(freeBytes / 4096), bfree: Math.floor(freeBytes / 4096)})

describe('the free space of the node\'s home disk', () => {
    let statfs

    beforeEach(() => {
        statfs = jest.spyOn(fs.promises, 'statfs')
        jest.clearAllMocks()
    })

    afterEach(async () => {
        diskSpace.stop()
        //a read that finds room clears what an earlier test left
        statfs.mockResolvedValue(statfsFree(2 * lowSpaceBytes))
        diskSpace.start('/home/node')
        diskSpace.stop()
        await diskSpace.check()
        statfs.mockRestore()
        jest.useRealTimers()
    })

    test('the limits are 500 MB and 10 minutes', () => {
        expect(lowSpaceBytes).toBe(500 * mb)
        expect(checkIntervalMs).toBe(10 * 60 * 1000)
    })

    test('free space above 500 MB lists no issue', async () => {
        statfs.mockResolvedValue(statfsFree(600 * mb))
        diskSpace.start('/home/node')
        await diskSpace.check()
        expect(diskSpace.getIssues()).toEqual([])
    })

    test('free space below 500 MB lists the issue with the free MB', async () => {
        statfs.mockResolvedValue(statfsFree(320.7 * mb))
        diskSpace.start('/home/node')
        await diskSpace.check()
        expect(diskSpace.getIssues()).toEqual(['Low disk space: 320 MB free on the node\'s home disk'])
        expect(logger.warn).toHaveBeenCalledTimes(1)
    })

    test('the warning is written once while space stays low, and an info line when it is back', async () => {
        statfs.mockResolvedValue(statfsFree(100 * mb))
        diskSpace.start('/home/node')
        await diskSpace.check()
        await diskSpace.check()
        await diskSpace.check()
        expect(logger.warn).toHaveBeenCalledTimes(1)
        statfs.mockResolvedValue(statfsFree(900 * mb))
        await diskSpace.check()
        expect(diskSpace.getIssues()).toEqual([])
        expect(logger.info).toHaveBeenCalledTimes(1)
    })

    test('a failed read lists no issue and warns once', async () => {
        statfs.mockResolvedValue(statfsFree(100 * mb))
        diskSpace.start('/home/node')
        await diskSpace.check()
        jest.clearAllMocks()
        statfs.mockRejectedValue(Object.assign(new Error('not supported'), {code: 'ENOSYS'}))
        await diskSpace.check()
        await diskSpace.check()
        expect(diskSpace.getIssues()).toEqual([])
        expect(logger.warn).toHaveBeenCalledTimes(1)
    })

    test('start checks at once and then every 10 minutes, and stop ends the checks', async () => {
        jest.useFakeTimers()
        statfs.mockResolvedValue(statfsFree(600 * mb))
        diskSpace.start('/home/node')
        expect(statfs).toHaveBeenCalledTimes(1)
        expect(statfs).toHaveBeenLastCalledWith('/home/node')
        await jest.advanceTimersByTimeAsync(checkIntervalMs)
        expect(statfs).toHaveBeenCalledTimes(2)
        diskSpace.stop()
        await jest.advanceTimersByTimeAsync(3 * checkIntervalMs)
        expect(statfs).toHaveBeenCalledTimes(2)
    })
})

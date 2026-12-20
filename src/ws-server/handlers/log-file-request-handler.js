const fs = require('fs')
const ChannelTypes = require('../channels/channel-types')
const container = require('../../domain/container')
const logger = require('../../logger')
const nonceManager = require('../nonce-manager')
const BaseHandler = require('./base-handler')
const {verifyControlMessage} = require('./control-message-auth')

//node-orchestrator relays the answer as one frame. It accepts 4 MiB from a node and closes the connection on a larger
//frame (before 0.13.0 it set no cap of its own). A log's JSON lines grow when they are escaped for the wire: by up to
//18% on the logs node-orchestrator measured. This budget of escaped text leaves the frame 1 MiB of room. error.log and
//metrics.log rotate a little past 2 MiB and fit whole; combined.log rotates at 20 MB, so only the end of a file is
//read from disk, and the answer keeps its newest lines within the budget
const maxAnswerBytes = 3 * 1024 * 1024

//a log file name as the logger and its rotation write them (combined.log, 20260924-0000-01-combined.log): no separator,
//and no leading dot, so '.', '..' and hidden files are refused before any file system call
const logFileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * @param {string} filePath - log file path
 * @param {number} maxBytes - most bytes to read from the end
 * @returns {{text: string, cut: boolean}} the whole file when it is not longer than maxBytes (cut false); otherwise its
 * last maxBytes bytes, from the first byte that starts a UTF-8 character and, when that window holds a newline, from
 * the line after its first newline (cut true)
 */
function readFileTail(filePath, maxBytes) {
    const fd = fs.openSync(filePath, 'r')
    try {
        const stats = fs.fstatSync(fd)
        //a directory opens on Windows and reads as empty there; refuse it everywhere as a read of it fails on Linux
        if (stats.isDirectory())
            throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`), {code: 'EISDIR'})
        const {size} = stats
        const start = Math.max(0, size - maxBytes)
        const buffer = Buffer.alloc(size - start)
        let read = 0
        while (read < buffer.length) {
            const bytes = fs.readSync(fd, buffer, read, buffer.length - read, start + read)
            if (bytes === 0)
                break
            read += bytes
        }
        const window = buffer.subarray(0, read)
        if (start === 0)
            return {text: window.toString(), cut: false}
        //a UTF-8 continuation byte is 10xxxxxx: skip those so the text starts at a whole character
        let from = 0
        while (from < window.length && (window[from] & 0xc0) === 0x80)
            from++
        const newline = window.indexOf(0x0a, from)
        if (newline >= 0)
            from = newline + 1
        return {text: window.subarray(from).toString(), cut: true}
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * @param {string} text - log file content
 * @returns {{logFile: string, truncated: boolean}} the newest whole lines whose escaped form fits the budget
 */
function tailWithinBudget(text) {
    let size = Buffer.byteLength(JSON.stringify(text))
    if (size <= maxAnswerBytes)
        return {logFile: text, truncated: false}
    let tail = text
    //keep the share of characters the budget allows; escaping is uneven, so repeat until the escaped tail fits. Every
    //round keeps strictly fewer characters, so the loop ends
    while (size > maxAnswerBytes) {
        tail = tail.slice(tail.length - Math.floor(tail.length * maxAnswerBytes / size))
        size = Buffer.byteLength(JSON.stringify(tail))
    }
    const lineStart = tail.indexOf('\n')
    return {logFile: lineStart >= 0 ? tail.slice(lineStart + 1) : tail, truncated: true}
}

class LogFileRequestHandler extends BaseHandler {

    allowedChannelTypes = [ChannelTypes.ORCHESTRATOR]

    allowAnonymous = true

    handle(_, message) {
        const logFileName = message?.data?.logFileName
        if (typeof logFileName !== 'string' || !logFileNamePattern.test(logFileName))
            throw new Error('Log file name is invalid')
        //the operator signed the route logs/<file>; the bare name beside the payload must be that same file
        verifyControlMessage(message, nonceManager.nonceTypes.LOG_FILE, `logs/${logFileName}`, {method: 'GET'})
        let tail = null
        try {
            tail = readFileTail(`${container.homeDir}/logs/${logFileName}`, maxAnswerBytes)
        } catch (err) {
            //the file system error names the node's home directory, which is the node's business: the requester gets a
            //fixed message and the detail stays in this node's log
            logger.warn({msg: 'Requested log file cannot be read', logFileName, err: err.message})
            throw new Error('Log file cannot be read')
        }
        const answer = tailWithinBudget(tail.text.trim())
        return {logFile: answer.logFile, truncated: tail.cut || answer.truncated}
    }
}

module.exports = LogFileRequestHandler

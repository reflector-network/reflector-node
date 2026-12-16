/*eslint-disable no-undef */
const HandlersManager = require('../../../src/ws-server/handlers/handlers-manager')
const MessageTypes = require('../../../src/ws-server/handlers/message-types')
const ChannelTypes = require('../../../src/ws-server/channels/channel-types')

describe('HandlersManager', () => {
    let manager
    let handler

    beforeEach(() => {
        handler = {
            allowAnonymous: false,
            allowedChannelTypes: [ChannelTypes.INCOMING],
            handle: jest.fn().mockResolvedValue('handled')
        }

        manager = new HandlersManager()
        manager.handlers = {
            [MessageTypes.HANDSHAKE_RESPONSE]: handler
        }
    })

    test('throws when message type is unsupported', async () => {
        const channel = {isValidated: true, type: ChannelTypes.INCOMING}
        const message = {type: 999}

        await expect(manager.handle(channel, message)).rejects.toThrow('Message type 999 is not supported')
    })

    test('throws when anonymous channel sends message to non-anonymous handler', async () => {
        const channel = {isValidated: false, type: ChannelTypes.INCOMING}
        const message = {type: MessageTypes.HANDSHAKE_RESPONSE}

        await expect(manager.handle(channel, message)).rejects.toThrow(
            `Message type ${MessageTypes.HANDSHAKE_RESPONSE} is not allowed for anonymous channel`
        )
        expect(handler.handle).not.toHaveBeenCalled()
    })

    test('throws when handler does not support channel type', async () => {
        const channel = {isValidated: true, type: ChannelTypes.ORCHESTRATOR}
        const message = {type: MessageTypes.HANDSHAKE_RESPONSE}

        await expect(manager.handle(channel, message)).rejects.toThrow(/not supported for channel/)
        expect(handler.handle).not.toHaveBeenCalled()
    })

    test('names a numeric message type in each of the three errors', async () => {
        const unsupported = {type: 12345}
        await expect(manager.handle({isValidated: true, type: ChannelTypes.INCOMING}, unsupported))
            .rejects.toThrow('Message type 12345 is not supported')
        manager.handlers[12345] = {allowAnonymous: false, allowedChannelTypes: [ChannelTypes.INCOMING], handle: jest.fn()}
        await expect(manager.handle({isValidated: false, type: ChannelTypes.INCOMING}, unsupported))
            .rejects.toThrow('Message type 12345 is not allowed for anonymous channel')
        await expect(manager.handle({isValidated: true, type: ChannelTypes.ORCHESTRATOR}, unsupported))
            .rejects.toThrow('Message type 12345 is not supported for channel')
    })

    test.each([['a long string', '9'.repeat(1000)], ['an object', {}]])('does not put %s into an error', async (name, type) => {
        manager.handlers = {}
        let error = await manager.handle({isValidated: true, type: ChannelTypes.INCOMING}, {type}).catch(e => e)
        expect(error.message).toBe('A message of an unknown type is not supported')
        manager.handlers = {}
        const typed = {allowAnonymous: false, allowedChannelTypes: [ChannelTypes.INCOMING], handle: jest.fn()}
        Object.defineProperty(manager.handlers, String(type), {value: typed})
        error = await manager.handle({isValidated: false, type: ChannelTypes.INCOMING}, {type}).catch(e => e)
        expect(error.message).toBe('A message of an unknown type is not allowed for anonymous channel')
        error = await manager.handle({isValidated: true, type: ChannelTypes.ORCHESTRATOR}, {type}).catch(e => e)
        expect(error.message).toBe('A message of an unknown type is not supported for channel ' + ChannelTypes.ORCHESTRATOR)
        expect(error.message).not.toMatch(/\d{10}/)
    })

    test('delegates to handler.handle and returns its result', async () => {
        const channel = {isValidated: true, type: ChannelTypes.INCOMING}
        const message = {type: MessageTypes.HANDSHAKE_RESPONSE}

        const result = await manager.handle(channel, message)

        expect(result).toBe('handled')
        expect(handler.handle).toHaveBeenCalledWith(channel, message)
    })

    test('allows anonymous channel when handler permits anonymous access', async () => {
        handler.allowAnonymous = true
        const channel = {isValidated: false, type: ChannelTypes.INCOMING}
        const message = {type: MessageTypes.HANDSHAKE_RESPONSE}

        const result = await manager.handle(channel, message)

        expect(result).toBe('handled')
        expect(handler.handle).toHaveBeenCalledWith(channel, message)
    })
})

test('message type 22, which was SET_TRACE, has no handler and no name', async () => {
    const manager = new HandlersManager()
    const channel = {isValidated: false, type: ChannelTypes.ORCHESTRATOR}

    await expect(manager.handle(channel, {type: 22})).rejects.toThrow('Message type 22 is not supported')
    expect(Object.values(MessageTypes)).not.toContain(22)
    expect(MessageTypes.getName(22)).toBe('UNKNOWN')
})

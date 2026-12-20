/*eslint-disable no-undef */
jest.unmock('../src/logger')

let cleanup

beforeAll(() => {
    const logger = require('../src/logger')
    cleanup = logger.__cleanup
})

describe('logger cleanup', () => {

    it('should not mutate the original object', () => {
        const original = {message: 'test', ip: '192.168.1.100'}
        const originalSnapshot = JSON.stringify(original)
        cleanup(original)
        expect(JSON.stringify(original)).toBe(originalSnapshot)
    })

    it('should not mutate nested objects', () => {
        const inner = {addr: '10.0.0.1'}
        const original = {data: inner}
        cleanup(original)
        expect(inner.addr).toBe('10.0.0.1')
    })

    it('should not mutate arrays', () => {
        const original = ['192.168.1.1', 'hello']
        cleanup(original)
        expect(original[0]).toBe('192.168.1.1')
        expect(original[1]).toBe('hello')
    })

    it('should sanitize IP addresses in strings', () => {
        const result = cleanup('connected to 192.168.1.100')
        expect(result).toBe('connected to 192.***.***.100')
    })

    it('should sanitize IPs in object values', () => {
        const result = cleanup({host: '10.0.0.1'})
        expect(result.host).toBe('10.***.***.1')
    })

    it('should sanitize IPs in nested objects', () => {
        const result = cleanup({outer: {inner: '172.16.0.5'}})
        expect(result.outer.inner).toBe('172.***.***.5')
    })

    it('should sanitize IPs in arrays', () => {
        const result = cleanup(['10.0.0.1', '192.168.1.1'])
        expect(result[0]).toBe('10.***.***.1')
        expect(result[1]).toBe('192.***.***.1')
    })

    it('should handle circular references', () => {
        const obj = {name: 'test'}
        obj.self = obj
        const result = cleanup(obj)
        expect(result.name).toBe('test')
        expect(result.self).toBe('[Circular]')
    })

    it('should handle deeply nested circular references', () => {
        const a = {name: 'a'}
        const b = {name: 'b', parent: a}
        a.child = b
        const result = cleanup(a)
        expect(result.name).toBe('a')
        expect(result.child.name).toBe('b')
        expect(result.child.parent).toBe('[Circular]')
    })

    it('should pass through non-string primitives unchanged', () => {
        expect(cleanup(42)).toBe(42)
        expect(cleanup(true)).toBe(true)
        expect(cleanup(null)).toBe(null)
        expect(cleanup(undefined)).toBe(undefined)
    })

    it('should replace backslashes with forward slashes in strings', () => {
        const result = cleanup('some\\path\\here')
        expect(result).toBe('some/path/here')
    })

    it('should handle mixed nested structures', () => {
        const original = {
            users: [
                {name: 'alice', ip: '10.0.0.1'},
                {name: 'bob', ip: '172.16.0.5'}
            ],
            count: 2
        }
        const result = cleanup(original)
        expect(result.users[0].ip).toBe('10.***.***.1')
        expect(result.users[1].ip).toBe('172.***.***.5')
        expect(result.count).toBe(2)
        //originals untouched
        expect(original.users[0].ip).toBe('10.0.0.1')
        expect(original.users[1].ip).toBe('172.16.0.5')
    })

    it('should handle empty objects and arrays', () => {
        expect(cleanup({})).toEqual({})
        expect(cleanup([])).toEqual([])
    })

    it('masks a stellar secret seed and keeps a public key', () => {
        const {Keypair} = require('@stellar/stellar-sdk')
        const kp = Keypair.random()
        const result = cleanup(`seed ${kp.secret()} of ${kp.publicKey()}`)
        expect(result).not.toContain(kp.secret())
        expect(result).toContain(kp.publicKey())
    })

    it('masks rsa key material, in PEM and in the base64 DER form clusterSecret uses', () => {
        const {privateKey} = require('crypto').generateKeyPairSync('rsa', {modulusLength: 2048})
        const der = privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64')
        const pem = privateKey.export({type: 'pkcs8', format: 'pem'}).trim()
        expect(cleanup(`secret ${der} end`)).toBe('secret [redacted] end')
        expect(cleanup(`secret ${pem} end`)).toBe('secret [redacted] end')
    })

    it('masks credentials, api keys in a query string and the body of an ipv6 address', () => {
        expect(cleanup('authorization: Bearer abc.def-ghi')).toBe('authorization: [redacted]')
        //a url loses its path and query altogether; a query string on its own keeps what is not a key
        expect(cleanup('GET https://api.example.com/v1?apiKey=SUPERSECRET&symbol=BTC failed')).toBe('GET https://api.example.com failed')
        const query = cleanup('query ?apiKey=SUPERSECRET&symbol=BTC&access_key=SECRET2&key=SECRET3')
        expect(query).toBe('query ?apiKey=[redacted]&symbol=BTC&access_key=[redacted]&key=[redacted]')
        const ipv6 = cleanup('peer 2001:db8:85a3::8a2e:370:7334 connected')
        expect(ipv6).toContain('2001:***:7334')
        expect(ipv6).not.toContain('85a3')
    })
})

describe('a URL followed directly by a private key', () => {
    const {redactString} = require('../src/utils/log-redaction')

    test('loses the key', () => {
        const result = redactString('https://h/x-----BEGIN RSA PRIVATE KEY-----MIIabcdef-----END RSA PRIVATE KEY-----')
        expect(result).not.toContain('MII')
        expect(result).toContain('https://h')
    })
})

describe('redaction is bounded in time', () => {
    const {redactString, maxRedactedLength} = require('../src/utils/log-redaction')
    const seed = 'S' + 'A'.repeat(55)
    const pemKey = '-----BEGIN RSA PRIVATE KEY-----\n' + 'MIIEpAIBAAKCAQEA'.repeat(8) + '\n-----END RSA PRIVATE KEY-----'
    const longLength = 20000

    /**
     * @param {string} unit - text to repeat
     * @param {number} length - length of the result
     * @returns {string}
     */
    function repeatTo(unit, length) {
        return unit.repeat(Math.ceil(length / unit.length)).substring(0, length)
    }

    it('a string of 8,192 characters is not changed by the cut; one of 8,193 is cut with the mark', () => {
        expect(maxRedactedLength).toBe(8192)
        const whole = 'x'.repeat(8192)
        expect(redactString(whole)).toBe(whole)
        const cut = redactString('x'.repeat(8193))
        expect(cut).toBe('x'.repeat(8192) + ' [1 characters cut]')
    })

    const kinds = {
        'numbers': '1234567890',
        'key headers': '-----BEGIN RSA PRIVATE KEY-----',
        'hex text': 'a1:',
        'urls': 'http://'
    }
    it.each(Object.entries(kinds))('a long string of %s is handled within the time limit', (name, unit) => {
        for (const length of [longLength, 8192]) {
            const text = repeatTo(unit, length)
            const started = performance.now()
            redactString(text)
            const took = performance.now() - started
            //the short input has a tighter limit
            expect(took).toBeLessThan(length === longLength ? 50 : 10)
        }
    })

    it('a cut text of repeated DER starts with a space at the cut finishes quickly', () => {
        for (const unit of ['MII+', 'MII=']) {
            //the cut keeps 8,192 characters and the last of them is a space
            const text = repeatTo(unit, 8191) + ' ' + 'z'.repeat(100)
            const started = performance.now()
            redactString(text)
            expect(performance.now() - started).toBeLessThan(10)
        }
    })

    it('a secret inside a long string is redacted when it sits in the first 8,192 characters', () => {
        const tail = 'z'.repeat(20000)
        const secrets = [
            [seed, seed],
            [pemKey, 'MIIEpAIBAAKCAQEA'],
            ['Bearer abc', 'abc'],
            ['?apikey=xyz', 'xyz'],
            ['10.1.2.3', '1.2.'],
            ['2001:db8:85a3::8a2e:370:7334', '85a3']
        ]
        for (const [secret, leaked] of secrets) {
            const out = redactString(`before ${secret} after ${tail}`)
            expect(out).not.toContain(leaked)
            expect(out).toMatch(/\[\d+ characters cut]$/)
        }
    })

    it('a secret that straddles the cut leaves nothing of itself', () => {
        const seedAt = 'x'.repeat(8180 - 1) + ' ' + seed + ' ' + 'y'.repeat(100)
        expect(redactString(seedAt)).not.toContain(seed.substring(0, 12))
        const {privateKey} = require('crypto').generateKeyPairSync('rsa', {modulusLength: 2048})
        const pem = privateKey.export({type: 'pkcs8', format: 'pem'}).trim()
        //the key starts at 8,000 and its END marker lies past the cut; only its first body line starts with MII, so the
        //tail rule has to hide the other lines
        const keyAt = 'x'.repeat(8000 - 1) + ' ' + pem + ' ' + 'y'.repeat(100)
        expect(keyAt.indexOf('-----END')).toBeGreaterThan(8192)
        const out = redactString(keyAt)
        const lines = pem.split('\n').slice(1, -1)
        expect(lines.length).toBeGreaterThan(10)
        for (const line of lines)
            expect(out).not.toContain(line)
        //a base64 DER key that starts 30 characters before the cut
        const derAt = 'x'.repeat(8192 - 31) + ' MII' + 'A'.repeat(27) + 'B'.repeat(200)
        expect(redactString(derAt)).not.toContain('MII')
    })

    it('an address that touches a letter or an underscore is still masked', () => {
        expect(redactString('ip10.1.2.3')).toBe('ip10.***.***.3')
        expect(redactString('host_10.1.2.3')).toBe('host_10.***.***.3')
    })

    it('many short strings in one record stay whole', () => {
        const record = {}
        for (let i = 0; i < 2000; i++)
            record['k' + i] = 'reserve ' + String(i).padStart(8, '0')
        const out = cleanup({msg: record})
        for (let i = 0; i < 2000; i++)
            expect(out.msg['k' + i]).toBe(record['k' + i])
    })
})

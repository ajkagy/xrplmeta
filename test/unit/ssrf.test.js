import http from 'node:http'
import dns from 'node:dns'
import zlib from 'node:zlib'
import { expect } from 'chai'
import { guardedLookup, isPublicAddress, validate } from '../../src/lib/url.js'
import { createFetch, guardedRequest } from '../../src/lib/fetch.js'


async function rejection(promise){
	try{
		await promise
	}catch(error){
		return error
	}
	throw new Error('expected a rejection')
}


describe(
	'SSRF host validation',
	() => {
		it(
			'rejects private/loopback/metadata addresses',
			() => {
				for(let host of [
					'127.0.0.1', '10.0.0.1', '192.168.1.1', '172.31.0.1', '169.254.169.254', '0.0.0.0',
					'224.0.0.1', '240.0.0.1', '255.255.255.255',
					'100.64.1.1', '100.127.255.1',               // CGNAT (RFC 6598)
					'::', '::1', 'fe80::1', 'fe80::1%eth0', 'fd00::1', 'ff02::1',
					'::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', // IPv4-mapped
					'::7f00:1',                                  // IPv4-compatible
					'[64:ff9b::7f00:1]', '[2002:7f00:1::]',      // NAT64 / 6to4 embedding 127.0.0.1
					'example.org', ''
				]){
					expect(isPublicAddress(host), host).to.equal(false)
				}
			}
		)

		it(
			'accepts public addresses',
			() => {
				for(let host of ['1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700::1111'])
					expect(isPublicAddress(host), host).to.equal(true)
			}
		)

		it(
			'validate() blocks unsafe URLs textually',
			() => {
				for(let url of [
					'http://127.0.0.1/x', 'http://2130706433/', 'http://[::1]/', 'http://[::7f00:1]/',
					'http://localhost/x', 'ftp://example.org', 'http://example.org:6379/', 'nonsense'
				])
					expect(validate(url), url).to.equal(false)

				for(let url of ['https://example.org', 'http://example.org:80/', 'https://example.org:443/', 'https://1.1.1.1/'])
					expect(validate(url), url).to.equal(true)
			}
		)
	}
)


describe(
	'SSRF connect-time guard',
	() => {
		let originalLookup = dns.lookup
		let server
		let hits
		let handler

		// Resolves every name to the given addresses, one entry per lookup.
		function stubDNS(...answers){
			let calls = 0
			dns.lookup = (hostname, options, callback) => {
				let addresses = answers[Math.min(calls++, answers.length - 1)]
				callback(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })))
			}
			return () => calls
		}

		// Unguarded, for exercising the transport against the loopback server.
		let toLoopback = (hostname, options, callback) => options.all
			? callback(null, [{ address: '127.0.0.1', family: 4 }])
			: callback(null, '127.0.0.1', 4)

		let url = () => `http://attacker.example:${server.address().port}/`

		beforeEach(async () => {
			hits = 0
			handler = (req, res) => res.end('internal')
			server = http.createServer((req, res) => {
				hits++
				handler(req, res)
			})
			await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
		})

		afterEach(async () => {
			dns.lookup = originalLookup
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		})

		it(
			'does not connect to a hostname that resolves to loopback',
			async () => {
				stubDNS(['127.0.0.1'])
				expect((await rejection(guardedRequest(url()))).message).to.contain('not public')
				expect(hits).to.equal(0)
			}
		)

		it(
			'refuses a hostname when only one of its addresses is private',
			async () => {
				stubDNS(['93.184.216.34', '127.0.0.1'])
				expect((await rejection(guardedRequest(url()))).message).to.contain('not public')
				expect(hits).to.equal(0)
			}
		)

		it(
			'resolves once and connects to the checked address (DNS rebinding)',
			async () => {
				// Public for the check, loopback for any lookup after it.
				let lookups = stubDNS(['93.184.216.34'], ['127.0.0.1'])
				let handedToSocket
				let error = await rejection(guardedRequest(url(), {
					lookup: (hostname, options, callback) => guardedLookup(hostname, options, (error, result) => {
						handedToSocket = options.all ? result.map(({ address }) => address) : [result]
						// Stop here instead of contacting the public address.
						callback(error || new Error('stopped by test'))
					})
				}))

				expect(error.message).to.equal('stopped by test')
				expect(handedToSocket).to.deep.equal(['93.184.216.34'])
				expect(lookups()).to.equal(1)
				expect(hits).to.equal(0)
			}
		)

		it(
			'checks every redirect hop',
			async () => {
				for(let location of ['http://127.0.0.1/', 'http://[::1]/', 'http://example.org:6379/', 'file:///etc/passwd']){
					let requested = []
					let fetch = createFetch({
						validateUrls: true,
						request: async url => {
							requested.push(url)
							return new Response('moved', { status: 302, headers: { location } })
						}
					})

					expect((await rejection(fetch('https://example.org/a'))).message, location).to.contain('unsafe URL')
					expect(requested).to.deep.equal(['https://example.org/a'])
				}
			}
		)

		it(
			'uses the guarded transport by default when validateUrls is set',
			async () => {
				stubDNS(['127.0.0.1'])
				let fetch = createFetch({ validateUrls: true })
				for(let url of ['http://attacker.example/x', 'https://attacker.example/x', 'HTTPS://attacker.example/x'])
					expect((await rejection(fetch(url))).message, url).to.contain('not public')
			}
		)

		it(
			'reads plain and compressed bodies',
			async () => {
				for(let [encoding, encode] of [
					[null, x => x],
					['gzip', zlib.gzipSync],
					['deflate', zlib.deflateSync],
					['br', zlib.brotliCompressSync]
				]){
					handler = (req, res) => {
						res.setHeader('content-type', 'application/json')
						if(encoding) res.setHeader('content-encoding', encoding)
						res.end(encode(Buffer.from('{"it":"works"}')))
					}
					let fetch = createFetch({
						validateUrls: true,
						request: (_, options) => guardedRequest(url(), { ...options, lookup: toLoopback })
					})
					let { status, data } = await fetch('http://attacker.example/')
					expect(status).to.equal(200)
					expect(data, String(encoding)).to.deep.equal({ it: 'works' })
				}
			}
		)

		it(
			'caps the decompressed size',
			async () => {
				handler = (req, res) => {
					res.setHeader('content-type', 'image/png')
					res.setHeader('content-encoding', 'gzip')
					res.end(zlib.gzipSync(Buffer.alloc(5_000_000)))
				}
				let fetch = createFetch({
					validateUrls: true,
					maxBytes: { binary: 100_000 },
					request: (_, options) => guardedRequest(url(), { ...options, lookup: toLoopback })
				})
				expect((await rejection(fetch('http://attacker.example/'))).name).to.equal('ResponseTooLarge')
			}
		)

		it(
			'rejects, rather than crashing or hanging, on hostile replies',
			async () => {
				for(let reply of [
					'HTTP/1.1 999 Odd\r\nContent-Length: 0\r\n\r\n',
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n',
					'garbage\r\n\r\n',
					''
				]){
					handler = req => req.socket.end(reply)
					expect(await rejection(guardedRequest(url(), { lookup: toLoopback })), reply).to.be.instanceOf(Error)
				}
			}
		)
	}
)

import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { pipeline, Readable } from 'node:stream'
import { RateLimiter } from 'limiter'
import { sanitize, validate as validateURL, guardedLookup } from './url.js'

const DEFAULT_MAX_BYTES = {
	json: 5 * 1024 * 1024,        // 5 MiB
	text: 1 * 1024 * 1024,        // 1 MiB
	binary: 10 * 1024 * 1024      // 10 MiB
}

const DEFAULT_MAX_REDIRECTS = 5

// Private to guardedRequest: a reused socket skips the lookup, so these pools must only
// ever hold connections that guardedLookup approved. `timeout` closes idle ones.
const guardedAgents = {
	http: new http.Agent({ keepAlive: true, timeout: 4000 }),
	https: new https.Agent({ keepAlive: true, timeout: 4000 })
}

// Statuses a Response must carry without a body.
const NULL_BODY_STATUSES = new Set([204, 205, 304])

// Set `validateUrls` whenever a third party chooses the URL. Each hop is then checked
// and sent through `guardedRequest`, which only connects to public addresses.
// `request` exists so tests can replace that transport.
export function createFetch({ baseUrl, headers, ratelimit, timeout = 45, maxBytes, validateUrls = false, request = guardedRequest } = {}){
	let limiter = ratelimit
		? new RateLimiter({
			tokensPerInterval: ratelimit,
			interval: 'minute'
		})
		: null

	let limits = { ...DEFAULT_MAX_BYTES, ...maxBytes }

	return async (url = '', options = {}) => {
		if(limiter)
			await limiter.removeTokens(1)

		let controller = new AbortController()
		let timeoutTimer = setTimeout(() => controller.abort(), timeout * 1000)
		let sanitizedUrl = sanitize(baseUrl ? `${baseUrl}/${url}` : url)
		let res

		try{
			res = await fetchWithSafeRedirects({
				url: sanitizedUrl,
				signal: controller.signal,
				headers: {
					'user-agent': 'Beacon (XRP Ledger metadata indexer)',
					...headers,
					...options.headers
				},
				send: validateUrls ? checked(request) : fetch,
				maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
				redirect: options.redirect
			})
		}finally{
			clearTimeout(timeoutTimer)
		}

		if(options.raw)
			return res

		let contentType = res.headers.get('content-type') || ''
		let data = null

		try{
			if(contentType.includes('application/json')){
				data = await readJSONBounded(res, limits.json)
			}else if(/(image\/|video\/|application\/octet-stream)/.test(contentType)){
				data = await readBytesBounded(res, limits.binary)
			}else{
				data = await readTextBounded(res, limits.text)
			}
		}catch(error){
			if(error?.name === 'ResponseTooLarge')
				throw error
			// Don't swallow body-read failures silently — return null but attach the cause
			// so callers can decide whether to log/retry/skip.
			data = null
			res.bodyError = error
		}

		return {
			status: res.status,
			headers: res.headers,
			data
		}
	}
}

async function fetchWithSafeRedirects({ url, signal, headers, send, maxRedirects, redirect }){
	if(redirect === 'follow' || redirect === undefined){
		let current = url
		for(let i=0; i<=maxRedirects; i++){
			let res = await send(current, {
				signal,
				headers,
				redirect: 'manual'
			})

			if(res.status >= 300 && res.status < 400 && res.headers.get('location')){
				// Unread bodies keep their socket open.
				await res.body?.cancel().catch(() => {})
				current = new URL(res.headers.get('location'), current).toString()
				continue
			}

			return res
		}
		throw new Error(`exceeded ${maxRedirects} redirects`)
	}

	return await send(url, { signal, headers, redirect: redirect || 'manual' })
}

// Refuse textually unsafe URLs (including IP literals, which never reach a DNS lookup)
// before anything is sent.
function checked(request){
	return async (url, options) => {
		if(!validateURL(url))
			throw new Error(`refused to fetch unsafe URL: ${url}`)

		return await request(url, options)
	}
}

// One GET answered as a fetch `Response`, never following a redirect. Global fetch()
// does its own DNS lookup that cannot be hooked without adding undici as a dependency,
// so this uses node's http client, whose `lookup` decides what the socket connects to.
// `lookup` is a parameter so tests can reach a loopback server.
export function guardedRequest(url, { headers, signal, lookup = guardedLookup } = {}){
	return new Promise((resolve, reject) => {
		let secure = new URL(url).protocol === 'https:'
		let req = (secure ? https : http).get(
			url,
			{
				headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br', ...headers },
				signal,
				lookup,
				agent: secure ? guardedAgents.https : guardedAgents.http
			},
			incoming => {
				// Anything thrown in this callback would be an uncaught exception, and the
				// remote server controls the status line and headers.
				try{
					resolve(toResponse(incoming))
				}catch(error){
					incoming.destroy()
					reject(error)
				}
			}
		)

		req.on('error', reject)
		// E.g. a 101 upgrade reply: closes with neither a response nor an error.
		req.on('close', () => reject(new Error(`connection closed without a response: ${url}`)))
	})
}

function toResponse(incoming){
	let headers = new Headers()

	for(let i=0; i<incoming.rawHeaders.length; i+=2)
		headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])

	if(NULL_BODY_STATUSES.has(incoming.statusCode)){
		incoming.resume()
		return new Response(null, { status: incoming.statusCode, headers })
	}

	return new Response(
		Readable.toWeb(decompress(incoming, headers.get('content-encoding'))),
		{ status: incoming.statusCode, headers }
	)
}

function decompress(incoming, encoding){
	let decoder = {
		'gzip': zlib.createGunzip,
		'x-gzip': zlib.createGunzip,
		'deflate': zlib.createInflate,
		'br': zlib.createBrotliDecompress
	}[encoding?.trim().toLowerCase()]

	// Errors surface to whoever reads the returned stream.
	return decoder
		? pipeline(incoming, decoder(), () => {})
		: incoming
}

function tooLarge(){
	let err = new Error('response too large')
	err.name = 'ResponseTooLarge'
	return err
}

async function readBytesBounded(res, maxBytes){
	let contentLength = parseInt(res.headers.get('content-length') || '0', 10)
	if(contentLength > maxBytes)
		throw tooLarge()

	let reader = res.body.getReader()
	let chunks = []
	let received = 0

	while(true){
		let { done, value } = await reader.read()
		if(done) break
		received += value.byteLength
		if(received > maxBytes){
			try{ await reader.cancel() }catch{}
			throw tooLarge()
		}
		chunks.push(value)
	}

	return Buffer.concat(chunks.map(c => Buffer.from(c)))
}

async function readTextBounded(res, maxBytes){
	let buf = await readBytesBounded(res, maxBytes)
	return buf.toString('utf8')
}

async function readJSONBounded(res, maxBytes){
	let text = await readTextBounded(res, maxBytes)
	return text ? JSON.parse(text) : null
}

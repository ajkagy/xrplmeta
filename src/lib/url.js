// URL sanitization + SSRF-safe destination checks.
//
// `validate` inspects the URL text. It returns true iff:
//   - the protocol is http: or https:, on port 80 or 443
//   - the hostname is not a loopback, link-local, private, broadcast, or reserved IP
//   - the hostname is not localhost or a .local mDNS name
//
// `guardedLookup` covers what the text cannot show: where a hostname resolves to.

import dns from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

// `URL` drops a scheme's default port, so this also covers https://host:443.
const ALLOWED_PORTS = new Set(['', '80', '443'])

const NOT_PUBLIC = new BlockList()

for(let [address, prefix] of [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],      // CGNAT (RFC 6598)
	['127.0.0.0', 8],        // loopback
	['169.254.0.0', 16],     // link-local (cloud metadata!)
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],       // documentation
	['192.88.99.0', 24],     // 6to4 relay
	['192.168.0.0', 16],
	['198.18.0.0', 15],      // benchmarking
	['198.51.100.0', 24],    // documentation
	['203.0.113.0', 24],     // documentation
	['224.0.0.0', 3]         // multicast + reserved
])
	NOT_PUBLIC.addSubnet(address, prefix, 'ipv4')

// IPv4-mapped ::ffff:0:0/96 must NOT be listed here: BlockList matches IPv4 addresses
// against it, so it would refuse all of IPv4. isPublicAddress handles that form.
for(let [address, prefix] of [
	['::', 96],              // ::, ::1 and IPv4-compatible ::a.b.c.d
	['::ffff:0:0:0', 96],    // IPv4-translated
	['64:ff9b::', 96],       // NAT64 (embeds IPv4 dest)
	['64:ff9b:1::', 48],     // local-use NAT64
	['100::', 64],           // discard
	['2001::', 23],          // Teredo and other special-purpose
	['2001:db8::', 32],      // documentation
	['2002::', 16],          // 6to4 (embeds IPv4 dest)
	['fc00::', 7],           // unique local
	['fe80::', 10],          // link-local
	['fec0::', 10],          // site-local
	['ff00::', 8]            // multicast
])
	NOT_PUBLIC.addSubnet(address, prefix, 'ipv6')

export function sanitize(url){
	if(typeof url !== 'string')
		return url
	if(url.length < 8)
		return url
	return url.slice(0, 8) + url.slice(8)
		.replace(/\/\//g, '/')
		.replace(/\/\.$/, '')
		.replace(/\/$/, '')
		.replace(/\?$/, '')
}

export function validate(url){
	let parsed
	try{
		parsed = new URL(url)
	}catch{
		return false
	}

	if(parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
		return false

	// Any other port is how an attacker-supplied URL finds an unpublished listener.
	if(!ALLOWED_PORTS.has(parsed.port))
		return false

	let hostname = stripBrackets(parsed.hostname.toLowerCase())

	if(hostname === ''
		|| hostname === 'localhost'
		|| hostname.endsWith('.local')
		|| hostname.endsWith('.localhost')
		|| hostname.endsWith('.internal'))
		return false

	if(isIP(hostname))
		return isPublicAddress(hostname)

	return true
}

// True only for a public unicast address that is not one of this machine's own.
// Anything that is not an IP address is not public.
export function isPublicAddress(address){
	let bare = stripBrackets(address).split('%')[0]
	let family = isIP(bare)

	if(family === 4)
		return !NOT_PUBLIC.check(bare, 'ipv4') && !isOwnAddress(bare)

	if(family === 6){
		// The URL parser yields one canonical spelling, so 0:0:0:0:0:ffff:7f00:1 is
		// recognised as ::ffff:7f00:1.
		let canonical = stripBrackets(new URL(`http://[${bare}]/`).hostname)

		// IPv4-mapped: legitimate use is rare and it is a known way around IPv4 filters.
		if(canonical.startsWith('::ffff:'))
			return false

		return !NOT_PUBLIC.check(canonical, 'ipv6') && !isOwnAddress(canonical)
	}

	return false
}

// A socket `lookup` that refuses a hostname unless EVERY address it resolves to is
// public. It runs as part of connecting, and the socket uses the addresses returned
// here, so there is no second DNS answer that could differ from the checked one
// (DNS rebinding).
export function guardedLookup(hostname, options, callback){
	dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
		if(error)
			return callback(error)

		let blocked = addresses.find(({ address }) => !isPublicAddress(address))

		if(blocked || addresses.length === 0)
			return callback(
				new Error(`refused to connect to ${hostname}: resolves to ${blocked?.address ?? 'no address'}, which is not public`)
			)

		if(options.all)
			callback(null, addresses)
		else
			callback(null, addresses[0].address, addresses[0].family)
	})
}

function stripBrackets(host){
	return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function isOwnAddress(address){
	let interfaces
	try{
		interfaces = networkInterfaces()
	}catch{
		// Unreadable inside some sandboxes (e.g. systemd RestrictAddressFamilies).
		return false
	}

	return Object.values(interfaces)
		.flat()
		.some(entry => entry.address.split('%')[0] === address)
}

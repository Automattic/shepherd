// A host's `proxy` in config.json: the URL of a proxy for the `gh` calls to that host.

/** The proxy schemes that gh takes in HTTPS_PROXY (gh is a Go program; these are the schemes of Go's net/http). */
const SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function parse(value: unknown): URL | null {
	if (typeof value !== 'string') return null;
	try {
		const url = new URL(value);
		return SCHEMES.has(url.protocol) && url.hostname ? url : null;
	} catch {
		return null;
	}
}

/** True for a proxy URL that gh can use, such as `socks5://127.0.0.1:8080`. */
export const isProxyUrl = (value: unknown): boolean => parse(value) !== null;

/**
 * The proxy URL to give gh. In a container, a loopback address is the container, not the computer that runs the proxy.
 * When `loopback` is set (the Docker image sets SHEPHERD_PROXY_LOOPBACK to `host.docker.internal`), it replaces a
 * loopback host in the URL, so one config.json works on that computer and in a container on it.
 */
export function proxyUrl(proxy: string, loopback?: string): string {
	const url = parse(proxy);
	if (!url || !loopback || !LOOPBACK.has(url.hostname.toLowerCase())) return proxy;
	url.hostname = loopback;
	return url.href;
}

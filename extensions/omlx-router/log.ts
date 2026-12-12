/** Debug output (OMLX_ROUTER_DEBUG=1) and warnings, both written to stderr with the [omlx-router] prefix. */
export function debug(event: string, detail: Record<string, unknown>): void {
	if (process.env.OMLX_ROUTER_DEBUG) console.error(`[omlx-router] ${event} ${JSON.stringify(detail)}`);
}

export function warn(message: string): void {
	console.error(`[omlx-router] ${message}`);
}

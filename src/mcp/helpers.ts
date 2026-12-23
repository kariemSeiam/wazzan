export type McpTextContent = {
	content: Array<{ type: 'text'; text: string }>
	isError?: boolean
}

/** Wrap a value in the MCP text-content envelope (strings pass through). */
export function text(data: unknown): McpTextContent {
	const body = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
	return { content: [{ type: 'text' as const, text: body }] }
}

/** Surface an exception as an MCP error response. */
export function fail(err: unknown): McpTextContent {
	const payload = {
		status: 'error' as const,
		error: err instanceof Error ? err.message : String(err),
	}
	return {
		content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
		isError: true,
	}
}

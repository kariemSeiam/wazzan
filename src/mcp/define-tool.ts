import type { z, ZodRawShape } from 'zod'
import type { McpTextContent } from './helpers'

/**
 * Declarative tool definition. Captures everything `McpServer.registerTool`
 * needs plus mutation/destructive flags so the server-level write-lock can
 * decide whether to expose the tool.
 *
 * - `mutation`: true → the tool changes upstream state. Hidden when writes are off.
 * - `destructive`: true → upstream state cannot be recovered; surfaces `destructiveHint`.
 * - `idempotent`: true → repeated calls produce the same result; surfaces `idempotentHint`.
 */
export type ToolDef<S extends ZodRawShape | undefined = ZodRawShape | undefined> = {
	name: string
	description: string
	schema?: S
	mutation?: boolean
	destructive?: boolean
	idempotent?: boolean
	handler: (args: S extends ZodRawShape ? z.infer<z.ZodObject<S>> : Record<string, never>) => Promise<McpTextContent>
}

export function defineTool<S extends ZodRawShape | undefined>(def: ToolDef<S>): ToolDef<S> {
	return def
}

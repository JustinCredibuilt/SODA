import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SodaError, hasRole, type Caller } from "@soda/core";
import type { Operation, SodaService } from "@soda/service";

export const toolName = (op: Operation) => op.name.replace(".", "_");

/** JSON Schema for an operation's input (output types: numbers are numbers, booleans booleans). */
export function inputJsonSchema(op: Operation): Record<string, unknown> {
  const s = z.toJSONSchema(op.input, { io: "output", unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  // Fields with defaults are optional for callers.
  if (Array.isArray(s.required) && s.properties) {
    const props = s.properties as Record<string, { default?: unknown }>;
    s.required = (s.required as string[]).filter((k) => props[k]?.default === undefined);
  }
  return s;
}

/**
 * An MCP server exposing every SODA operation the caller is allowed to use as a tool.
 * Same operations, validation and auditing as the HTTP API and CLI.
 */
export function createMcpServer(service: SodaService, caller: Caller): Server {
  const server = new Server(
    { name: "soda", version: "0.1.0", title: "SODA — SharePoint & OneDrive Assessment" },
    {
      capabilities: { tools: {} },
      instructions:
        "SODA answers questions about SharePoint and OneDrive storage and permissions from the latest scan snapshot. " +
        "Start with status_get or overview_get. Keys (siteKey, itemKey, principalKey, driveKey) come from list/search tools. " +
        "List tools return {items, nextCursor}; pass nextCursor back as cursor for the next page. Sizes are bytes.",
    },
  );
  const ops = () => service.list().filter((o) => hasRole(caller, o.role));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ops().map((o) => ({
      name: toolName(o),
      title: o.summary,
      description: [o.summary, o.description].filter(Boolean).join("\n\n"),
      inputSchema: inputJsonSchema(o) as { type: "object"; properties?: Record<string, unknown> },
      annotations: { readOnlyHint: o.kind === "read", destructiveHint: false, idempotentHint: o.kind === "read", openWorldHint: false },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const op = ops().find((o) => toolName(o) === req.params.name);
    if (!op) return { isError: true, content: [{ type: "text" as const, text: `Unknown tool ${req.params.name}` }] };
    try {
      const result = await service.invoke(op.name, req.params.arguments ?? {}, caller);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: (result && typeof result === "object" && !Array.isArray(result) ? result : { result }) as Record<string, unknown>,
      };
    } catch (e) {
      const msg = e instanceof SodaError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text" as const, text: msg }] };
    }
  });
  return server;
}

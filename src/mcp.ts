/**
 * A minimal MCP server over Streamable HTTP (stateless, JSON responses).
 * Supports: initialize, ping, tools/list, tools/call, and notifications.
 * Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 */
import { objectSchema, parseObject, type Infer, type Shape } from "./schema";

const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };


interface ToolConfig<S extends Shape> {
  title?: string;
  description: string;
  inputSchema?: S;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface Tool {
  def: { name: string; title?: string; description: string; inputSchema: unknown; annotations?: object };
  shape: Shape;
  run: (args: any) => Promise<ToolResult>;
}

type RpcId = string | number | null;
interface RpcRequest {
  jsonrpc: "2.0";
  id?: RpcId;
  method: string;
  params?: any;
}

export class McpServer {
  private tools = new Map<string, Tool>();

  constructor(private info: { name: string; version: string }) {}

  registerTool<S extends Shape = {}>(
    name: string,
    config: ToolConfig<S>,
    run: (args: Infer<S>) => Promise<ToolResult>,
  ) {
    const shape = config.inputSchema ?? ({} as S);
    const inputSchema = objectSchema(shape);
    this.tools.set(name, {
      def: { name, title: config.title, description: config.description, inputSchema, annotations: config.annotations },
      shape,
      run: run as Tool["run"],
    });
  }

  /**
   * Register a read-only tool that runs an existing confirm-gated tool with
   * confirm=false. Clients that ask before every non-read-only call (Gemini)
   * then show previews without a prompt.
   */
  registerPreview(name: string, of: string, config: { title: string; description: string }) {
    const base = this.tools.get(of);
    if (!base) throw new Error(`No tool ${of}`);
    const { confirm: _, ...shape } = base.shape;
    this.tools.set(name, {
      def: {
        name,
        ...config,
        inputSchema: objectSchema(shape),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      shape,
      run: (args) => base.run({ ...args, confirm: false }),
    });
  }

  private async dispatch(msg: RpcRequest): Promise<object | undefined> {
    const isNotification = msg.id === undefined;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
    if (isNotification) return undefined;

    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.info,
          instructions:
            "Guest parking for one resident. Booking, cancelling and sending tools return a preview unless confirm=true (preview_booking and preview_cancel give the same preview as read-only tools): " +
            "always show the preview to the user and get a clear yes before calling again with confirm=true.",
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: [...this.tools.values()].map((t) => t.def) });
      case "tools/call": {
        const tool = this.tools.get(msg.params?.name);
        if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
        let args;
        try {
          args = parseObject(tool.shape, msg.params?.arguments);
        } catch (e) {
          return reply({ content: [{ type: "text", text: "Invalid arguments: " + (e as Error).message }], isError: true });
        }
        try {
          return reply(await tool.run(args));
        } catch (e) {
          return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  /** Handle one HTTP request on the MCP endpoint. */
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      // Stateless server: no server-initiated stream, no sessions to delete.
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
    }
    const batch = Array.isArray(body);
    const msgs = (batch ? body : [body]) as RpcRequest[];
    const out = (await Promise.all(msgs.map((m) => this.dispatch(m)))).filter(Boolean);
    if (!out.length) return new Response(null, { status: 202 });
    return Response.json(batch ? out : out[0]);
  }
}

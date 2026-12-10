import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { authHandler, type Env, type Props } from "./auth";
import { McpServer } from "./mcp";
import { registerTools, Session } from "./tools";
import { handleApi } from "./web";

/** MCP endpoint. The OAuth provider has already checked the bearer token and set ctx.props. */
const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: Props }) {
    const server = new McpServer({ name: "somont-guest-parking", version: "0.2.0" });
    registerTools(server, new Session(env, ctx.props?.userId));
    return server.fetch(request);
  },
};

let provider: OAuthProvider<Env> | undefined;

const makeProvider = (env: Env) =>
  new OAuthProvider<Env>({
    resourceMetadata: { resource: env.PUBLIC_URL.replace(/\/$/, "") + "/mcp", resource_name: "Guest Parking MCP" },
    apiRoute: "/mcp",
    apiHandler: mcpHandler as any,
    defaultHandler: authHandler as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    accessTokenTTL: 60 * 60,
    // Explicit undefined = refresh tokens never expire (library default is 30 days).
    // Users sign in once; only removing the server from their client ends it.
    refreshTokenTTL: undefined,
  });

export default {
  fetch(request, env, ctx) {
    // Web app API (cookie sessions). The app's static files are served from public/.
    if (new URL(request.url).pathname.startsWith("/api/")) return handleApi(request, env);
    provider ??= makeProvider(env);
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

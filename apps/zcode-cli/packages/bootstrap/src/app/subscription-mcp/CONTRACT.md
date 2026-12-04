# Standalone subscription MCP

The process provider registry and existing runtime-header port own account identity and credentials. This adapter
adds credential-free built-in defaults for the three documented Z.ai HTTP services and decorates their requests.
It never persists secrets, starts a local server, adds a credential cache, follows redirects, or changes GUI ownership.
User overrides and disabled settings win through existing MCP configuration precedence. Explicit auth is preserved.
Each request checks current entitlement and borrows the account resolver; one scoped 401 refresh is allowed. No MCP
OAuth flow is started for these managed endpoints. Cancellation and the existing proxy/CA transport remain in force.

# Whimwren Connect

The public domain is `whimwren.com`. Generated installation links use the
`https://whimwren.com` route, which is also the only upstream as of 489152fa B8.
The upstream OAuth identity never follows the public display name.

Repository source for the `whimwren-connect` Worker (predecessor `clued-connect`). `captured-source.json` records the production source version and hashes captured from the predecessor (its `source` section is history and stays unchanged) and the current candidate's revision and module hash; the Worker keeps its KV namespace and protocol IDs.

The candidate uses Whimwren branding and generates public links at `https://whimwren.com/connect`. New requests pin their server-configured `upstream_origin` and `upstream_resource`; `WHIMWREN_UPSTREAM_ORIGIN` defaults to `https://whimwren.com`, the only trusted upstream. 489152fa B8 retired the two legacy issuers (no longer routed or issuers, see `apps/whimwren-cloud/worker/oauth-origin.mjs`): a configuration or a stored record that names one fails closed before anything is forwarded. A request record written before the upstream fields existed has no pinned audience and uses `https://whimwren.com`. Configuration changes do not move an issued request's audience. Unknown, partial or inconsistent stored targets fail closed.

MCP, request-specific contract/Skill, health checks and rebind use that same pinned upstream. Newly issued proxy URLs use the typed `/connect/mcp/whimwren` path, so deleting an expired installation record cannot move an authorized connection to another audience. The retired typed paths `/connect/mcp/legacy` and `/connect/mcp/kooyumi` answer 404. A present record must match its challenge and typed path. Historical untyped `/connect/mcp` URLs with complete syntactically valid selectors and no remaining record use `https://whimwren.com`, independent of configuration. Forwarding without a record never recreates installation evidence or signs READY; OAuth remains mandatory at the real upstream.

Untyped `/connect/mcp` and `/connect/api/smoke` without selectors use the configured stable upstream. Partial or malformed selectors are rejected. Smoke with missing installation state remains 404. No KV retention extension or bulk migration is required.

Run the offline checks from this directory:

```text
node --check worker.mjs
node --test tests/connect-migration.test.mjs tests/release.test.mjs
```

The tests intercept all network and storage operations. They do not establish a live MCP connection, account authorization or production READY.

The main-only, Owner-only `whimwren-cloud-production-release` workflow includes an explicit Connect target. It runs the offline tests, builds one module carrying the exact release commit and publishes it only after the same commit's Owner Grant and main application verification pass. Postflight checks the Whimwren Connect page, existing issuer/resource metadata, actual upstream, contract hash, revision and compiled commit. It makes no request to any retired domain. Build and postflight evidence are retained with the release; committing the source alone does not deploy Connect.

Postflight verifies two contract byte boundaries independently: the new-origin bootstrap must advertise the repository contract's version and SHA-256, and the served document must begin with that exact contract. Connect's smoke hash must then match a separately fetched complete `/whimwren-agent.md` response, including its origin-specific service information. Evidence records both `contract_sha256` and `served_contract_sha256`; neither hash substitutes for the other.

The `https://whimwren.com` MCP/OAuth issuer must remain correctly provisioned for these checks to pass. A passed release health check does not establish any user's authenticated MCP acceptance. Only a matching protected-call response with valid structured success can add connection evidence; MCP tool errors and rejected business results cannot sign READY.

Wire names (489152fa B8). The built module carries `WHIMWREN_RELEASE_COMMIT` and the build manifest contract is `whimwren.connect-release-build/1`. `worker.mjs` keeps the wire names in one table at the top, and only the current names are sent:

- Ready receipts use the `whimwren_connect_rcpt_` prefix; receipts issued earlier keep their stored value.
- Proxy responses send `x-whimwren-connect-proxy` only.
- Inbound `x-whimwren-host` and `x-whimwren-activation` are read first; the old `x-clued-host` and `x-clued-activation` spellings are still accepted, because a host may keep an MCP configuration written earlier. Two spellings carrying different values are refused like an absent header. The WorkBuddy profile issues only the `x-whimwren-*` names.
- Plugin download headers are `x-whimwren-plugin-sha256` and `x-whimwren-skill-source-sha256`.
- Manifest fields and values use `whimwren_` names (`whimwren_installation_contract`, `whimwren_skills`, `whimwren_server_evidence`, …); the rebind evidence names the tool `whimwren_connect_activate`.
- The Connect page stores `whimwren-theme` and `whimwren-host`, reading an old `clued-*` key once as the fallback and moving it.

The Claude plugin package carries the new identity too: plugin `name` `whimwren` (version 0.1.7), `mcpServers.whimwren`, `skills/whimwren/SKILL.md` and `whimwren-carrier.json` with `whimwren_skills_source*`. A package downloaded before keeps its old names on the host that installed it; no client downloaded one in the 30 days before the change. The rebind upstream path is `/.well-known/whimwren-connect-activation/`; whimwren-cloud does not serve that path yet, as it did not serve the old one.

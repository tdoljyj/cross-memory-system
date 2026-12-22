# Whimwren Connect

The public domain is `whimwren.com`. This
candidate changes display branding only: generated installation links now use the
`https://whimwren.com` route, which is also the configured default upstream as of
ffef528b B6 PR-6b. The upstream OAuth identity never follows the public display name.

Repository source for the existing `clued-connect` Worker. `captured-source.json` records its production source version and hashes; the migration candidate keeps the Worker name, KV namespace, service binding and protocol IDs.

The candidate uses Whimwren branding and generates public links at `https://whimwren.com/connect`. New requests pin their server-configured `upstream_origin` and `upstream_resource`; `WHIMWREN_UPSTREAM_ORIGIN` defaults to `https://whimwren.com`, the only current entry point; until rename batch B8-I removes them, it also still accepts the legacy issuers `https://kooyumi.pixelgrav.com` (the previous default) and `https://clued.pixelgrav.com`, which keep serving their own typed paths. Requests created before these fields existed retain the old MCP audience, including after the installation window expires. Configuration changes do not move an issued request's audience. Unknown, partial or inconsistent stored targets fail closed. The old-domain Connect routes (`kooyomi.com`, `kooyumi.pixelgrav.com`, `clued.pixelgrav.com`) remain configured until B8-I retires them.

MCP, request-specific contract/Skill, health checks and rebind use that same pinned upstream. Newly issued proxy URLs use the closed-set `/connect/mcp/whimwren`, `/connect/mcp/kooyumi` or `/connect/mcp/legacy` path, so deleting an expired installation record cannot move an authorized connection to another audience. A present record must match its challenge and typed path. Historical untyped `/connect/mcp` URLs with complete syntactically valid selectors and no remaining record retain the legacy upstream. Forwarding without a record never recreates installation evidence or signs READY; OAuth remains mandatory at the real upstream.

Untyped `/connect/mcp` and `/connect/api/smoke` without selectors use the configured stable upstream. Partial or malformed selectors are rejected. Smoke with missing installation state remains 404. No KV retention extension or bulk migration is required. Canonical public installation links remain on Whimwren, while OAuth challenges retain their actual upstream issuer. Existing old-audience sessions must be migrated before the old issuer/domain can be retired.

Run the offline checks from this directory:

```text
node --check worker.mjs
node --test tests/connect-migration.test.mjs tests/release.test.mjs
```

The tests intercept all network and storage operations. They do not establish a live MCP connection, account authorization or production READY.

The main-only, Owner-only `whimwren-cloud-production-release` workflow includes an explicit Connect target. It runs the offline tests, builds one module carrying the exact release commit and publishes it only after the same commit's Owner Grant and main application verification pass. Postflight checks the Whimwren Connect page, existing issuer/resource metadata, actual upstream, contract hash, revision and compiled commit. It makes no request to the legacy domain, so later retirement of legacy DNS does not block a new release. Existing legacy routes and sessions still require separate migration acceptance before retirement. Build and postflight evidence are retained with the release; committing the source alone does not deploy Connect.

Postflight verifies two contract byte boundaries independently: the new-origin bootstrap must advertise the repository contract's version and SHA-256, and the served document must begin with that exact contract. Connect's smoke hash must then match a separately fetched complete `/whimwren-agent.md` response, including its origin-specific service information. Evidence records both `contract_sha256` and `served_contract_sha256`; neither hash substitutes for the other.

The existing `https://whimwren.com` MCP/OAuth issuer must remain correctly provisioned for these checks to pass; the legacy `https://kooyumi.pixelgrav.com` issuer keeps its own typed path and stays provisioned until B8-I removes it. Postflight checks the public `https://whimwren.com/connect` page and this pinned upstream. A passed release health check does not establish any user's authenticated MCP acceptance. Only a matching protected-call response with valid structured success can add connection evidence; MCP tool errors and rejected business results cannot sign READY. Old-audience sessions must still be migrated before retiring the old domain.

Release-build identifiers use the Whimwren names and keep the previous connect wire names until B8. The built module carries `WHIMWREN_RELEASE_COMMIT` and the build manifest contract is `whimwren.connect-release-build/1`. New Ready receipts use the `whimwren_connect_rcpt_` prefix; previously issued `clued_connect_rcpt_` receipts stay readable. Proxy responses send both `x-whimwren-connect-proxy` and the legacy `x-clued-connect-proxy`. Inbound `x-whimwren-host` and `x-whimwren-activation` behave exactly like the legacy `x-clued-host` and `x-clued-activation`, and forwarded requests carry both pairs. `worker.mjs` keeps these names in one table at the top; B8 removes the legacy entries there.

# Release issuer step

Framework revision 43. The production release workflow (`.github/workflows/whimwren-cloud-production-release.yml`, step "Ensure OAuth issuers exist", in the existing `deploy` and `release` modes, before the first deploy) provisions the OAuth issuers that `wrangler.production.jsonc` declares. It adds no mode, input, workflow file or secret name; it uses the deploy token and the migration database login that the release already holds. Code: `scripts/issuer-provision.mjs`; the issuer table (`ISSUERS`, looked up by resource) is in `scripts/alt-issuer-provision.mjs`.

An issuer is declared when its origin variable (`WHIMWREN_ALT_OAUTH_ORIGIN`, later `WHIMWREN_COM_OAUTH_ORIGIN`) is in `vars`. For each one, everything is read first and nothing is written unless something is missing:

1. KV: the namespace id written in `kv_namespaces` must exist (`wrangler kv namespace list`). The id lives in the repository file, so a missing namespace fails the release with its binding and id; the step never edits the file. A declared binding with no id fails too.
2. Worker secret: `wrangler secret list`. Present secrets are never overwritten or rotated.
3. Database: only the verifier is stored, `cv2:` + sha256(`whimwren.credential-verifier.v2:` + sha256hex(secret)), the same algorithm as `alt-issuer-provision.mjs`.

All present: the log says `签发步骤：无缺项` and nothing is written. A missing secret with no active verifier in the database creates the pair in this order: stage the verifier in the database (inactive; registers the resource if needed) -> `wrangler secret put` with the value on stdin -> activate the staged generation (three attempts). The value is generated in the job with the system CSPRNG, masked with `::add-mask::`, and exists only in that process. A crash before the put leaves one inactive staged row, which the next run retires before staging a fresh one. `release` mode only reads: a missing secret stops it (use `deploy`).

States the step will not repair and reports with instructions, because the secret value cannot be recovered and nothing is rotated automatically:

- secret in Cloudflare, no active verifier in the database (`secret_without_verifier`): the operator deletes the unused secret and reruns the release.
- active verifier in the database, secret missing (`verifier_without_secret`): the operator retires the active generation and reruns.
- secret written but activation failed (`activate_failed`): the operator activates the staged generation with `issuer_credential_activate_v1`.

The whimwren.com row of `ISSUERS` reserves the slot names `WHIMWREN_COM_OAUTH_ORIGIN`, `WHIMWREN_COM_OAUTH_KV`, `WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN`; the step does nothing for it until wrangler declares the origin. The offline path in `alt-issuer-provision.md` stays available for the row of the retired alternate origin.

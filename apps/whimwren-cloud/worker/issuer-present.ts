import type { ContinuityEnv } from "./continuity";
import { databaseGatewayToken, resolveSupabaseConfig } from "./database-gateway";

// Temporary, until the database stops accepting cv1 (see 20261231050000_whimwren_issuer_present_v1.sql): the stored
// form of an issuer credential is renewed when its proof is presented, and nothing else presents these two for days.
export type IssuerPresentEnv = ContinuityEnv & { WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN?: string };

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** The work to keep alive, or undefined when this deployment has no issuer to present. */
export function presentIssuers(env: IssuerPresentEnv): Promise<unknown> | undefined {
  const token = databaseGatewayToken(env);
  const issuers = Object.entries({
    authorization: env.WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN,
    storage: env.WHIMWREN_STORAGE_CONNECTOR_ISSUER,
  }).filter((entry): entry is [string, string] => Boolean(entry[1]));
  if (!token || !issuers.length) return undefined;
  const { url, key } = resolveSupabaseConfig(env);
  return Promise.all(issuers.map(async ([kind, secret]) => {
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/rest/v1/rpc/whimwren_issuer_present_v1`, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { apikey: key, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ p_issuer_hash: await sha256(secret), p_kind: kind }),
      });
      await response.body?.cancel();
      if (!response.ok) console.warn(JSON.stringify({ event: "issuer_present_refused", kind, status: response.status }));
    } catch {
      console.warn(JSON.stringify({ event: "issuer_present_unavailable", kind }));
    }
  }));
}

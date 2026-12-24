export interface OAuthOriginEnv {
  // The selected issuer, filled by selectOAuthOrigin from a slot only (489152fa B8-I).
  WHIMWREN_OAUTH_ORIGIN?: string;
  WHIMWREN_AUTHORIZATION_ISSUER_TOKEN?: string;
  OAUTH_KV?: KVNamespace;
  // 489152fa B6 PR-6a / B8-I: the whimwren.com slot, the only issuer.
  WHIMWREN_COM_OAUTH_ORIGIN?: string;
  WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN?: string;
  WHIMWREN_COM_OAUTH_KV?: KVNamespace;
}

export interface IssuerSlot {
  readonly key: "com";
  readonly origin: keyof OAuthOriginEnv & string;
  readonly token: keyof OAuthOriginEnv & string;
  readonly kv: keyof OAuthOriginEnv & string;
  readonly reviewedOrigin: string;
  readonly productionKvBinding: boolean;
  // 489152fa B8-I step 1: the slot whose origin the web aliases and the storage fallback use.
  readonly canonical: boolean;
}

export const ISSUER_SLOTS: readonly IssuerSlot[];

export const SELECTED_ISSUER: {
  readonly origin: "WHIMWREN_OAUTH_ORIGIN";
  readonly token: "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN";
  readonly kv: "OAUTH_KV";
};

export class OAuthOriginConfigurationError extends Error {
  readonly code: "whimwren_oauth_configuration_invalid";
  constructor();
}

type SelectedOAuthEnv<T extends OAuthOriginEnv> =
  Omit<T, "WHIMWREN_OAUTH_ORIGIN" | "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN" | "OAUTH_KV"> &
  Pick<OAuthOriginEnv, "WHIMWREN_OAUTH_ORIGIN" | "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN" | "OAUTH_KV">;

export function selectOAuthOrigin<T extends OAuthOriginEnv>(request: Request, env: T): SelectedOAuthEnv<T>;

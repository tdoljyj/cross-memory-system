export interface OAuthOriginEnv {
  WHIMWREN_OAUTH_ORIGIN?: string;
  WHIMWREN_AUTHORIZATION_ISSUER_TOKEN?: string;
  OAUTH_KV?: KVNamespace;
  WHIMWREN_ALT_OAUTH_ORIGIN?: string;
  WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN?: string;
  WHIMWREN_ALT_OAUTH_KV?: KVNamespace;
}

export class OAuthOriginConfigurationError extends Error {
  readonly code: "kooyumi_oauth_configuration_invalid";
  constructor();
}

type SelectedOAuthEnv<T extends OAuthOriginEnv> =
  Omit<T, "WHIMWREN_OAUTH_ORIGIN" | "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN" | "OAUTH_KV"> &
  Pick<OAuthOriginEnv, "WHIMWREN_OAUTH_ORIGIN" | "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN" | "OAUTH_KV">;

export function selectOAuthOrigin<T extends OAuthOriginEnv>(request: Request, env: T): SelectedOAuthEnv<T>;

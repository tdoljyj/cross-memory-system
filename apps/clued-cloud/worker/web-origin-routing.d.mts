export function routeWebOrigin(
  request: Request,
  env: { WHIMWREN_OAUTH_ORIGIN?: string; WHIMWREN_COM_OAUTH_ORIGIN?: string; WHIMWREN_WEB_ORIGINS?: string },
  nativeHandler: (request: Request) => Promise<Response>,
): Promise<Response | null>;

export function routeStorageOrigin(
  request: Request,
  env: {
    WHIMWREN_COM_OAUTH_ORIGIN?: string;
    WHIMWREN_WEB_ORIGINS?: string;
    WHIMWREN_STORAGE_GOOGLE_REDIRECT_URI?: string;
  },
): Response | null;

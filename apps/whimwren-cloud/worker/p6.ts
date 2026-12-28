export const P6_CONTRACT = "whimwren.p6.shadow-canary-publish-rollback.v4";
export const P6_RELEASE_PROFILE = "fast-15m-1000-candidate-reads.v2";
export const P6_LATENCY_MEASUREMENT_CONTRACT = "whimwren.p6.latency.sequential-mirrored-ab-ba-robust.v2";

export const P6_LATENCY_POLICY = Object.freeze({
  minimum_paired_samples_per_endpoint: 20,
  hard_gate_metrics: [
    "paired_median_delta_ms",
    "paired_p80_delta_ms",
    "paired_median_ratio",
    "paired_p80_ratio",
  ],
  advisory_only_metrics: ["p95_ratio", "p99_ratio"],
  stop_thresholds: {
    paired_median_delta_ms: 5,
    paired_p80_delta_ms: 15,
    paired_median_ratio: 1.1,
    paired_p80_ratio: 1.2,
  },
  severe_thresholds: {
    paired_median_delta_ms: 50,
    paired_p80_delta_ms: 100,
    paired_median_ratio: 1.25,
    paired_p80_ratio: 1.5,
  },
} as const);

export interface P6FeatureEnv {
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  P6_RELEASE_CONTROL_ENABLED?: string;
}

export interface P6VersionAttribution {
  contract: typeof P6_CONTRACT;
  version_id: string;
  version_tag: string;
  version_timestamp: string | null;
  source: "cloudflare_version_metadata" | "local_unversioned";
}

export interface CanaryWindow {
  request_count: number;
  duration_minutes: number;
  baseline_5xx_rate: number;
  candidate_5xx_rate: number;
  baseline_timeout_rate: number;
  candidate_timeout_rate: number;
  paired_sample_count: number;
  paired_median_delta_ms: number;
  paired_p80_delta_ms: number;
  paired_median_ratio: number;
  paired_p80_ratio: number;
  p95_ratio: number;
  p99_ratio: number;
  latency_measurement_contract: string;
  hard_violations: string[];
  attribution_complete: boolean;
  receipts_complete: boolean;
  rollback_ready: boolean;
  observability_blind_seconds: number;
}

export interface CanaryState {
  phase_index: number;
  consecutive_severe_windows: number;
}

export const P6_CANARY_PHASES = Object.freeze([
  { traffic_percent: 0, minimum_minutes: 2, minimum_requests: 100, purpose: "targeted_production_shadow" },
  { traffic_percent: 1, minimum_minutes: 2, minimum_requests: 50, purpose: "canary" },
  { traffic_percent: 5, minimum_minutes: 2, minimum_requests: 100, purpose: "canary" },
  { traffic_percent: 25, minimum_minutes: 2, minimum_requests: 150, purpose: "canary" },
  { traffic_percent: 50, minimum_minutes: 2, minimum_requests: 200, purpose: "canary" },
  { traffic_percent: 100, minimum_minutes: 5, minimum_requests: 400, purpose: "stability_observation" },
] as const);

export const P6_CANARY_BUDGET = Object.freeze({
  minimum_total_minutes: P6_CANARY_PHASES.reduce((total, phase) => total + phase.minimum_minutes, 0),
  minimum_total_candidate_requests: P6_CANARY_PHASES.reduce((total, phase) => total + phase.minimum_requests, 0),
});

function finiteRate(value: number, field: string) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${field} must be a non-negative finite number.`);
  return value;
}

function finiteNumber(value: number, field: string) {
  if (!Number.isFinite(value)) throw new Error(`${field} must be a finite number.`);
  return value;
}

export function versionAttribution(env: P6FeatureEnv): P6VersionAttribution {
  const metadata = env.CF_VERSION_METADATA;
  if (metadata && typeof metadata.id === "string" && metadata.id) {
    return {
      contract: P6_CONTRACT,
      version_id: metadata.id,
      version_tag: typeof metadata.tag === "string" ? metadata.tag : "",
      version_timestamp: typeof metadata.timestamp === "string" ? metadata.timestamp : null,
      source: "cloudflare_version_metadata",
    };
  }
  return {
    contract: P6_CONTRACT,
    version_id: "local-unversioned",
    version_tag: "local",
    version_timestamp: null,
    source: "local_unversioned",
  };
}

export function p6ReleaseControlEnabled(env: P6FeatureEnv) {
  return /^(1|true|on|enabled)$/i.test(env.P6_RELEASE_CONTROL_ENABLED?.trim() ?? "");
}

function cookieValue(request: Request, name: string) {
  const cookies = request.headers.get("cookie") ?? "";
  for (const item of cookies.split(";")) {
    const [key, ...parts] = item.trim().split("=");
    if (key === name) {
      try { return decodeURIComponent(parts.join("=")); } catch { return null; }
    }
  }
  return null;
}

function safeAffinityKey(value: string | null) {
  const key = value?.trim() ?? "";
  return key.length >= 8 && key.length <= 256 && /^[A-Za-z0-9._~:-]+$/.test(key) ? key : null;
}

// 489152fa B8-C: both names are accepted; both given with different values count as an invalid header
// (neither picked). Nothing here writes the header.
export const SESSION_ID_HEADER_CURRENT = "x-whimwren-session-id";
export const SESSION_ID_HEADER = "x-clued-session-id";
export const SESSION_ID_HEADERS = [SESSION_ID_HEADER_CURRENT, SESSION_ID_HEADER] as const;
function sessionHeaderValue(headers: Headers) {
  const values = SESSION_ID_HEADERS.map((name) => headers.get(name)).filter((value): value is string => !!value);
  // 489152fa B8-C: both names with different values are refused like an invalid session header (not one picked
  // silently); the caller then falls back exactly as it does for an unsafe or missing value.
  if (values.length > 1 && values.some((value) => value !== values[0])) return null;
  return values[0] ?? null;
}

export function resolveVersionAffinity(request: Request) {
  const platformKey = safeAffinityKey(request.headers.get("Cloudflare-Workers-Version-Key"));
  if (platformKey) return { key: platformKey, source: "platform_header", set_cookie: false } as const;
  const cookieKey = safeAffinityKey(cookieValue(request, "whimwren_version_key"));
  if (cookieKey) return { key: cookieKey, source: "whimwren_cookie", set_cookie: false } as const;
  // A browser that still holds the pre-rename cookie keeps its key and is given the new cookie.
  const previousCookieKey = safeAffinityKey(cookieValue(request, "clued_version_key"));
  if (previousCookieKey) return { key: previousCookieKey, source: "previous_cookie", set_cookie: true } as const;
  // 489152fa B8-C: the session id header is read under both names; a conflicting pair counts as no header.
  const sessionKey = safeAffinityKey(sessionHeaderValue(request.headers));
  if (sessionKey) return { key: sessionKey, source: "session_header", set_cookie: false } as const;
  return { key: crypto.randomUUID(), source: "generated_cookie", set_cookie: true } as const;
}

function appendVary(headers: Headers, value: string) {
  const current = headers.get("vary");
  const values = new Set((current ?? "").split(",").map((item) => item.trim()).filter(Boolean));
  values.add(value);
  headers.set("vary", [...values].join(", "));
}

function applyP6Headers(headers: Headers, attribution: P6VersionAttribution, affinity: ReturnType<typeof resolveVersionAffinity>) {
  headers.set("whimwren-version-id", attribution.version_id);
  headers.set("whimwren-version-tag", attribution.version_tag);
  headers.set("whimwren-version-attribution", attribution.source);
  headers.set("whimwren-version-affinity-source", affinity.source);
  appendVary(headers, "Cloudflare-Workers-Version-Key");
  if (affinity.set_cookie) {
    headers.append(
      "set-cookie",
      `whimwren_version_key=${encodeURIComponent(affinity.key)}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`,
    );
  }
}

export function decorateP6Response(request: Request, response: Response, env: P6FeatureEnv) {
  const attribution = versionAttribution(env);
  const affinity = resolveVersionAffinity(request);
  try {
    applyP6Headers(response.headers, attribution, affinity);
    return response;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  const headers = new Headers(response.headers);
  applyP6Headers(headers, attribution, affinity);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function normalizeScriptVersion(value: unknown): P6VersionAttribution {
  if (!value || typeof value !== "object" || Array.isArray(value)) return versionAttribution({});
  const scriptVersion = value as { id?: unknown; tag?: unknown; timestamp?: unknown };
  if (typeof scriptVersion.id !== "string" || !scriptVersion.id) return versionAttribution({});
  return {
    contract: P6_CONTRACT,
    version_id: scriptVersion.id,
    version_tag: typeof scriptVersion.tag === "string" ? scriptVersion.tag : "",
    version_timestamp: typeof scriptVersion.timestamp === "string" ? scriptVersion.timestamp : null,
    source: "cloudflare_version_metadata",
  };
}

export function evaluateCanaryWindow(state: CanaryState, window: CanaryWindow) {
  const phase = P6_CANARY_PHASES[state.phase_index];
  if (!phase) throw new Error("Unknown Canary phase.");
  finiteRate(window.baseline_5xx_rate, "baseline_5xx_rate");
  finiteRate(window.candidate_5xx_rate, "candidate_5xx_rate");
  finiteRate(window.baseline_timeout_rate, "baseline_timeout_rate");
  finiteRate(window.candidate_timeout_rate, "candidate_timeout_rate");
  finiteRate(window.paired_sample_count, "paired_sample_count");
  finiteNumber(window.paired_median_delta_ms, "paired_median_delta_ms");
  finiteNumber(window.paired_p80_delta_ms, "paired_p80_delta_ms");
  finiteRate(window.paired_median_ratio, "paired_median_ratio");
  finiteRate(window.paired_p80_ratio, "paired_p80_ratio");
  finiteRate(window.p95_ratio, "p95_ratio");
  finiteRate(window.p99_ratio, "p99_ratio");

  const immediateRollback = [...new Set(window.hard_violations)].sort();
  if (window.observability_blind_seconds > 120) immediateRollback.push("OBSERVABILITY_BLIND_OVER_120_SECONDS");
  const latencyMeasurementValid = window.latency_measurement_contract === P6_LATENCY_MEASUREMENT_CONTRACT
    && window.paired_sample_count >= P6_LATENCY_POLICY.minimum_paired_samples_per_endpoint;
  const robustLatencySevere = latencyMeasurementValid && (
    window.paired_median_delta_ms > P6_LATENCY_POLICY.severe_thresholds.paired_median_delta_ms
    || window.paired_p80_delta_ms > P6_LATENCY_POLICY.severe_thresholds.paired_p80_delta_ms
    || window.paired_median_ratio > P6_LATENCY_POLICY.severe_thresholds.paired_median_ratio
    || window.paired_p80_ratio > P6_LATENCY_POLICY.severe_thresholds.paired_p80_ratio
  );
  const severe =
    window.candidate_5xx_rate > Math.max(0.01, window.baseline_5xx_rate + 0.005)
    || window.candidate_timeout_rate > Math.max(0.005, window.baseline_timeout_rate + 0.0025)
    || robustLatencySevere;
  const severeCount = severe ? state.consecutive_severe_windows + 1 : 0;
  if (severeCount >= 2) immediateRollback.push("TWO_CONSECUTIVE_SEVERE_WINDOWS");
  if (immediateRollback.length > 0) {
    return {
      action: "AUTO_ROLLBACK",
      reasons: [...new Set(immediateRollback)].sort(),
      next_state: { ...state, consecutive_severe_windows: severeCount },
    } as const;
  }

  const stopReasons: string[] = [];
  if (window.candidate_5xx_rate > 0.01 || window.candidate_5xx_rate > window.baseline_5xx_rate + 0.002) {
    stopReasons.push("STOP_5XX_THRESHOLD");
  }
  if (window.candidate_timeout_rate > 0.005 || window.candidate_timeout_rate > window.baseline_timeout_rate + 0.001) {
    stopReasons.push("STOP_TIMEOUT_THRESHOLD");
  }
  if (!latencyMeasurementValid) stopReasons.push("STOP_LATENCY_MEASUREMENT_INVALID");
  if (latencyMeasurementValid
    && window.paired_median_delta_ms > P6_LATENCY_POLICY.stop_thresholds.paired_median_delta_ms) {
    stopReasons.push("STOP_PAIRED_MEDIAN_DELTA_THRESHOLD");
  }
  if (latencyMeasurementValid
    && window.paired_p80_delta_ms > P6_LATENCY_POLICY.stop_thresholds.paired_p80_delta_ms) {
    stopReasons.push("STOP_PAIRED_P80_DELTA_THRESHOLD");
  }
  if (latencyMeasurementValid
    && window.paired_median_ratio > P6_LATENCY_POLICY.stop_thresholds.paired_median_ratio) {
    stopReasons.push("STOP_PAIRED_MEDIAN_RATIO_THRESHOLD");
  }
  if (latencyMeasurementValid
    && window.paired_p80_ratio > P6_LATENCY_POLICY.stop_thresholds.paired_p80_ratio) {
    stopReasons.push("STOP_PAIRED_P80_RATIO_THRESHOLD");
  }
  if (!window.attribution_complete) stopReasons.push("STOP_VERSION_ATTRIBUTION_INCOMPLETE");
  if (!window.receipts_complete) stopReasons.push("STOP_RECEIPT_OBSERVABILITY_INCOMPLETE");
  if (!window.rollback_ready) stopReasons.push("STOP_ROLLBACK_NOT_READY");
  if (stopReasons.length > 0) {
    return {
      action: "STOP",
      reasons: stopReasons.sort(),
      next_state: { ...state, consecutive_severe_windows: severeCount },
    } as const;
  }

  if (window.duration_minutes < phase.minimum_minutes || window.request_count < phase.minimum_requests) {
    return {
      action: "HOLD",
      reasons: ["MINIMUM_OBSERVATION_NOT_MET"],
      next_state: { ...state, consecutive_severe_windows: severeCount },
    } as const;
  }
  return {
    action: state.phase_index === P6_CANARY_PHASES.length - 1 ? "STAGE_COMPLETE" : "ADVANCE",
    reasons: [],
    next_state: {
      phase_index: Math.min(state.phase_index + 1, P6_CANARY_PHASES.length - 1),
      consecutive_severe_windows: 0,
    },
  } as const;
}

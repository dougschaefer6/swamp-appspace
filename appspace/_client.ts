import { z } from "npm:zod@4.3.6";

/**
 * Shared Appspace v3 API client and schemas for extension models.
 *
 * Credentials are passed via globalArguments, typically resolved from vault:
 *   subjectId:    ${{ vault.get(appspace, subject-id) }}
 *   refreshToken: ${{ vault.get(appspace, refresh-token) }}
 *   baseUrl:      ${{ vault.get(appspace, base-url) }}  (e.g. https://appNN.cloud.appspace.com)
 *
 * Auth model: SubjectId + RefreshToken are exchanged at /api/v3/authorization/token
 * for a 1-hour Access Token (Bearer). This module caches the access token in-process
 * and refreshes 60s before expiry.
 */

export const AppspaceGlobalArgsSchema = z.object({
  subjectId: z.string().meta({ sensitive: true }).describe(
    "Appspace API token Subject ID (UUID). Use: ${{ vault.get(appspace, subject-id) }}",
  ),
  refreshToken: z.string().meta({ sensitive: true }).describe(
    "Appspace API token Refresh Token (UUID). Use: ${{ vault.get(appspace, refresh-token) }}",
  ),
  baseUrl: z
    .string()
    .default("https://api.cloud.appspace.com")
    .describe(
      "Appspace tenant base URL — public cloud is api.cloud.appspace.com, dedicated tenants use appNN.cloud.appspace.com",
    ),
});

export type AppspaceGlobalArgs = z.infer<typeof AppspaceGlobalArgsSchema>;

// ---------------------------------------------------------------------------
// Response envelopes from the published v3 service OpenAPI documents
// (GET {baseUrl}/api/v3/<service>/openapi). The envelopes are fixed shapes and
// are declared exactly. Vendor entity objects nested in them declare the
// documented fields but keep `.passthrough()`: several of these services are
// labelled BETA and return fields their OpenAPI does not list yet, and those
// fields are kept as returned rather than silently dropped.
// ---------------------------------------------------------------------------

/** `Error` from the v3 OpenAPI: one error in a command result. */
export const ApiErrorSchema = z.object({
  code: z.string().nullish(),
  exception: z.string().nullish(),
  message: z.string().nullish(),
});

/** `ICommandResultOf<T>` from the v3 OpenAPI. */
export function commandResultSchema<T extends z.ZodType>(result: T) {
  return z.object({
    errors: z.array(ApiErrorSchema).nullish(),
    isSuccess: z.boolean(),
    result,
    statusCode: z.string(),
  });
}

/** `ICommandResultOfBoolean`: what sync and reservation delete answer. */
export const CommandResultOfBooleanSchema = commandResultSchema(
  z.boolean().nullable(),
);

/** `PagedResultOf<T>` from the v3 OpenAPI (start/limit/size paging). */
export function pagedResultSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item).nullish(),
    limit: z.number().int(),
    size: z.number().int(),
    start: z.number().int(),
    // Server-side query diagnostics (counts and timings); open-ended.
    queryStats: z.record(z.string(), z.unknown()).nullish(),
  });
}

/** Reference returned by `writeResource`, returned from a method's execute. */
export interface DataHandle {
  /** Data instance name. */
  name: string;
  /** Resource spec the data was written under. */
  specName?: string;
}

/** Structured logger handed to a method or check by swamp. */
export interface MethodLogger {
  /** Log at info level. */
  info: (msg: string, props?: Record<string, unknown>) => void;
  /** Log at warning level. */
  warning: (msg: string, props?: Record<string, unknown>) => void;
  /** Log at warning level (alias some swamp versions expose). */
  warn: (msg: string, props?: Record<string, unknown>) => void;
}

/** The subset of the swamp check context these models use. */
export interface CheckContext {
  /** Validated globalArguments for the model instance. */
  globalArgs: AppspaceGlobalArgs;
}

/** The subset of the swamp method context these models use. */
export interface MethodContext extends CheckContext {
  /** Structured logger. */
  logger: MethodLogger;
  /** Persist one resource instance and return its handle. */
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
}

const tokenCache = new Map<
  string,
  { accessToken: string; expiresAt: number }
>();

/** Default per-request timeout for every Appspace call, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Retry policy for idempotent requests (GET, PUT, DELETE) that answer 429 or
 * 5xx, or fail with no HTTP response. POST and PATCH are never retried.
 * Exported as a mutable object so tests can shrink the delays.
 */
export const retryPolicy = {
  /** Retries after the first attempt. */
  maxRetries: 3,
  /** First backoff delay; doubles on each retry. */
  baseDelayMs: 500,
  /** Upper bound on any single wait, including a server's Retry-After. */
  maxDelayMs: 30_000,
};

/**
 * An Appspace HTTP failure that carries the response status, so callers
 * branch on `status` (409, 404, ...) instead of matching message text.
 */
export class AppspaceHttpError extends Error {
  /** HTTP status code of the failed response. */
  readonly status: number;
  /** HTTP verb of the request. */
  readonly method: string;
  /** Request path (no host). */
  readonly path: string;
  /** Response body text, truncated to 2000 characters. */
  readonly body: string;

  constructor(
    status: number,
    statusText: string,
    method: string,
    path: string,
    body: string,
  ) {
    const trimmed = body.length > 2000 ? `${body.slice(0, 2000)}...` : body;
    super(
      `Appspace API ${status} ${statusText} (${method} ${path}): ${trimmed}`,
    );
    this.name = "AppspaceHttpError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = trimmed;
  }
}

/** True when `err` is an AppspaceHttpError with the given status. */
export function isHttpStatus(err: unknown, status: number): boolean {
  return err instanceof AppspaceHttpError && err.status === status;
}

/** Parse a Retry-After header (delta-seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt: number, retryAfter?: number): number {
  const computed = retryAfter ?? retryPolicy.baseDelayMs * 2 ** attempt;
  return Math.min(computed, retryPolicy.maxDelayMs);
}

/** The fields of the token exchange answer this client relies on. */
const TokenResponseSchema = z.object({
  accessToken: z.string().min(1).meta({ sensitive: true }),
  expiresIn: z.number().positive(),
});

async function getAccessToken(g: AppspaceGlobalArgs): Promise<string> {
  const cacheKey = `${g.baseUrl}|${g.subjectId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60_000) {
    return cached.accessToken;
  }

  const url = new URL("/api/v3/authorization/token", g.baseUrl);
  const resp = await fetch(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      subjectType: "Application",
      subjectId: g.subjectId,
      grantType: "refreshToken",
      refreshToken: g.refreshToken,
    }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new AppspaceHttpError(
      resp.status,
      `${resp.statusText} (auth)`,
      "POST",
      "/api/v3/authorization/token",
      body,
    );
  }

  const parsed = TokenResponseSchema.safeParse(await resp.json());
  if (!parsed.success) {
    throw new Error(
      "Appspace auth answered 2xx without a usable accessToken/expiresIn; check the subjectId/refreshToken pair",
    );
  }
  const data = parsed.data;

  tokenCache.set(cacheKey, {
    accessToken: data.accessToken,
    expiresAt: Date.now() + (data.expiresIn * 1000),
  });

  return data.accessToken;
}

/** Options for one appspaceApi call. */
export interface ApiOptions {
  /** HTTP verb; defaults to GET. */
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Query parameters; undefined and empty values are skipped. */
  params?: Record<string, string | number | boolean | undefined>;
  /** JSON request body. */
  body?: unknown;
  /** Per-attempt timeout in milliseconds (default DEFAULT_TIMEOUT_MS). */
  timeoutMs?: number;
}

const IDEMPOTENT = new Set(["GET", "PUT", "DELETE"]);

/**
 * Call an Appspace v3 endpoint with a bearer token. Every attempt has a
 * timeout. Idempotent verbs (GET/PUT/DELETE) are retried with backoff on
 * 429 (honouring Retry-After), 5xx and network failures; POST and PATCH are
 * sent once. Non-2xx answers throw AppspaceHttpError.
 */
export async function appspaceApi(
  path: string,
  g: AppspaceGlobalArgs,
  options: ApiOptions = {},
): Promise<unknown> {
  const method = options.method ?? "GET";
  const url = new URL(path, g.baseUrl);
  if (url.origin !== new URL(g.baseUrl).origin) {
    throw new Error(`Refusing cross-origin request to ${url.origin}`);
  }

  if (options.params) {
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
  }

  const canRetry = IDEMPOTENT.has(method);
  for (let attempt = 0;; attempt++) {
    const token = await getAccessToken(g);
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    let resp: Response;
    try {
      resp = await fetch(url.toString(), init);
    } catch (err) {
      if (canRetry && attempt < retryPolicy.maxRetries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw err;
    }

    if (!resp.ok) {
      const body = await resp.text();
      const transient = resp.status === 429 || resp.status >= 500;
      if (canRetry && transient && attempt < retryPolicy.maxRetries) {
        await sleep(
          backoffMs(attempt, parseRetryAfter(resp.headers.get("retry-after"))),
        );
        continue;
      }
      throw new AppspaceHttpError(
        resp.status,
        resp.statusText,
        method,
        path,
        body,
      );
    }

    if (resp.status === 204) return null;
    const text = await resp.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** Result of a paged read: the items and whether the cap cut the list short. */
export interface PagedItems {
  /** Items read, at most `maxItems`. */
  items: Array<Record<string, unknown>>;
  /** True when the server holds more items than `maxItems` allowed. */
  truncated: boolean;
}

/**
 * Page through a v3 list endpoint that uses start/limit pagination.
 * Stops on a short or empty page, or at `maxItems`. To report truncation
 * honestly it asks for one item beyond the cap: if that item exists,
 * `truncated` is true and the extra item is dropped.
 */
export async function appspacePaged(
  path: string,
  g: AppspaceGlobalArgs,
  options: {
    params?: Record<string, string | number | boolean | undefined>;
    maxItems?: number;
    pageSize?: number;
  } = {},
): Promise<PagedItems> {
  const pageSize = options.pageSize ?? 100;
  const maxItems = options.maxItems ?? Infinity;
  const results: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  let start = 0;

  while (results.length <= maxItems) {
    const limit = Math.min(pageSize, maxItems + 1 - results.length);
    const params = { ...(options.params ?? {}), start, limit };
    const page = await appspaceApi(path, g, { params }) as
      | { items?: Array<Record<string, unknown>> | null }
      | null;
    const items = page?.items ?? [];
    if (items.length === 0) break;
    // Guard against an endpoint that ignores `start` and replays page one:
    // stop as soon as a page brings nothing new (by id).
    const fresh = items.filter((it) => {
      const id = typeof it.id === "string" ? it.id : undefined;
      if (id === undefined) return true;
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });
    if (fresh.length === 0) break;
    results.push(...fresh);
    if (items.length < limit) break;
    start += items.length;
  }
  if (results.length > maxItems) {
    return { items: results.slice(0, maxItems), truncated: true };
  }
  return { items: results, truncated: false };
}

/**
 * Build a collision-proof resource instance name.
 *
 * Appspace names are unique nowhere: a tenant can hold two channels, rooms or
 * groups with the same name. Swamp rejects duplicate data instance names, so
 * every name carries a short id suffix and keeps the human label only for
 * readability. The same object always maps to the same name.
 */
export function instanceName(
  label: unknown,
  id: unknown,
  prefix?: string,
): string {
  const text = typeof label === "string" && label.trim()
    ? label.trim()
    : "item";
  const uid = String(id ?? "").replace(/-/g, "").slice(0, 8);
  return sanitizeId([prefix, text, uid].filter(Boolean).join("-"));
}

export function sanitizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

export interface RawGetResult {
  status: number;
  contentType: string;
  body: unknown;
}

/**
 * Read-only GET that never throws on HTTP status — used by discovery and
 * probe methods that need to record 401/403/404/405 as evidence rather than
 * fail. The method is hard-wired to GET; there is no way to pass another
 * verb through this helper.
 */
export async function appspaceGetRaw(
  path: string,
  g: AppspaceGlobalArgs,
  options: { authenticated?: boolean; timeoutMs?: number } = {},
): Promise<RawGetResult> {
  const url = new URL(path, g.baseUrl);
  if (url.origin !== new URL(g.baseUrl).origin) {
    throw new Error(`Refusing cross-origin GET to ${url.origin}`);
  }
  const headers: Record<string, string> = { "Accept": "application/json" };
  if (options.authenticated !== false) {
    headers["Authorization"] = `Bearer ${await getAccessToken(g)}`;
  }
  let resp: Response;
  try {
    resp = await fetch(url.toString(), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
  } catch (err) {
    // Status 0 = no HTTP response (timeout, reset, DNS) — recorded, not thrown.
    return { status: 0, contentType: "", body: String(err) };
  }
  const contentType = resp.headers.get("content-type") ?? "";
  const text = await resp.text();
  let body: unknown = text;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } else {
    body = null;
  }
  return { status: resp.status, contentType, body };
}

/**
 * `listResult`: one record per list-style method run, saying how many items
 * it wrote and whether the `maxItems` cap (or a single-page endpoint) cut the
 * list short. Every model that lists declares this spec with
 * `listResultResource` and writes it with `writeListResult`.
 */
export const ListResultSchema = z.object({
  method: z.string(),
  count: z.number().int(),
  truncated: z.boolean(),
  maxItems: z.number().int().nullable(),
  scope: z.string().nullable(),
  fetchedAt: z.string(),
});

/** Resource spec for `listResult` records; volatile, so bounded lifetime. */
export const listResultResource = {
  description:
    "Outcome of a list-style method run: item count and whether the list was truncated by maxItems or a single-page endpoint",
  schema: ListResultSchema,
  lifetime: "7d",
  garbageCollection: 10,
};

/**
 * Write the `listResult` record for a list method, and log a WARNING line
 * when the result is truncated. The instance name is the method name plus an
 * optional scope (e.g. a channel id), so reruns overwrite one record.
 */
export async function writeListResult(
  context: MethodContext,
  method: string,
  result: {
    count: number;
    truncated: boolean;
    maxItems?: number;
    scope?: string;
  },
): Promise<DataHandle> {
  if (result.truncated) {
    context.logger.info(
      "WARNING: {method} stopped at {count} items; more exist (raise maxItems or narrow the query)",
      { method, count: result.count },
    );
  }
  const name = result.scope
    ? sanitizeId(`${method}-${result.scope}`)
    : sanitizeId(method);
  return await context.writeResource("listResult", name, {
    method,
    count: result.count,
    truncated: result.truncated,
    maxItems: result.maxItems ?? null,
    scope: result.scope ?? null,
    fetchedAt: new Date().toISOString(),
  });
}

/**
 * Read a list endpoint that declares no start/limit paging: one GET, no
 * paging parameters sent. Items are taken from a bare array, `items`, or
 * `result`. `truncated` is true when the envelope's `size` exceeds the items
 * returned, when a `limit` in the envelope was filled (the server applied a
 * default page), or when more than `maxItems` came back (the extra items are
 * dropped).
 */
export async function appspaceSinglePage(
  path: string,
  g: AppspaceGlobalArgs,
  options: {
    params?: Record<string, string | number | boolean | undefined>;
    maxItems?: number;
  } = {},
): Promise<PagedItems> {
  const raw = await appspaceApi(path, g, { params: options.params });
  let items: Array<Record<string, unknown>> = [];
  let truncated = false;
  if (Array.isArray(raw)) {
    items = raw as Array<Record<string, unknown>>;
  } else if (raw && typeof raw === "object") {
    const env = raw as Record<string, unknown>;
    const list = Array.isArray(env.items)
      ? env.items
      : Array.isArray(env.result)
      ? env.result
      : [];
    items = list as Array<Record<string, unknown>>;
    if (typeof env.size === "number" && env.size > items.length) {
      truncated = true;
    }
    if (
      typeof env.limit === "number" && env.limit > 0 &&
      items.length >= env.limit
    ) truncated = true;
  }
  const maxItems = options.maxItems ?? Infinity;
  if (items.length > maxItems) {
    return { items: items.slice(0, maxItems), truncated: true };
  }
  return { items, truncated };
}

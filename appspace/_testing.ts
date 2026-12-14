/**
 * Shared fixtures for the appspace model tests: a fetch stub that answers the
 * token exchange and a route table, and a fake method context that records
 * writes. Test-only; no model imports this module.
 */

/** One request the stub saw. */
export interface Seen {
  /** HTTP verb. */
  method: string;
  /** Full request URL. */
  url: URL;
  /** Authorization header, when sent. */
  auth: string | null;
  /** Parsed JSON request body, or null when none was sent. */
  body?: unknown;
}

/** A canned answer: status and JSON body. */
export interface Answer {
  /** HTTP status. */
  status: number;
  /** JSON body. */
  body: unknown;
  /** Extra response headers (e.g. retry-after). */
  headers?: Record<string, string>;
}

/**
 * A route value: one fixed answer, a queue of answers consumed in order (the
 * last one repeats), or a function of the request.
 */
export type Route = Answer | Answer[] | ((seen: Seen) => Answer);

/**
 * Swap `globalThis.fetch` for a stub. The token exchange always succeeds;
 * other paths are answered from `routes` or 404. A route key is either an
 * exact pathname ("/api/v3/devices") or a verb plus pathname
 * ("DELETE /api/v3/devices/d1"); the verb form wins. Returns a restore
 * function.
 */
export function stubAppspace(
  seen: Seen[],
  routes: Record<string, Route>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const entry: Seen = {
      method,
      url,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    seen.push(entry);
    let reply: Answer;
    if (url.pathname === "/api/v3/authorization/token") {
      reply = {
        status: 200,
        body: { accessToken: "test-access", expiresIn: 3600 },
      };
    } else {
      const route = routes[`${method} ${url.pathname}`] ??
        routes[url.pathname];
      if (!route) reply = { status: 404, body: { message: "nope" } };
      else if (typeof route === "function") reply = route(entry);
      else if (Array.isArray(route)) {
        reply = route.length > 1 ? route.shift()! : route[0];
      } else reply = route;
    }
    const noBody = reply.status === 204 || reply.body === undefined;
    return Promise.resolve(
      new Response(noBody ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json", ...reply.headers },
      }),
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** The part of a model definition fakeContext needs: its resource specs. */
export interface ModelWithResources {
  /** Resource specs keyed by spec name. */
  resources: Record<
    string,
    { schema: { parse: (data: unknown) => unknown } }
  >;
}

/** One line the fake logger received. */
export interface LogLine {
  /** Level the line was logged at. */
  level: string;
  /** Message template. */
  msg: string;
}

/**
 * A fake method context with its own token-cache key. Every write is
 * validated against the model's spec schema (an unknown spec or a record
 * that fails its schema throws, exactly as a schema-conformance failure
 * would), then recorded. Log lines are recorded in `logs`.
 */
export function fakeContext(subjectId: string, model: ModelWithResources) {
  const written: Array<{ spec: string; name: string; data: unknown }> = [];
  const logs: LogLine[] = [];
  const log = (level: string) => (msg: string) => {
    logs.push({ level, msg });
  };
  return {
    written,
    logs,
    context: {
      globalArgs: {
        subjectId,
        refreshToken: "r",
        baseUrl: "https://api.example.com",
      },
      logger: {
        info: log("info"),
        warn: log("warn"),
        warning: log("warning"),
        debug: log("debug"),
      },
      writeResource: (spec: string, name: string, data: unknown) => {
        const resource = model.resources[spec];
        if (!resource) {
          throw new Error(`write to undeclared spec "${spec}"`);
        }
        resource.schema.parse(data);
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
          throw new Error(`bad instance name "${name}"`);
        }
        if (written.some((w) => w.spec === spec && w.name === name)) {
          throw new Error(`duplicate instance name "${name}" in "${spec}"`);
        }
        written.push({ spec, name, data });
        return Promise.resolve({ spec, name });
      },
    },
  };
}

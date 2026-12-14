import { z } from "npm:zod@4.3.6";
import { unzipSync, zipSync } from "npm:fflate@0.8.4";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspacePaged,
  type CheckContext,
  DEFAULT_TIMEOUT_MS,
  isHttpStatus,
  listResultResource,
  type MethodContext,
  sanitizeId,
  writeListResult,
} from "./_client.ts";

// PUT /api/v3/libraries/cardtemplates/{cardTemplateId} (UpdateCardTemplate
// in the Libraries Service OpenAPI) answers a bare boolean. `patch` is the
// full-replace body this model sent (the existing template merged with the
// fields the caller passed); model/schema/theme are the card's own JSON documents,
// whose shape each card defines, so they stay open records.
const TemplateUpdateSchema = z.object({
  id: z.string(),
  patch: z.object({
    cardTemplateId: z.string(),
    cardTemplateTypeId: z.string(),
    name: z.string().optional(),
    model: z.record(z.string(), z.unknown()).optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    permissions: z.array(z.unknown()).optional(),
    theme: z.unknown().optional(),
  }),
  result: z.boolean().nullable(),
});

const CardTemplateTypeSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  category: z.string().optional(),
  developer: z.string().optional(),
  version: z.string().optional(),
}).passthrough();

const CardTemplateSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  cardTemplateType: CardTemplateTypeSchema.optional(),
  templateUrl: z.string().optional(),
  iconUrl: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

const CardProjectSchema = z.object({
  path: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  schemaValid: z.boolean(),
  modelValid: z.boolean(),
  warnings: z.array(z.string()),
});

const CardBuildSchema = z.object({
  path: z.string(),
  command: z.string(),
  stdout: z.string(),
  stderr: z.string(),
});

const CardPackageSchema = z.object({
  zipPath: z.string(),
  sizeBytes: z.number(),
  fileCount: z.number(),
  manifestId: z.string(),
  manifestVersion: z.string(),
});

const CardPullSchema = z.object({
  templateId: z.string(),
  destDir: z.string(),
  templateUrl: z.string(),
  files: z.array(z.string()),
  totalBytes: z.number(),
});

const ChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  accountId: z.string().optional(),
  type: z.number().optional(),
  publishingTargets: z.array(z.unknown()).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

const ChannelPlaylistItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  channelId: z.string(),
  contentId: z.string(),
  type: z.string().optional(),
  contentTemplateType: z.string().optional(),
  contentTemplateTypeId: z.string().optional(),
  contentURL: z.string().optional(),
  position: z.number().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

const ContentModelSchema = z.object({
  contentId: z.string(),
  version: z.string(),
  modelUrl: z.string(),
  inputs: z.unknown(),
  customData: z.unknown().optional(),
});

const MANIFEST_TEMPLATE = (id: string, name: string, developer: string) => ({
  Id: id,
  Name: name,
  Description: `${name} card`,
  Category: "Custom",
  Developer: developer,
  Version: "1.0.0",
  Thumbnail: "thumbnail.svg",
  Startup: "index.html",
  Schema: "schema.json",
  Model: "model.json",
  DisplayFormats: [{ Type: "tv" }, { Type: "mobile" }],
  Network: { RequiresConnection: false },
  BaseCardTemplate: false,
});

// Input names are lowercase: CardAPI lower-cases names when it resolves
// ${model.<name>} and getModelProperty, and Appspace's own cards follow suit.
const SCHEMA_TEMPLATE = {
  version: "1.0.0",
  inputs: [
    {
      name: "headline",
      label: "Headline",
      type: "textbox",
      placeholder: "Enter headline",
      value: "",
      locked: false,
      validation: { required: true },
    },
    {
      name: "backgroundcolor",
      label: "Background Color",
      type: "colorpicker",
      value: "",
      locked: false,
    },
  ],
};

// model.json uses the ARRAY form. The player delivers models to cards as
// [{name, type, value}], and CardAPI iterates model.inputs as an array, so an
// object keyed by input name breaks getModelProperty and ${model.x}.
const MODEL_TEMPLATE = {
  inputs: [
    { name: "headline", type: "textbox", value: "Hello from Appspace" },
    { name: "backgroundcolor", type: "colorpicker", value: "#0F4C81" },
  ],
};

// Vendor scripts the card loads from console/. cardapi.js is Appspace's
// runtime library and cannot be redistributed here; SOURCES.md says where to
// get both. verifyPackage refuses a zip that is missing either.
const CARD_API_SCRIPT = "console/cardapi.js";
const JQUERY_SCRIPT = "console/jquery-3.7.1.min.js";

// Follows CardAPI v1.8.x: the global $cardApi, subscribeModelUpdate before
// init(), then notifyOnLoad once ready. Values arrive already substituted, so
// a "${property.<key>}" typed into an input is the device's value here.
const INDEX_HTML_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Card</title>
  <style>
    html, body { margin: 0; height: 100%; overflow: hidden; }
    body { font-family: Arial, sans-serif; display: flex; align-items: center; justify-content: center; background: #0F4C81; }
    h1 { font-size: 5vw; color: #fff; text-align: center; padding: 0 5vw; }
  </style>
</head>
<body>
  <h1 id="headline">Loading...</h1>
  <script src="${JQUERY_SCRIPT}"></script>
  <script src="${CARD_API_SCRIPT}"></script>
  <script>
    (function () {
      "use strict";

      function inputValue(model, name) {
        var inputs = (model && model.inputs) || [];
        for (var i = 0; i < inputs.length; i++) {
          if (String(inputs[i].name).toLowerCase() === name) {
            return inputs[i].value;
          }
        }
        return undefined;
      }

      function applyModel(model) {
        document.body.style.backgroundColor =
          inputValue(model, "backgroundcolor") || "#0F4C81";
        document.getElementById("headline").textContent =
          inputValue(model, "headline") || "Headline";
      }

      var api = window.$cardApi;
      if (!api) {
        // Opened outside Appspace without console/cardapi.js: render defaults.
        fetch("model.json").then(function (r) { return r.json(); }).then(applyModel);
        return;
      }

      api.subscribeModelUpdate(applyModel);
      api.init();
      api.isReady().then(function () {
        applyModel(api.getModel());
        api.notifyOnLoad();
      });
    })();
  </script>
</body>
</html>
`;

const SOURCES_MD_TEMPLATE = `# Card file provenance

Two scripts in \`console/\` are not generated by the scaffold and must be added
before \`package\`. \`verifyPackage\` fails if either is missing from the zip.

| File | Where to get it |
|---|---|
| \`${CARD_API_SCRIPT}\` | Appspace's CardAPI library. Copy it from any card already on your tenant: \`listTemplates\`, then \`pullCard\` one of Appspace's stock cards, and take its \`cardapi.js\`. |
| \`${JQUERY_SCRIPT}\` | jQuery 3.7.1, which CardAPI requires: https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js |

\`package\` leaves this file out of the zip.
`;

const THUMBNAIL_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">
  <rect width="200" height="200" fill="#0F4C81"/>
  <text x="100" y="110" font-family="Arial,sans-serif" font-size="24" fill="#fff" text-anchor="middle">Card</text>
</svg>
`;

/**
 * Deadlines for the two subprocesses this model runs. A child still running
 * at its deadline is killed (SIGKILL) and the method fails, so a hung build
 * or browser never holds the model lock indefinitely. Exported so tests (and
 * embedders) can shorten them.
 */
export const subprocessTimeouts = {
  /** The card project's build command (`build`). */
  buildMs: 10 * 60_000,
  /** One headless-browser screenshot (`renderScreens`, per shot). */
  renderMs: 60_000,
};

/** Thrown when a subprocess outlives its deadline and is killed. */
export class SubprocessTimeoutError extends Error {
  constructor(cmd: string, ms: number) {
    super(`${cmd} did not finish within ${ms} ms and was killed`);
    this.name = "SubprocessTimeoutError";
  }
}

/** Read a byte stream to the end; a cancelled or failed read ends early. */
async function collectStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // cancelled on timeout, or the pipe broke: keep what was read
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Kill a child and everything it started. On POSIX the child was spawned
 * detached, so it leads its own process group and `kill(-pid)` reaches any
 * grandchild that still holds the pipes. On Windows only the direct child is
 * killed; grandchildren it started can be left running, but the caller still
 * returns at the deadline because the output readers are cancelled.
 */
function killProcessTree(child: Deno.ChildProcess): void {
  if (Deno.build.os !== "windows" && child.pid > 1) {
    try {
      Deno.kill(-child.pid, "SIGKILL");
    } catch {
      // group already gone, or not a group leader
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
}

async function exec(
  cmd: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; code: number }> {
  // swamp-quality-ignore deno-command: build runs the card project's own toolchain (e.g. npm run build) and renderScreens drives a headless Chromium; only a subprocess can do either
  const child = new Deno.Command(cmd, {
    args,
    cwd: options.cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    detached: Deno.build.os !== "windows",
  }).spawn();
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  const work = Promise.all([
    collectStream(readers[0]),
    collectStream(readers[1]),
    child.status,
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  });
  // The deadline bounds the whole method: output collection is raced against
  // it, so a grandchild holding the pipes open cannot block the return.
  const winner = await Promise.race([work, deadline]);
  clearTimeout(timer);
  if (winner === "timeout") {
    killProcessTree(child);
    await Promise.allSettled(readers.map((r) => r.cancel()));
    await work.catch(() => undefined);
    throw new SubprocessTimeoutError(cmd, options.timeoutMs);
  }
  const [stdout, stderr, status] = winner;
  return {
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
    code: status.code,
  };
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  const text = await Deno.readTextFile(path);
  return JSON.parse(text);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(value, null, 2) + "\n");
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await Deno.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a headless Chromium/Chrome/Edge binary for rendering card-layout
 * screenshots. Mirrors the resolution approach in the openai-document model
 * but covers macOS app bundles too. Order: explicit `SWAMP_CHROMIUM_BIN`
 * override, then the per-OS install locations, then a PATH name fallback.
 */
async function resolveBrowserBin(override?: string): Promise<string> {
  const env = override || Deno.env.get("SWAMP_CHROMIUM_BIN");
  if (env) return env;
  const candidates = [
    // macOS app bundles
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    // Linux
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    // Windows-via-WSL
    "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
    "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ];
  for (const c of candidates) {
    if (await pathExists(c)) return c;
  }
  // Last resort: a bare name Deno.Command will resolve on PATH (caller verifies
  // the screenshot file actually appeared).
  return "google-chrome";
}

/**
 * Limits on what pullCard (and the content-model CDN fallback) will download.
 * A card bundle is static web assets; anything bigger than these is refused
 * rather than buffered into memory. Mutable so tests can shrink them.
 */
export const pullLimits = {
  /** Largest single file accepted, in bytes (25 MiB). */
  maxFileBytes: 25 * 1024 * 1024,
  /** Largest whole pull accepted, in bytes (200 MiB). */
  maxTotalBytes: 200 * 1024 * 1024,
  /** Per-request timeout, in milliseconds. */
  timeoutMs: DEFAULT_TIMEOUT_MS,
};

/** Thrown when a download exceeds a pullLimits cap. */
export class DownloadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DownloadLimitError";
  }
}

/**
 * Read a response body while counting bytes; abort with DownloadLimitError
 * as soon as it exceeds `limit` (an oversized Content-Length is refused
 * before reading anything).
 */
async function readCapped(
  resp: Response,
  limit: number,
  label: string,
): Promise<Uint8Array> {
  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    await resp.body?.cancel();
    throw new DownloadLimitError(
      `${label} is ${declared} bytes, over the ${limit}-byte cap`,
    );
  }
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new DownloadLimitError(
        `${label} exceeded the ${limit}-byte cap`,
      );
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Chromium sandbox switches for renderScreens. The sandbox stays on by
 * default, since the browser loads card HTML that may come from anywhere.
 * `--no-sandbox` is added only when the process runs as root (uid 0), where
 * Chromium refuses to start sandboxed, or when SWAMP_CHROMIUM_NO_SANDBOX is
 * `1`/`true` for hosts where the sandbox cannot start (some containers).
 */
export function chromiumSandboxFlags(): string[] {
  const optIn = (Deno.env.get("SWAMP_CHROMIUM_NO_SANDBOX") ?? "").toLowerCase();
  if (optIn === "1" || optIn === "true") return ["--no-sandbox"];
  let uid: number | null = null;
  try {
    uid = Deno.uid();
  } catch {
    // No permission to read the uid: treat as non-root.
  }
  return uid === 0 ? ["--no-sandbox"] : [];
}

function validateBigThree(
  manifest: Record<string, unknown>,
  schema: Record<string, unknown>,
  model: Record<string, unknown>,
): string[] {
  const warnings: string[] = [];

  const requiredManifest = [
    "Id",
    "Name",
    "Description",
    "Category",
    "Developer",
    "Version",
    "Thumbnail",
    "Startup",
    "Schema",
    "Model",
    "DisplayFormats",
    "Network",
    "BaseCardTemplate",
  ];
  for (const key of requiredManifest) {
    if (!(key in manifest)) {
      warnings.push(`manifest.json missing field: ${key}`);
    }
  }

  if (!schema.inputs || !Array.isArray(schema.inputs)) {
    warnings.push("schema.json must have an 'inputs' array");
  } else {
    const schemaNames = new Set<string>();
    for (const inp of schema.inputs as Array<Record<string, unknown>>) {
      const name = inp.name as string | undefined;
      if (!name) {
        warnings.push("schema.json input missing 'name' field");
        continue;
      }
      if (schemaNames.has(name)) {
        warnings.push(`schema.json has duplicate input name: ${name}`);
      }
      schemaNames.add(name);
      if (!inp.type) {
        warnings.push(`schema.json input '${name}' missing 'type' field`);
      }
    }

    // Golden Rule: every schema input must exist in model.inputs.
    // Appspace's cards and the player use the array form
    // [{name, type, value}, ...]. An object keyed by input name is still read
    // here so the Golden Rule can be checked, but it is flagged: CardAPI
    // iterates model.inputs as an array, so ${model.x} and getModelProperty
    // silently find nothing.
    const rawModelInputs = model.inputs;
    let modelInputNames: Set<string>;
    if (Array.isArray(rawModelInputs)) {
      modelInputNames = new Set(
        rawModelInputs
          .filter((it): it is Record<string, unknown> =>
            !!it && typeof it === "object"
          )
          .map((it) => (it.name as string) ?? "")
          .filter(Boolean),
      );
    } else if (rawModelInputs && typeof rawModelInputs === "object") {
      modelInputNames = new Set(Object.keys(rawModelInputs));
      warnings.push(
        "model.json 'inputs' is an object keyed by name; Appspace and CardAPI expect an array of {name,type,value}",
      );
    } else {
      warnings.push(
        "model.json 'inputs' must be either an array of {name,type,value} or an object keyed by input name",
      );
      modelInputNames = new Set();
    }

    for (const name of schemaNames) {
      if (!modelInputNames.has(name)) {
        warnings.push(
          `model.json missing default for schema input '${name}' (Golden Rule violation)`,
        );
      }
    }
    for (const name of modelInputNames) {
      if (!schemaNames.has(name)) {
        warnings.push(
          `model.json has '${name}' but no matching schema input (orphan)`,
        );
      }
    }
  }

  return warnings;
}

/**
 * Fetch the deployed model.json from a content item's contentURL, parse it,
 * and write a contentModel resource. Returns the data handle, or null when
 * the URL doesn't match the expected /contents/.../<version>/index.html
 * shape. Strips the host so the call routes through appspaceApi (which
 * handles auth, redirects, retries and timeouts). A 401/403 from the API is
 * rethrown. Any other API failure falls back to an unauthenticated, timed,
 * size-capped fetch of the original https URL — the CDN-hosted bundle URL
 * carries its own signed access token.
 */
async function fetchAndStoreContentModel(
  contentId: string,
  contentURL: string,
  // deno-lint-ignore no-explicit-any
  context: any,
): Promise<unknown | null> {
  const versionMatch = contentURL.match(/\/(\d+)\/index\.html(?:\?|#|$)/);
  const version = versionMatch ? versionMatch[1] : "unknown";
  const modelUrl = contentURL.replace(/\/index\.html(\?|#|$)/, "/model.json$1");

  let path: string;
  try {
    path = new URL(modelUrl).pathname + (new URL(modelUrl).search ?? "");
  } catch {
    path = modelUrl;
  }

  let model: Record<string, unknown>;
  try {
    model = await appspaceApi(path, context.globalArgs) as Record<
      string,
      unknown
    >;
  } catch (apiErr) {
    // 401/403 from the tenant API is a credential or permission problem:
    // surface it rather than masking it behind a second, unauthenticated try.
    if (isHttpStatus(apiErr, 401) || isHttpStatus(apiErr, 403)) throw apiErr;
    // Otherwise the bundle may live only on its own (CDN) host, which serves
    // signed URLs and needs no bearer token. Fetch the original https URL
    // directly, without credentials and with a timeout.
    if (!/^https:\/\//i.test(modelUrl)) throw apiErr;
    const resp = await fetch(modelUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error(
        `appspaceApi failed (${apiErr}) and fallback fetch returned ${resp.status} ${resp.statusText}`,
      );
    }
    const bytes = await readCapped(resp, pullLimits.maxFileBytes, modelUrl);
    model = JSON.parse(new TextDecoder().decode(bytes));
  }

  return await context.writeResource(
    "contentModel",
    sanitizeId(`${contentId}-v${version}`),
    {
      contentId,
      version,
      modelUrl,
      inputs: model.inputs,
      customData: model.customData,
    },
  );
}

/**
 * Upload-safety check for a card bundle's entry names. Returns the entries that
 * Appspace will reject. Centralizes the rule so both `package` (self-check on the
 * in-memory zip) and `verifyPackage` (gate on a built .zip) enforce it identically.
 *
 * The original failure (2026-05-27): a nested `console/.swamp/_extension_catalog.db`
 * shipped in the zip and Appspace's content service 500'd with
 * "File name [_extension_catalog.db] is not allowed due to invalid file type."
 * So: never bundle swamp/vcs/OS internals or DB-type files, at ANY depth.
 */
const FORBIDDEN_CARD_ENTRY = [
  /(^|\/)\.swamp(\/|$)/, // swamp catalog/audit dirs (the original culprit)
  /(^|\/)\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.DS_Store$/,
  /(^|\/)audit\//, // swamp command-audit logs
  /_extension_catalog/, // swamp extension catalog db, any extension
  /\.db(-shm|-wal)?$/i, // Appspace rejects .db file types outright
];
function findForbiddenCardEntries(names: string[]): string[] {
  return names.filter((n) => FORBIDDEN_CARD_ENTRY.some((re) => re.test(n)));
}

/**
 * Instance name for a record keyed by a local path or identifier: sanitized,
 * with runs of hyphens collapsed and no leading or trailing hyphen (an
 * absolute path would otherwise start with one).
 */
function localInstanceName(key: string): string {
  const name = sanitizeId(key).replace(/-+/g, "-").replace(/^-|-$/g, "");
  return name || "card";
}

/** One instance name per card template: its sanitized id. */
function templateInstanceName(id: unknown): string {
  if (typeof id !== "string" || id === "") {
    throw new Error("Card template record has no id");
  }
  return sanitizeId(id);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Card templates of one type whose name matches exactly. */
async function findTemplatesByName(
  context: MethodContext,
  name: string,
  cardTemplateTypeId: string,
): Promise<Array<Record<string, unknown>>> {
  const { items } = await appspacePaged(
    "/api/v3/libraries/cardtemplates",
    context.globalArgs,
    {
      params: { keyword: name, cardtemplatetypeid: cardTemplateTypeId },
      maxItems: 1000,
    },
  );
  return items.filter((t) => {
    const typeId = (t.cardTemplateType as { id?: unknown } | undefined)?.id;
    return t.name === name &&
      (typeId === undefined || typeId === cardTemplateTypeId);
  });
}

const CardPackageVerificationSchema = z.object({
  zipPath: z.string(),
  uploadSafe: z.boolean(),
  fileCount: z.number(),
  forbiddenEntries: z.array(z.string()),
  missingRequired: z.array(z.string()),
  missingReferencedAssets: z.array(z.string()),
  requiredChecked: z.array(z.string()),
});

const CardScreenshotsSchema = z.object({
  sourceDir: z.string(),
  outputDir: z.string(),
  browser: z.string(),
  sizes: z.array(z.string()),
  screenshots: z.array(z.object({
    screen: z.string(),
    size: z.string(),
    path: z.string(),
    rendered: z.boolean(),
  })),
});

const ScaffoldArgs = z.object({
  path: z.string().describe(
    "Destination directory (created if missing). Should be empty.",
  ),
  id: z.string().describe(
    "Reverse-DNS card identifier (e.g., 'com.example.lobby.welcome')",
  ),
  name: z.string().describe("Human-readable card name"),
  developer: z.string().describe(
    "Developer/author name for the manifest (your company or org)",
  ),
});

const ValidateArgs = z.object({
  path: z.string().describe("Path to card project directory"),
});

const BuildArgs = z.object({
  path: z.string().describe("Path to card project directory"),
  command: z.string().default("npm").describe("Build executable"),
  args: z.array(z.string()).default(["run", "build"]).describe(
    "Build command arguments",
  ),
});

const PackageArgs = z.object({
  sourceDir: z.string().describe(
    "Directory whose contents to package (typically build/ or the project root for plain cards)",
  ),
  outputZip: z.string().describe(
    "Path where the .zip should be written (e.g., 'dist/my-card.zip')",
  ),
  excludeGlobs: z.array(z.string()).default([
    "node_modules",
    ".git",
    ".gitignore",
    ".gitattributes",
    ".swamp",
    ".DS_Store",
    "dist",
    "SOURCES.md",
    "harness",
  ]).describe(
    "Entries to skip at ANY depth (matched against the entry name). Appspace rejects .db files, so swamp's nested .swamp/ catalogs must never be bundled.",
  ),
});

const VerifyPackageArgs = z.object({
  zipPath: z.string().describe("Path to the built card .zip to verify"),
});

const RenderScreensArgs = z.object({
  sourceDir: z.string().describe(
    "Card project directory (must contain a harness/ subfolder of .html fixtures)",
  ),
  outputDir: z.string().optional().describe(
    "Where to write PNGs (default <sourceDir>/harness/screenshots)",
  ),
  sizes: z.array(z.string()).optional().describe(
    'Viewport sizes as WxH, e.g. ["1920x1080","3840x2160","1080x1920"]. Default: 1080p, 4K, and portrait tablet.',
  ),
  browserBin: z.string().optional().describe(
    "Override the headless browser binary (else SWAMP_CHROMIUM_BIN, then per-OS auto-resolution).",
  ),
});

const ListTemplateTypesArgs = z.object({
  maxItems: z.number().int().positive().optional().default(500).describe(
    "Stop after this many template types (a listResult record says whether more exist)",
  ),
});

const ListTemplatesArgs = z.object({
  maxItems: z.number().int().positive().optional().default(500).describe(
    "Stop after this many templates (a listResult record says whether more exist)",
  ),
});

const GetTemplateArgs = z.object({
  id: z.string().describe("Card template ID"),
});

const DeleteTemplateArgs = z.object({
  id: z.string().min(1).describe("Card template ID to delete"),
  dryRun: z.boolean().default(true).describe(
    "Default true: read the template and record what would be deleted, sending no DELETE. Pass false (with confirm:true) to delete.",
  ),
  confirm: z.boolean().default(false).describe(
    "Required true together with dryRun:false; a deleted template cannot be restored through the API",
  ),
});

/** Planned or applied card template delete. */
const TemplateDeletionSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  cardTemplateTypeId: z.string().nullable(),
  dryRun: z.boolean(),
  deleted: z.boolean(),
  alreadyGone: z.boolean(),
  request: z.object({ method: z.literal("DELETE"), path: z.string() }),
  at: z.string(),
});

const CreateTemplateArgs = z.object({
  cardTemplateTypeId: z.string().describe(
    "ID of the template type to instantiate (from listTemplateTypes)",
  ),
  name: z.string().describe("Display name for the instance"),
  model: z.record(z.string(), z.unknown()).optional().describe(
    "Per-instance model.json overrides",
  ),
  schema: z.record(z.string(), z.unknown()).optional().describe(
    "Per-instance schema.json overrides",
  ),
  permissions: z.array(z.unknown()).optional(),
  theme: z.record(z.string(), z.unknown()).optional(),
});

const PullCardArgs = z.object({
  templateId: z.string().optional().describe(
    "Card template instance ID (UUID). Find via listTemplates. Pass this or contentUrl.",
  ),
  contentUrl: z.string().optional().describe(
    "A card content item's contentURL (from appspace-channel listPlaylistItems). Use it for cards placed straight into a channel, which have no library template (contentTemplateId is all zeros). Pass this or templateId.",
  ),
  destDir: z.string().describe(
    "Destination directory. Created if missing; existing files are overwritten.",
  ),
  includeAssets: z.boolean().default(true).describe(
    "When true (default), follow JS/CSS references from index.html and download those too. When false, only fetches root files (manifest, schema, model, index.html, thumbnail.svg).",
  ),
});

const InspectChannelArgs = z.object({
  channelId: z.string().describe(
    "Appspace channel UUID (find via the channel's URL in the console, e.g. /channels/<UUID>).",
  ),
  includeContentModels: z.boolean().default(true).describe(
    "When true (default), fetches the deployed model.json for each card item in the playlist. Set false to skip and just return playlist metadata.",
  ),
  maxItems: z.number().int().positive().default(500).describe(
    "Stop after this many playlist items (a listResult record says whether more exist)",
  ),
});

const GetContentModelArgs = z.object({
  contentId: z.string().describe("Appspace content UUID"),
});

const UpdateTemplateArgs = z.object({
  id: z.string().describe("Card template instance ID"),
  cardTemplateTypeId: z.string().optional().describe(
    "ID of the underlying template type. Required by the PUT endpoint (full-replace); if omitted it is recovered from the existing instance's cardTemplateType.id. The existing template is always read first and merged, so fields you omit keep their current values.",
  ),
  name: z.string().optional(),
  model: z.record(z.string(), z.unknown()).optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  theme: z.record(z.string(), z.unknown()).optional(),
});

/**
 * `@dougschaefer/appspace-card` model — the custom card development lifecycle
 * for Appspace Cloud v3 plus channel/content inspection. Methods cover
 * scaffolding new card projects, validating the manifest/schema/model trio,
 * pulling existing cards from a tenant, packaging into an upload-ready zip,
 * registering and updating template instances via the libraries API, and
 * inspecting deployed channel content (the `inspectChannel` and
 * `getContentModel` methods read the per-instance model.json overrides that
 * a device's player actually consumes — distinct from the library template's
 * defaults).
 */
export const model = {
  type: "@dougschaefer/appspace-card",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "pullCard accepts contentUrl as an alternative to templateId, times out each request and caps download size (25 MiB per file, 200 MiB per pull); createTemplate is idempotent (an " +
        "existing same-named template of the type is returned, and the new record is read back by name since the API answers a boolean); updateTemplate merges the existing template before " +
        "its full-replace PUT; list methods and inspectChannel page with maxItems and write a listResult record with a truncated flag; the content-model CDN fallback no longer masks 401/403; " +
        "renderScreens keeps the Chromium sandbox unless running as root or SWAMP_CHROMIUM_NO_SANDBOX=1; build and renderScreens kill a subprocess that outlives its deadline (10 min " +
        "build, 60 s per screenshot; the subprocess runs in its own process group, which is killed whole (macOS/Linux; on Windows only the direct child is killed), " +
        "so a grandchild holding the pipes cannot outlast the deadline); " +
        "updateTemplate fails when the PUT answers false; new deleteTemplate (dry-run by default, live needs confirm:true, 404 = already gone); globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  checks: {
    "api-reachable": {
      description:
        "Verify the Appspace API is reachable and credentials are valid before creating or replacing card templates.",
      labels: ["live"],
      appliesTo: ["createTemplate", "updateTemplate", "deleteTemplate"],
      execute: async (context: CheckContext) => {
        try {
          await appspaceApi("/api/v3/users/me", context.globalArgs);
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Appspace API not reachable or credentials invalid: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
  resources: {
    listResult: listResultResource,
    templateDeletion: {
      description:
        "Planned (dry run) or applied card template delete: the template identified, the DELETE request, and whether it was sent or the template was already gone",
      schema: TemplateDeletionSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
    templateUpdate: {
      description:
        "Result of a card template update: the patch sent and the API response",
      schema: TemplateUpdateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    cardTemplateType: {
      description:
        "Registered card template type — the developer-uploaded card 'class' that instances are created from",
      schema: CardTemplateTypeSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    cardTemplate: {
      description:
        "Configured card template instance — references a cardTemplateType and stores the per-instance schema/model overrides",
      schema: CardTemplateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    cardBuild: {
      description: "Output of a card project's build command",
      schema: CardBuildSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    cardProject: {
      description:
        "Local card project on disk — directory containing manifest.json, schema.json, model.json, and the card's web app",
      schema: CardProjectSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    cardPackage: {
      description: "Built and zipped card ready to upload to Appspace",
      schema: CardPackageSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    cardPackageVerification: {
      description:
        "Upload-safety verdict for a built card .zip — confirms no swamp/vcs/OS internals or DB-type files (which Appspace rejects with a 500) and that the manifest-referenced files are present at the zip root.",
      schema: CardPackageVerificationSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    cardPull: {
      description:
        "Source files pulled from a card's templateUrl on the Appspace tenant — manifest, schema, model, index.html, and all referenced JS/CSS/asset bundles",
      schema: CardPullSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    cardScreenshots: {
      description:
        "Layout screenshots rendered from a card project's harness/ fixtures via a headless browser — for eyeballing spacing/alignment/responsive behavior without the Appspace runtime.",
      schema: CardScreenshotsSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    channel: {
      description:
        "Appspace channel — top-level container that publishes content to one or more devices. Has an associated playlist (1:1) of cards/articles.",
      schema: ChannelSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    channelPlaylistItem: {
      description:
        "Single item (card content, article, or media) in a channel's playlist. References a contentId whose deployed model.json holds the per-instance configured input values.",
      schema: ChannelPlaylistItemSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    contentModel: {
      description:
        "Deployed model.json for a content item — the live per-instance input values as the player sees them. Distinct from the library template's model.json defaults; this captures whatever a user (or the console editor) saved on the content.",
      schema: ContentModelSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    scaffold: {
      description:
        "Create a new Appspace card project at the given path: manifest.json, schema.json, array-form model.json, an index.html wired to CardAPI ($cardApi, subscribeModelUpdate, init, notifyOnLoad), a placeholder thumbnail, and SOURCES.md. Add console/cardapi.js (from a stock card via pullCard) and console/jquery-3.7.1.min.js before packaging; SOURCES.md says where to get them. Plain HTML/JS with no build step.",
      arguments: ScaffoldArgs,
      execute: async (
        args: z.infer<typeof ScaffoldArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("scaffold: creating card project {id} at {path}", {
          id: args.id,
          path: args.path,
        });
        await Deno.mkdir(args.path, { recursive: true });

        const manifest = MANIFEST_TEMPLATE(args.id, args.name, args.developer);
        await writeJson(`${args.path}/manifest.json`, manifest);
        await writeJson(`${args.path}/schema.json`, SCHEMA_TEMPLATE);
        await writeJson(`${args.path}/model.json`, MODEL_TEMPLATE);
        await Deno.writeTextFile(
          `${args.path}/index.html`,
          INDEX_HTML_TEMPLATE,
        );
        await Deno.writeTextFile(
          `${args.path}/thumbnail.svg`,
          THUMBNAIL_SVG,
        );
        await Deno.writeTextFile(
          `${args.path}/SOURCES.md`,
          SOURCES_MD_TEMPLATE,
        );
        await Deno.mkdir(`${args.path}/console`, { recursive: true });

        context.logger.info("Scaffolded card {id} at {path}", {
          id: args.id,
          path: args.path,
        });
        context.logger.info(
          "Before packaging, add {cardApi} and {jquery}; see SOURCES.md",
          { cardApi: CARD_API_SCRIPT, jquery: JQUERY_SCRIPT },
        );

        const handle = await context.writeResource(
          "cardProject",
          sanitizeId(args.id),
          {
            path: args.path,
            manifest,
            schemaValid: true,
            modelValid: true,
            warnings: [],
          },
        );
        return { dataHandles: [handle] };
      },
    },

    validate: {
      description:
        "Validate a card project's Big Three (manifest.json, schema.json, model.json) for required fields and consistency. Returns warnings without modifying files.",
      arguments: ValidateArgs,
      execute: async (
        args: z.infer<typeof ValidateArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("validate: checking card project at {path}", {
          path: args.path,
        });
        const manifest = await readJson(`${args.path}/manifest.json`);
        const schema = await readJson(`${args.path}/schema.json`);
        const modelJson = await readJson(`${args.path}/model.json`);

        const warnings = validateBigThree(manifest, schema, modelJson);

        if (warnings.length === 0) {
          context.logger.info("Card project at {path} validated cleanly", {
            path: args.path,
          });
        } else {
          context.logger.info("WARNING: found {n} validation warnings", {
            n: warnings.length,
          });
          for (const w of warnings) {
            context.logger.info("WARNING: {w}", { w });
          }
        }

        const handle = await context.writeResource(
          "cardProject",
          localInstanceName((manifest.Id as string) ?? args.path),
          {
            path: args.path,
            manifest,
            schemaValid: warnings.filter((w) => w.startsWith("schema.json"))
              .length === 0,
            modelValid: warnings.filter((w) => w.startsWith("model.json"))
              .length === 0,
            warnings,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    build: {
      description:
        "Run a build command in the card project directory (e.g., 'npm run build'). Skip for plain-HTML cards that need no build.",
      arguments: BuildArgs,
      execute: async (
        args: z.infer<typeof BuildArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("build: running {command} in {path}", {
          command: args.command,
          path: args.path,
        });
        const result = await exec(args.command, args.args, {
          cwd: args.path,
          timeoutMs: subprocessTimeouts.buildMs,
        });
        if (result.code !== 0) {
          throw new Error(
            `Build failed (exit ${result.code}):\n${result.stderr}\n${result.stdout}`,
          );
        }
        context.logger.info("Build succeeded in {path}", { path: args.path });
        const handle = await context.writeResource(
          "cardBuild",
          localInstanceName(args.path),
          {
            path: args.path,
            command: `${args.command} ${args.args.join(" ")}`,
            stdout: result.stdout,
            stderr: result.stderr,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    package: {
      description:
        "Package a card project into a .zip ready for upload to Appspace. Handles the 'zip contents not folder' gotcha by archiving entries with paths relative to the source dir. Run validate first.",
      arguments: PackageArgs,
      execute: async (
        args: z.infer<typeof PackageArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("package: zipping {sourceDir} into {zip}", {
          sourceDir: args.sourceDir,
          zip: args.outputZip,
        });
        const manifest = await readJson(`${args.sourceDir}/manifest.json`);

        const lastSlash = args.outputZip.lastIndexOf("/");
        if (lastSlash > 0) {
          await Deno.mkdir(args.outputZip.slice(0, lastSlash), {
            recursive: true,
          });
        }

        const excludeSet = new Set(args.excludeGlobs);
        const entries: Record<string, Uint8Array> = {};
        let fileCount = 0;

        async function walk(dir: string, relPrefix: string) {
          for await (const entry of Deno.readDir(dir)) {
            // Skip excluded names at ANY depth — swamp/vcs/OS junk (.swamp, .git,
            // node_modules, …) can nest in subfolders, not just the root. Also drop
            // DB-type files outright: Appspace's content service rejects them
            // ("File name [_extension_catalog.db] is not allowed due to invalid file
            // type") and 500s the whole save.
            if (excludeSet.has(entry.name)) continue;
            if (/\.db(-shm|-wal)?$/i.test(entry.name)) continue;
            const absPath = `${dir}/${entry.name}`;
            if (absPath === args.outputZip) continue;

            const relPath = relPrefix
              ? `${relPrefix}/${entry.name}`
              : entry.name;

            if (entry.isDirectory) {
              await walk(absPath, relPath);
            } else if (entry.isFile) {
              entries[relPath] = await Deno.readFile(absPath);
              fileCount += 1;
            }
          }
        }

        await walk(args.sourceDir, "");

        if (!entries["manifest.json"]) {
          throw new Error(
            `No manifest.json found at ${args.sourceDir}/manifest.json — refusing to package.`,
          );
        }

        // Self-check: never emit a zip Appspace will reject. Belt-and-suspenders
        // beyond the exclude list — catches anything that slips past it.
        const leaked = findForbiddenCardEntries(Object.keys(entries));
        if (leaked.length > 0) {
          throw new Error(
            `Refusing to package ${args.outputZip}: ${leaked.length} forbidden ` +
              `entr${
                leaked.length === 1 ? "y" : "ies"
              } would make Appspace reject ` +
              `the upload (e.g. swamp internals / .db files): ${
                leaked.join(", ")
              }. ` +
              `Remove these from ${args.sourceDir} (don't run swamp commands inside a card project).`,
          );
        }

        // Self-check: every .json entry must actually be valid JSON. Guards
        // against a bad fetch/curl (e.g. a 404 error page saved with a .json
        // extension) silently riding along into the bundle — the same failure
        // class as the forbidden-entry check above, just for corrupted content
        // instead of disallowed file types.
        const invalidJson: string[] = [];
        for (const [name, data] of Object.entries(entries)) {
          if (!name.endsWith(".json")) continue;
          try {
            JSON.parse(new TextDecoder().decode(data));
          } catch {
            invalidJson.push(name);
          }
        }
        if (invalidJson.length > 0) {
          throw new Error(
            `Refusing to package ${args.outputZip}: ${invalidJson.length} .json ` +
              `entr${
                invalidJson.length === 1 ? "y is" : "ies are"
              } not valid JSON ` +
              `(likely a saved error response or truncated fetch): ${
                invalidJson.join(", ")
              }. Remove or refetch these from ${args.sourceDir}.`,
          );
        }

        const zipped = zipSync(entries, { level: 6 });
        await Deno.writeFile(args.outputZip, zipped);

        const stat = await Deno.stat(args.outputZip);

        context.logger.info(
          "Packaged {fileCount} files into {zip} ({size} bytes)",
          {
            fileCount,
            zip: args.outputZip,
            size: stat.size,
          },
        );
        context.logger.info(
          "Next step: upload {zip} via the Appspace console — Library > Cards > Upload. The v3 API does not expose a card-template-type upload endpoint.",
          { zip: args.outputZip },
        );

        const handle = await context.writeResource(
          "cardPackage",
          sanitizeId(manifest.Id as string),
          {
            zipPath: args.outputZip,
            sizeBytes: stat.size,
            fileCount,
            manifestId: manifest.Id as string,
            manifestVersion: manifest.Version as string,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    verifyPackage: {
      description:
        "Gate a built card .zip before upload: fail if it contains swamp/vcs/OS internals or DB-type files (Appspace rejects .db with a 500), or is missing the files the manifest references (Schema/Model/Startup/Thumbnail) at the zip root. Throws on any violation so a build workflow stops before a bad upload. Run after `package`.",
      arguments: VerifyPackageArgs,
      execute: async (
        args: z.infer<typeof VerifyPackageArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("verifyPackage: checking {zip}", {
          zip: args.zipPath,
        });
        const bytes = await Deno.readFile(args.zipPath);
        const files = unzipSync(bytes);
        const names = Object.keys(files);

        const forbiddenEntries = findForbiddenCardEntries(names);

        // Required files = whatever the manifest points at, checked at the zip root
        // (the "contents not folder" layout package produces).
        const requiredChecked: string[] = ["manifest.json"];
        if (files["manifest.json"]) {
          try {
            const mf = JSON.parse(
              new TextDecoder().decode(files["manifest.json"]),
            );
            for (const key of ["Schema", "Model", "Startup", "Thumbnail"]) {
              const v = mf[key];
              if (typeof v === "string" && v && !requiredChecked.includes(v)) {
                requiredChecked.push(v);
              }
            }
          } catch {
            // manifest unparseable — flagged below as a missing/invalid required file
          }
        }
        const missingRequired = requiredChecked.filter((r) =>
          !names.includes(r)
        );

        // Also fail if the Startup HTML references a script/stylesheet that
        // isn't in the bundle. The manifest only names Schema/Model/Startup/
        // Thumbnail, so a card that shipped WITHOUT its platform bundles
        // (app-*.js, components/*, templates-*.js) still passed every check
        // above — but those 404 on the device, AngularJS never boots, and the
        // card renders blank. Parse index.html's <script src>/<link href> refs
        // to console/ and components/ (.js/.css only — images/fonts can be
        // loaded dynamically and be legitimately absent, e.g. splashscreens)
        // and require each to be present at the zip root.
        const missingReferencedAssets: string[] = [];
        let startupName = "index.html";
        if (files["manifest.json"]) {
          try {
            const mf = JSON.parse(
              new TextDecoder().decode(files["manifest.json"]),
            );
            if (typeof mf.Startup === "string" && mf.Startup) {
              startupName = mf.Startup;
            }
          } catch {
            // handled via missingRequired above
          }
        }
        if (files[startupName]) {
          const html = new TextDecoder().decode(files[startupName]);
          const refRe =
            /(?:src|href)\s*=\s*["']((?:\.\/)?(?:console|components)\/[^"']+\.(?:js|css))["']/gi;
          const seen = new Set<string>();
          let m: RegExpExecArray | null;
          while ((m = refRe.exec(html)) !== null) {
            const p = m[1].replace(/^\.\//, "");
            if (!seen.has(p)) {
              seen.add(p);
              if (!names.includes(p)) missingReferencedAssets.push(p);
            }
          }
        }

        const uploadSafe = forbiddenEntries.length === 0 &&
          missingRequired.length === 0 &&
          missingReferencedAssets.length === 0;

        const handle = await context.writeResource(
          "cardPackageVerification",
          localInstanceName(args.zipPath),
          {
            zipPath: args.zipPath,
            uploadSafe,
            fileCount: names.length,
            forbiddenEntries,
            missingRequired,
            missingReferencedAssets,
            requiredChecked,
          },
        );

        if (!uploadSafe) {
          const parts: string[] = [];
          if (forbiddenEntries.length) {
            parts.push(
              `forbidden entries Appspace will reject (${forbiddenEntries.length}): ${
                forbiddenEntries.join(", ")
              }`,
            );
          }
          if (missingRequired.length) {
            parts.push(
              `missing manifest-referenced files at zip root: ${
                missingRequired.join(", ")
              }`,
            );
          }
          if (missingReferencedAssets.length) {
            parts.push(
              `index.html references scripts/styles missing from the bundle (${missingReferencedAssets.length}) — the card will render BLANK on the device: ${
                missingReferencedAssets.join(", ")
              }. Copy the missing files into the card source (for example from a stock card pulled with pullCard) and package again.`,
            );
          }
          throw new Error(
            `Card package ${args.zipPath} is NOT upload-safe — ${
              parts.join("; ")
            }. Re-run package after cleaning the source (e.g. stray .swamp/ dirs).`,
          );
        }

        context.logger.info(
          "Card package {zip} is upload-safe: {n} files, 0 forbidden, all required present.",
          { zip: args.zipPath, n: names.length },
        );
        return { dataHandles: [handle] };
      },
    },

    renderScreens: {
      description:
        "Render a card project's harness HTML fixtures (in <sourceDir>/harness/*.html) to PNG screenshots at one or more viewport sizes via a headless browser. " +
        "Lets you check a card's layout/spacing/responsive behavior WITHOUT the Appspace runtime — each harness file is a static HTML page showing one of the card's screens with the card's real CSS. " +
        "Cards that depend on a per-instance model or a device session may not render in the console's template preview, so this is a way to check layout before upload. " +
        "Chromium keeps its sandbox unless the process runs as root or SWAMP_CHROMIUM_NO_SANDBOX=1. " +
        "Author the harness fixtures alongside the card and keep them in sync with the templates.",
      arguments: RenderScreensArgs,
      execute: async (
        args: z.infer<typeof RenderScreensArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "renderScreens: rendering harness fixtures in {dir}",
          { dir: args.sourceDir },
        );
        const harnessDir = `${args.sourceDir}/harness`;
        if (!(await pathExists(harnessDir))) {
          throw new Error(
            `No harness/ directory at ${harnessDir} — author one static HTML fixture per screen there first.`,
          );
        }
        const absHarness = await Deno.realPath(harnessDir);
        const htmls: string[] = [];
        for await (const entry of Deno.readDir(harnessDir)) {
          if (entry.isFile && entry.name.endsWith(".html")) {
            htmls.push(entry.name);
          }
        }
        if (htmls.length === 0) {
          throw new Error(`No .html fixtures found in ${harnessDir}.`);
        }
        htmls.sort();

        const sizes = (args.sizes && args.sizes.length)
          ? args.sizes
          : ["1920x1080", "3840x2160", "1080x1920"];
        const outputDir = args.outputDir ?? `${harnessDir}/screenshots`;
        await Deno.mkdir(outputDir, { recursive: true });
        const absOut = await Deno.realPath(outputDir);
        const bin = await resolveBrowserBin(args.browserBin);
        const sandboxFlags = chromiumSandboxFlags();

        const screenshots: {
          screen: string;
          size: string;
          path: string;
          rendered: boolean;
        }[] = [];
        for (const htmlName of htmls) {
          const screen = htmlName.replace(/\.html$/, "");
          for (const size of sizes) {
            const [w, h] = size.split("x");
            if (!w || !h) {
              throw new Error(`Invalid size "${size}" — expected WxH.`);
            }
            const out = `${absOut}/${screen}-${w}x${h}.png`;
            await exec(bin, [
              "--headless=new",
              "--disable-gpu",
              ...sandboxFlags,
              "--hide-scrollbars",
              "--force-device-scale-factor=1",
              `--screenshot=${out}`,
              `--window-size=${w},${h}`,
              `file://${absHarness}/${htmlName}`,
            ], { timeoutMs: subprocessTimeouts.renderMs });
            const rendered = await pathExists(out);
            screenshots.push({ screen, size, path: out, rendered });
            context.logger.info(
              "rendered {screen} @ {size} -> {ok}",
              { screen, size, ok: rendered ? out : "FAILED" },
            );
          }
        }

        const failed = screenshots.filter((s) => !s.rendered);
        const handle = await context.writeResource(
          "cardScreenshots",
          localInstanceName(args.sourceDir),
          {
            sourceDir: args.sourceDir,
            outputDir: absOut,
            browser: bin,
            sizes,
            screenshots,
          },
        );
        if (failed.length) {
          throw new Error(
            `Headless render produced no PNG for ${failed.length} of ${screenshots.length} screen/size combos (browser: ${bin}). Check the browser binary or set SWAMP_CHROMIUM_BIN.`,
          );
        }
        context.logger.info(
          "Rendered {n} screenshot(s) from {dir} to {out}",
          { n: screenshots.length, dir: harnessDir, out: absOut },
        );
        return { dataHandles: [handle] };
      },
    },

    listTemplateTypes: {
      description:
        "List all card template types installed on the Appspace tenant. Use the returned 'id' as cardTemplateTypeId when creating new template instances.",
      arguments: ListTemplateTypesArgs,
      execute: async (
        args: z.infer<typeof ListTemplateTypesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("listTemplateTypes: listing card template types");
        const { items: types, truncated } = await appspacePaged(
          "/api/v3/libraries/cardtemplatetypes",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} card template types", {
          count: types.length,
        });
        const handles = [];
        for (const t of types) {
          const handle = await context.writeResource(
            "cardTemplateType",
            sanitizeId((t.key as string) ?? (t.id as string)),
            t,
          );
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "listTemplateTypes", {
            count: types.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    listTemplates: {
      description:
        "List configured card template instances in the Appspace library.",
      arguments: ListTemplatesArgs,
      execute: async (
        args: z.infer<typeof ListTemplatesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "listTemplates: listing card templates (maxItems {maxItems})",
          { maxItems: args.maxItems },
        );
        const { items: templates, truncated } = await appspacePaged(
          "/api/v3/libraries/cardtemplates",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} card templates", {
          count: templates.length,
        });
        const handles = [];
        for (const t of templates) {
          const handle = await context.writeResource(
            "cardTemplate",
            templateInstanceName(t.id),
            t,
          );
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "listTemplates", {
            count: templates.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getTemplate: {
      description: "Get a single card template by ID.",
      arguments: GetTemplateArgs,
      execute: async (
        args: z.infer<typeof GetTemplateArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("getTemplate: reading card template {id}", {
          id: args.id,
        });
        const t = await appspaceApi(
          `/api/v3/libraries/cardtemplates/${encodeURIComponent(args.id)}`,
          context.globalArgs,
        ) as Record<string, unknown>;
        const handle = await context.writeResource(
          "cardTemplate",
          templateInstanceName(t.id ?? args.id),
          t,
        );
        context.logger.info("getTemplate: read card template {id} ({name})", {
          id: args.id,
          name: t.name ?? "",
        });
        return { dataHandles: [handle] };
      },
    },

    deleteTemplate: {
      description:
        "Delete a card template instance (DeleteCardTemplate, DELETE /api/v3/libraries/cardtemplates/{id}). Dry-run by default: reads the template and records what would be deleted. Live needs dryRun:false and confirm:true. A template that is already gone (404) counts as deleted.",
      arguments: DeleteTemplateArgs,
      execute: async (
        args: z.infer<typeof DeleteTemplateArgs>,
        context: MethodContext,
      ) => {
        const live = args.dryRun === false;
        context.logger.info(
          "deleteTemplate: card template {id} (dryRun={dryRun})",
          { id: args.id, dryRun: !live },
        );
        if (live && args.confirm !== true) {
          throw new Error(
            `Deleting card template ${args.id} needs confirm:true together with dryRun:false`,
          );
        }
        const path = `/api/v3/libraries/cardtemplates/${
          encodeURIComponent(args.id)
        }`;
        let existing: Record<string, unknown> | null = null;
        try {
          existing = await appspaceApi(path, context.globalArgs) as
            | Record<string, unknown>
            | null;
        } catch (e) {
          if (!isHttpStatus(e, 404)) throw e;
        }
        const typeId =
          (existing?.cardTemplateType as { id?: unknown } | undefined)
            ?.id;
        const record = {
          id: args.id,
          name: typeof existing?.name === "string" ? existing.name : null,
          cardTemplateTypeId: typeof typeId === "string" ? typeId : null,
          dryRun: !live,
          deleted: false,
          alreadyGone: existing === null,
          request: { method: "DELETE" as const, path },
          at: new Date().toISOString(),
        };
        if (existing === null) {
          context.logger.info(
            "deleteTemplate: card template {id} is already gone (404); nothing to delete",
            { id: args.id },
          );
        } else if (!live) {
          context.logger.info(
            "Dry run: would DELETE {path} ({name}); nothing sent",
            { path, name: record.name ?? "" },
          );
        } else {
          try {
            await appspaceApi(path, context.globalArgs, { method: "DELETE" });
            record.deleted = true;
          } catch (e) {
            if (!isHttpStatus(e, 404)) throw e;
            record.alreadyGone = true;
          }
          context.logger.info(
            "deleteTemplate: card template {id} {outcome}",
            {
              id: args.id,
              outcome: record.deleted ? "deleted" : "was already gone (404)",
            },
          );
        }
        const handle = await context.writeResource(
          "templateDeletion",
          `delete-${templateInstanceName(args.id)}`,
          record,
        );
        return { dataHandles: [handle] };
      },
    },

    createTemplate: {
      description:
        "Create a configured card template instance from a registered template type, idempotently: if a template of that type with the same name already exists it is returned unchanged (use updateTemplate to change it). The 'model' and 'schema' fields override the template type's defaults for this instance.",
      arguments: CreateTemplateArgs,
      execute: async (
        args: z.infer<typeof CreateTemplateArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "createTemplate: ensuring card template {name} of type {type}",
          { name: args.name, type: args.cardTemplateTypeId },
        );
        // Idempotent: a template of this type with this exact name is
        // returned as-is (converged) instead of creating a duplicate.
        const existing = await findTemplatesByName(
          context,
          args.name,
          args.cardTemplateTypeId,
        );
        if (existing.length > 1) {
          throw new Error(
            `${existing.length} card templates of type ${args.cardTemplateTypeId} are named "${args.name}" (${
              existing.map((t) => t.id).join(", ")
            }); refusing to guess. Rename or remove the duplicates.`,
          );
        }
        if (existing.length === 1) {
          context.logger.info(
            "Card template {name} already exists as {id}; not creating another (use updateTemplate to change it)",
            { name: args.name, id: existing[0].id as string },
          );
          const handle = await context.writeResource(
            "cardTemplate",
            templateInstanceName(existing[0].id),
            existing[0],
          );
          return { dataHandles: [handle] };
        }

        const body: Record<string, unknown> = {
          cardTemplateTypeId: args.cardTemplateTypeId,
          name: args.name,
        };
        if (args.model) body.model = args.model;
        if (args.schema) body.schema = args.schema;
        if (args.permissions) body.permissions = args.permissions;
        if (args.theme) body.theme = args.theme;

        // CreateCardTemplate (Libraries Service OpenAPI) answers a bare
        // boolean, not the new record, so the record is read back by name.
        const result = await appspaceApi(
          "/api/v3/libraries/cardtemplates",
          context.globalArgs,
          { method: "POST", body },
        );
        if (result === false) {
          throw new Error(
            `Appspace refused to create card template "${args.name}" (API answered false)`,
          );
        }
        const created = await findTemplatesByName(
          context,
          args.name,
          args.cardTemplateTypeId,
        );
        if (created.length !== 1) {
          throw new Error(
            `Created card template "${args.name}", but found ${created.length} templates with that name and type afterwards; run listTemplates to locate it`,
          );
        }
        context.logger.info("Created card template instance {id}: {name}", {
          id: created[0].id as string,
          name: args.name,
        });
        const handle = await context.writeResource(
          "cardTemplate",
          templateInstanceName(created[0].id),
          created[0],
        );
        return { dataHandles: [handle] };
      },
    },

    pullCard: {
      description:
        "Download a card's source files from its templateUrl on the Appspace tenant. Fetches manifest/schema/model/index.html plus every script and stylesheet referenced from index.html " +
        "(preserving the relative directory structure). NOTE: dynamically-loaded files (translations under console/lang/*, fonts/, console/react/*, SVG assets) are not statically referenced " +
        "so they won't be picked up — if pulling a customer-customized card to re-base, the bundle may be stripped. Warns when fewer than 50 files are pulled. Each request times out, and a " +
        "file over 25 MiB or a pull over 200 MiB in total fails the method. See README 'Card customization pitfalls'.",
      arguments: PullCardArgs,
      execute: async (
        args: z.infer<typeof PullCardArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("pullCard: pulling card source into {dest}", {
          dest: args.destDir,
        });
        if (!args.templateId === !args.contentUrl) {
          throw new Error("Pass exactly one of templateId or contentUrl.");
        }

        let rawUrl: string | undefined;
        if (args.contentUrl && !/^https:\/\//i.test(args.contentUrl)) {
          throw new Error("contentUrl must be an https:// URL");
        }
        if (args.contentUrl) {
          // A content item's URL points at its index.html; the card bundle
          // root is the containing directory, served the same way as a
          // template's (it redirects to the usercontent CDN).
          rawUrl = args.contentUrl.replace(/[^/]*$/, "");
        } else {
          // Resolve the templateUrl by getting the template record
          const template = await appspaceApi(
            `/api/v3/libraries/cardtemplates/${
              encodeURIComponent(args.templateId!)
            }`,
            context.globalArgs,
          ) as Record<string, unknown>;
          rawUrl = template.templateUrl as string | undefined;
          if (!rawUrl) {
            throw new Error(
              `Card template ${args.templateId} has no templateUrl; cannot pull source.`,
            );
          }
        }
        if (!rawUrl) throw new Error("No card bundle URL resolved");
        const templateUrl = rawUrl.endsWith("/") ? rawUrl : rawUrl + "/";
        // Content items have no template id; key the record by content id.
        const pullKey = args.templateId ??
          (args.contentUrl!.match(
            /\/contents\/[^/]+\/([^/]+)\//,
          )?.[1] ?? "content");

        await Deno.mkdir(args.destDir, { recursive: true });

        // Helper: fetch a file from templateUrl + relPath, write to destDir + relPath
        let totalBytes = 0;
        const fetchedFiles: string[] = [];

        async function pull(
          relPath: string,
          required: boolean,
        ): Promise<Uint8Array | null> {
          // relPath can come from the pulled index.html, which may be served
          // from any host when contentUrl is used. Refuse anything that could
          // write outside destDir or reach another origin.
          const segments = relPath.split(/[\\/]/);
          if (
            relPath.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(relPath) ||
            segments.some((s) => s === "..")
          ) {
            throw new Error(`Refusing unsafe card file path: ${relPath}`);
          }
          const url = new URL(
            templateUrl + relPath,
            context.globalArgs.baseUrl as string,
          );
          const resp = await fetch(url, {
            signal: AbortSignal.timeout(pullLimits.timeoutMs),
          });
          if (!resp.ok) {
            await resp.body?.cancel();
            if (required) {
              throw new Error(
                `Failed to fetch ${relPath}: ${resp.status} ${resp.statusText}`,
              );
            }
            return null;
          }
          const remaining = pullLimits.maxTotalBytes - totalBytes;
          const buf = await readCapped(
            resp,
            Math.min(pullLimits.maxFileBytes, remaining),
            relPath,
          );
          // Ensure parent dir exists
          const lastSlash = relPath.lastIndexOf("/");
          if (lastSlash > 0) {
            await Deno.mkdir(`${args.destDir}/${relPath.slice(0, lastSlash)}`, {
              recursive: true,
            });
          }
          await Deno.writeFile(`${args.destDir}/${relPath}`, buf);
          totalBytes += buf.length;
          fetchedFiles.push(relPath);
          return buf;
        }

        // Required root files
        for (const f of ["manifest.json", "schema.json", "model.json"]) {
          await pull(f, true);
        }
        const indexBytes = await pull("index.html", true);

        // Optional root files
        for (const f of ["thumbnail.svg", "thumbnail.png"]) {
          await pull(f, false);
        }

        if (args.includeAssets && indexBytes) {
          const indexHtml = new TextDecoder().decode(indexBytes);
          const refs = new Set<string>();

          // Match src="..." and href="..." (single or double quotes)
          const srcRe = /\s(?:src|href)\s*=\s*["']([^"']+)["']/gi;
          let m: RegExpExecArray | null;
          while ((m = srcRe.exec(indexHtml)) !== null) {
            const ref = m[1];
            // Skip absolute URLs and data URIs
            if (
              /^(?:https?:|data:|mailto:|#|\/\/)/i.test(ref) ||
              ref.startsWith("/")
            ) continue;
            // Skip the manifest webmanifest URL refs (handled separately)
            refs.add(ref);
          }

          context.logger.info(
            "Pulling {n} asset(s) referenced from index.html",
            { n: refs.size },
          );
          for (const ref of refs) {
            try {
              await pull(ref, false);
            } catch (e) {
              if (e instanceof DownloadLimitError) throw e;
              context.logger.info("WARNING: failed to fetch {ref}: {err}", {
                ref,
                err: (e as Error).message,
              });
            }
          }
        }

        context.logger.info(
          "Pulled {count} files ({size} bytes) into {dst}",
          { count: fetchedFiles.length, size: totalBytes, dst: args.destDir },
        );

        // Heuristic warning: customer-customized cards often strip dynamically
        // loaded files (translations, fonts, React components) that pullCard
        // can't see because they aren't referenced from index.html. A major
        // Appspace card type usually has 100+ entries in its full bundle —
        // anything noticeably thinner is likely a stripped customer variant.
        // See README "Card customization pitfalls".
        if (args.includeAssets && fetchedFiles.length < 50) {
          context.logger.info(
            "WARNING: pulled bundle has only {count} files — this looks like a stripped customer variant rather than a full Appspace card. Translations (console/lang/*.json), fonts (fonts/icomoon.*), React components (console/react/*.js), and SVG assets are typically loaded dynamically and won't be picked up by index.html scanning. For re-basing customizations, prefer downloading the official template type's full bundle from the Appspace console.",
            { count: fetchedFiles.length },
          );
        }

        const handle = await context.writeResource(
          "cardPull",
          sanitizeId(pullKey),
          {
            templateId: args.templateId ?? pullKey,
            destDir: args.destDir,
            templateUrl,
            files: fetchedFiles,
            totalBytes,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    inspectChannel: {
      description:
        "Probe an Appspace channel and return its metadata, every playlist item, and (when the item is a card) the deployed model.json with the live per-instance input values. Useful for debugging why a card configured in the Appspace console isn't behaving as expected — channel-level card content has its own model.json overrides separate from the library template's defaults, and the only authoritative way to see what a device is actually running with is to fetch that deployed model.",
      arguments: InspectChannelArgs,
      execute: async (
        args: z.infer<typeof InspectChannelArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("inspectChannel: inspecting channel {id}", {
          id: args.channelId,
        });
        const handles = [];

        const channel = await appspaceApi(
          `/api/v3/channeldirectory/${encodeURIComponent(args.channelId)}`,
          context.globalArgs,
        ) as Record<string, unknown>;

        const channelHandle = await context.writeResource(
          "channel",
          sanitizeId(args.channelId),
          channel,
        );
        handles.push(channelHandle);

        const { items, truncated } = await appspacePaged(
          `/api/v3/channelplaylist/${encodeURIComponent(args.channelId)}/items`,
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info(
          "Channel '{name}' ({id}) has {count} playlist item(s)",
          {
            name: (channel.name as string) ?? "?",
            id: args.channelId,
            count: items.length,
          },
        );

        for (const item of items) {
          const itemHandle = await context.writeResource(
            "channelPlaylistItem",
            sanitizeId(item.id as string),
            item,
          );
          handles.push(itemHandle);

          if (
            args.includeContentModels &&
            item.type === "Card" &&
            typeof item.contentURL === "string"
          ) {
            try {
              const modelHandle = await fetchAndStoreContentModel(
                item.contentId as string,
                item.contentURL as string,
                context,
              );
              if (modelHandle) handles.push(modelHandle);
            } catch (err) {
              if (isHttpStatus(err, 401) || isHttpStatus(err, 403)) {
                throw err;
              }
              context.logger.info(
                "WARNING: could not fetch deployed model.json for content {id}: {err}",
                { id: item.contentId as string, err: String(err) },
              );
            }
          }
        }

        handles.push(
          await writeListResult(context, "inspectChannel", {
            count: items.length,
            truncated,
            maxItems: args.maxItems,
            scope: args.channelId,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getContentModel: {
      description:
        "Fetch the deployed model.json for an Appspace content item — the live per-instance input values, NOT the library template defaults. Looks up the content via libraries/contents to resolve its current contentURL, then fetches the matching model.json. Use this to verify what configuration a device is actually running with when you only have a contentId.",
      arguments: GetContentModelArgs,
      execute: async (
        args: z.infer<typeof GetContentModelArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "getContentModel: reading deployed model for content {id}",
          { id: args.contentId },
        );
        const content = await appspaceApi(
          `/api/v3/libraries/contents/${encodeURIComponent(args.contentId)}`,
          context.globalArgs,
        ) as Record<string, unknown>;

        const contentURL = content.contentURL as string | undefined;
        if (!contentURL) {
          throw new Error(
            `Content ${args.contentId} has no contentURL — cannot resolve deployed model.json.`,
          );
        }

        const handle = await fetchAndStoreContentModel(
          args.contentId,
          contentURL,
          context,
        );
        if (!handle) {
          throw new Error(
            `Failed to fetch model.json for content ${args.contentId} (URL: ${contentURL})`,
          );
        }
        context.logger.info(
          "getContentModel: stored deployed model for content {id}",
          { id: args.contentId },
        );
        return { dataHandles: [handle] };
      },
    },

    updateTemplate: {
      description:
        "Update a configured card template instance (name, model overrides, schema overrides, theme). Reads the existing template and merges the fields you pass over it before the full-replace PUT, so omitted fields are preserved.",
      arguments: UpdateTemplateArgs,
      execute: async (
        args: z.infer<typeof UpdateTemplateArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("updateTemplate: updating card template {id}", {
          id: args.id,
        });
        // UpdateCardTemplateRequest (Libraries Service OpenAPI) is a full
        // replace that requires cardTemplateId and cardTemplateTypeId. Read
        // the existing template first and send it back with only the fields
        // the caller passed changed, so a name-only update cannot blank the
        // model, schema or permissions. (CardTemplate has no theme field, so
        // theme is sent only when the caller passes it.)
        const existing = await appspaceApi(
          `/api/v3/libraries/cardtemplates/${encodeURIComponent(args.id)}`,
          context.globalArgs,
        ) as Record<string, unknown> | null;
        if (!existing || typeof existing !== "object") {
          throw new Error(`Card template ${args.id} returned no record`);
        }
        let cardTemplateTypeId = args.cardTemplateTypeId;
        if (cardTemplateTypeId === undefined) {
          const recovered =
            (existing.cardTemplateType as { id?: unknown } | undefined)?.id;
          if (typeof recovered !== "string" || recovered === "") {
            throw new Error(
              `Card template ${args.id} has no cardTemplateType.id to recover; pass cardTemplateTypeId`,
            );
          }
          cardTemplateTypeId = recovered;
          context.logger.info(
            "Recovered cardTemplateTypeId {type} for template {id}",
            { type: recovered, id: args.id },
          );
        }
        const body: Record<string, unknown> = {
          cardTemplateId: args.id,
          cardTemplateTypeId,
        };
        const name = args.name ?? existing.name;
        if (typeof name === "string") body.name = name;
        const mergedModel = args.model ?? existing.model;
        if (isRecord(mergedModel)) body.model = mergedModel;
        const mergedSchema = args.schema ?? existing.schema;
        if (isRecord(mergedSchema)) body.schema = mergedSchema;
        if (Array.isArray(existing.permissions)) {
          body.permissions = existing.permissions;
        }
        if (args.theme !== undefined) body.theme = args.theme;

        const result = await appspaceApi(
          `/api/v3/libraries/cardtemplates/${encodeURIComponent(args.id)}`,
          context.globalArgs,
          { method: "PUT", body },
        );
        // UpdateCardTemplate answers a boolean (sometimes wrapped in an
        // ICommandResultOfBoolean). `false` means nothing was replaced.
        const refused = result === false ||
          (isRecord(result) &&
            (result.isSuccess === false || result.result === false));
        if (refused) {
          throw new Error(
            `Appspace refused to update card template ${args.id} (API answered ${
              JSON.stringify(result)
            }); nothing was recorded`,
          );
        }
        context.logger.info(
          "updateTemplate: replaced card template {id} (API answered {result})",
          { id: args.id, result: String(result) },
        );
        const handle = await context.writeResource(
          "templateUpdate",
          `update-${sanitizeId(args.id)}`,
          { id: args.id, patch: body, result },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};

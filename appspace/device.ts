import { z } from "npm:zod@4.3.6";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspacePaged,
  appspaceSinglePage,
  type CheckContext,
  CommandResultOfBooleanSchema,
  type DataHandle,
  instanceName,
  isHttpStatus,
  listResultResource,
  type MethodContext,
  sanitizeId,
  writeListResult,
} from "./_client.ts";

// Vendor shapes below follow the Device Service OpenAPI (BETA,
// /api/v3/devices/openapi). Entity objects keep `.passthrough()` because the
// service returns fields its spec does not list; see _client.ts.

/** `LocationDeviceStatus` (GET /api/v3/devices/devicestatuses items). */
const LocationDeviceStatusSchema = z.object({
  deviceId: z.string(),
  deviceName: z.string().nullish(),
  locationId: z.string().nullish(),
  locationName: z.string().nullish(),
  status: z.string().nullish(),
  statusTimestamp: z.string().nullish(),
}).passthrough();

const DeviceStatusesSchema = z.object({
  locationId: z.string(),
  includeSubLocation: z.boolean(),
  // The deviceIds filter applied client-side, or null when none was given.
  deviceIdsFilter: z.array(z.string()).nullable(),
  // Every LocationDeviceStatus item read across the PagedResultOf pages,
  // after the deviceIds filter. Paging counters are not re-invented here.
  statuses: z.array(LocationDeviceStatusSchema),
  // True when maxItems stopped the read before the last page.
  truncated: z.boolean(),
});

/** `DeviceIntegration` (GET /api/v3/devices/integrations items). */
const DeviceIntegrationSchema = z.object({
  id: z.string(),
  integrationId: z.string().nullish(),
  networkId: z.string().nullish(),
  type: z.string().nullish(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  channelId: z.string().nullish(),
  channelPlaybackMode: z.string().nullish(),
  channelPublishMode: z.string().nullish(),
  deviceGroupId: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
}).passthrough();

const DeviceIntegrationsSchema = z.object({
  // Items of every PagedResultOfDeviceIntegration page read.
  integrations: z.array(DeviceIntegrationSchema),
  truncated: z.boolean(),
});

const DeviceSyncSchema = z.object({
  deviceIds: z.array(z.string()),
  // POST /api/v3/devices/sync answers ICommandResultOfBoolean.
  result: CommandResultOfBooleanSchema.nullable(),
});

/** `TaskResponse` (GET /api/v3/devices/tasks/responses items). */
const TaskResponseSchema = z.object({
  id: z.string(),
  deviceId: z.string().nullish(),
  deviceType: z.string().nullish(),
  taskDeploymentId: z.string().nullish(),
  createdAt: z.string().nullish(),
  updatedAt: z.string().nullish(),
  raw: z.string().nullish(),
  transformed: z.string().nullish(),
  // TaskFileResponse entries; their shape is not needed by any method.
  files: z.array(z.record(z.string(), z.unknown())).nullish(),
}).passthrough();

const TaskResponsesSchema = z.object({
  deviceId: z.string(),
  taskClass: z.string(),
  responses: z.array(TaskResponseSchema),
  // GetDeviceTaskResponsesAsync answers a plain TaskResponse[] (no paging),
  // so this is false unless the server answers a paged envelope whose
  // page is full.
  truncated: z.boolean(),
});

const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  deviceType: z.string().optional(),
  locationId: z.string().nullable().optional(),
  locationName: z.string().nullable().optional(),
  groupId: z.string().nullable().optional(),
  groupName: z.string().nullable().optional(),
  status: z.string().optional(),
  appVersion: z.string().optional(),
  lastOnlineAt: z.string().optional(),
  channelId: z.string().nullable().optional(),
  channelName: z.string().nullable().optional(),
  ipAddress: z.string().optional(),
  macAddress: z.string().optional(),
  appUpdateStatus: z.string().optional(),
}).passthrough();

const DeviceGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
}).passthrough();

/**
 * One Player Property key without its value. Values can hold credentials, so
 * the default records carry only the key, its disabled flag and its origin.
 */
const PropertyKeySchema = z.object({
  key: z.string(),
  disabled: z.boolean().optional(),
  origin: z.object({
    id: z.string().optional(),
    type: z.string().optional(),
    isOverridden: z.boolean().optional(),
  }).optional(),
});

const DevicePropertiesSchema = z.object({
  deviceId: z.string(),
  keys: z.array(PropertyKeySchema),
  truncated: z.boolean(),
  // True when this run also wrote devicePropertyValues (includeValues).
  valuesIncluded: z.boolean(),
});

/** Property values, written only on request; every value is sensitive. */
const PropertyValuesMap = z.record(
  z.string(),
  z.string().meta({ sensitive: true }),
);

const DevicePropertyValuesSchema = z.object({
  deviceId: z.string(),
  values: PropertyValuesMap,
});

const LocationPropertyValuesSchema = z.object({
  locationId: z.string(),
  values: PropertyValuesMap,
});

const PropertyItemSchema = z.object({
  key: z.string(),
  value: z.unknown(),
  disabled: z.boolean().optional(),
  origin: z.object({
    id: z.string().optional(),
    type: z.string().optional(),
    isOverridden: z.boolean().optional(),
  }).passthrough().optional(),
}).passthrough();

const LocationPropertiesSchema = z.object({
  locationId: z.string(),
  keys: z.array(PropertyKeySchema),
  truncated: z.boolean(),
  valuesIncluded: z.boolean(),
});

// Player Properties live under the networks service, not /devices. The
// documented /api/v3/devices/{id}/properties answers 400 on every verb; the
// console reads and writes /api/v3/networks/devices/{id}/properties (device)
// and /api/v3/networks/{id}/properties (location). Captured 2026-10-08.
function devicePropertiesPath(deviceId: string): string {
  return `/api/v3/networks/devices/${encodeURIComponent(deviceId)}/properties`;
}

function locationPropertiesPath(locationId: string): string {
  return `/api/v3/networks/${encodeURIComponent(locationId)}/properties`;
}

const PROPERTY_PAGE_LIMIT = 999;

// The console reads properties in one 999-item page. A device or location
// with that many keys is implausible, but report it rather than drop keys.
async function readProperties(
  path: string,
  g: z.infer<typeof AppspaceGlobalArgsSchema>,
): Promise<{
  items: Array<z.infer<typeof PropertyItemSchema>>;
  truncated: boolean;
}> {
  const body = await appspaceApi(path, g, {
    params: {
      sort: "key",
      start: 0,
      limit: PROPERTY_PAGE_LIMIT,
      pagecount: PROPERTY_PAGE_LIMIT,
    },
  }) as { items?: Array<z.infer<typeof PropertyItemSchema>> };
  const items = body.items ?? [];
  return { items, truncated: items.length >= PROPERTY_PAGE_LIMIT };
}

async function mergeProperties(
  path: string,
  properties: Record<string, string>,
  g: z.infer<typeof AppspaceGlobalArgsSchema>,
): Promise<void> {
  await appspaceApi(path, g, {
    method: "PUT",
    body: {
      properties: Object.entries(properties).map(([key, value]) => ({
        key,
        value,
      })),
      mode: "Merge",
    },
  });
}

/** Where a property delete goes: the HTTP verb, path, query and body. */
export interface PropertyDeleteRequest {
  /** HTTP verb. */
  method: "POST" | "DELETE";
  /** API path. */
  path: string;
  /** Query parameters, when the key travels in the query string. */
  params?: Record<string, string>;
  /** JSON body, when the keys travel in the body. */
  body?: { keys: string[] };
}

/**
 * Refuse an empty key list or a blank key before anything is sent. A delete
 * aimed at the bare properties path without a key must never go out.
 */
function assertDeletableKeys(keys: string[]): void {
  if (keys.length === 0) {
    throw new Error("propertyNames must name at least one property key");
  }
  const blank = keys.filter((k) => k.trim() === "");
  if (blank.length > 0) {
    throw new Error("propertyNames must not contain blank keys");
  }
}

// Device property delete: `POST /api/v3/devices/{id}/properties/delete` with
// `{keys: [...]}`. The route is DeleteDevicePropertiesAsync in the Device
// Service OpenAPI (which omits the body); the `{keys}` body is the one the
// Appspace console sends. Note this route lives under /devices, while reads and
// merges use the /networks/devices path the console uses for those.
export function deviceDeleteRequests(
  deviceId: string,
  keys: string[],
): PropertyDeleteRequest[] {
  assertDeletableKeys(keys);
  return [{
    method: "POST",
    path: `/api/v3/devices/${encodeURIComponent(deviceId)}/properties/delete`,
    body: { keys: [...keys] },
  }];
}

// Location (network) property delete: the console removes one key per call
// with `DELETE /api/v3/networks/{id}/properties?key=<key>`. The key always
// travels in the query; assertDeletableKeys guarantees it is never empty.
export function locationDeleteRequests(
  locationId: string,
  keys: string[],
): PropertyDeleteRequest[] {
  assertDeletableKeys(keys);
  return keys.map((key) => ({
    method: "DELETE",
    path: locationPropertiesPath(locationId),
    params: { key },
  }));
}

async function sendDeletes(
  requests: PropertyDeleteRequest[],
  g: z.infer<typeof AppspaceGlobalArgsSchema>,
): Promise<void> {
  for (const r of requests) {
    await appspaceApi(r.path, g, {
      method: r.method,
      params: r.params,
      body: r.body,
    });
  }
}

// Keys plus origin only: a value can be an API credential, so values are
// never part of these records. `writePropertyRecords` writes them to the
// sensitive *PropertyValues spec only when the caller asks for them.
function propertyKeys(
  items: Array<z.infer<typeof PropertyItemSchema>>,
): Array<z.infer<typeof PropertyKeySchema>> {
  return items.map((i) => {
    const entry: z.infer<typeof PropertyKeySchema> = { key: i.key };
    if (typeof i.disabled === "boolean") entry.disabled = i.disabled;
    if (i.origin) {
      const origin: NonNullable<z.infer<typeof PropertyKeySchema>["origin"]> =
        {};
      if (typeof i.origin.id === "string") origin.id = i.origin.id;
      if (typeof i.origin.type === "string") origin.type = i.origin.type;
      if (typeof i.origin.isOverridden === "boolean") {
        origin.isOverridden = i.origin.isOverridden;
      }
      entry.origin = origin;
    }
    return entry;
  });
}

function propertyValues(
  items: Array<z.infer<typeof PropertyItemSchema>>,
): Record<string, string> {
  return Object.fromEntries(
    items.map((i) => [
      i.key,
      typeof i.value === "string" ? i.value : JSON.stringify(i.value ?? null),
    ]),
  );
}

/**
 * Write the keys-only properties record for a device or location and, when
 * `includeValues` is true, a separate sensitive values record.
 */
async function writePropertyRecords(
  context: MethodContext,
  target: "device" | "location",
  id: string,
  read: {
    items: Array<z.infer<typeof PropertyItemSchema>>;
    truncated: boolean;
  },
  includeValues: boolean,
): Promise<DataHandle[]> {
  const idField = target === "device" ? "deviceId" : "locationId";
  const handles: DataHandle[] = [];
  handles.push(
    await context.writeResource(`${target}Properties`, sanitizeId(id), {
      [idField]: id,
      keys: propertyKeys(read.items),
      truncated: read.truncated,
      valuesIncluded: includeValues,
    }),
  );
  if (includeValues) {
    handles.push(
      await context.writeResource(`${target}PropertyValues`, sanitizeId(id), {
        [idField]: id,
        values: propertyValues(read.items),
      }),
    );
  }
  context.logger.info(
    "Recorded {count} property keys for {target} {id} (values included {values})",
    { count: read.items.length, target, id, values: includeValues },
  );
  return handles;
}

const PropertyDeletionSchema = z.object({
  target: z.enum(["device", "location"]),
  id: z.string(),
  requestedKeys: z.array(z.string()),
  presentKeys: z.array(z.string()),
  missingKeys: z.array(z.string()),
  requests: z.array(z.object({
    method: z.enum(["POST", "DELETE"]),
    path: z.string(),
    params: z.record(z.string(), z.string()).optional(),
    body: z.object({ keys: z.array(z.string()) }).optional(),
  })),
  dryRun: z.boolean(),
  applied: z.boolean(),
  capturedAt: z.string(),
});

interface DeleteFlowOptions {
  target: "device" | "location";
  id: string;
  keys: string[];
  dryRun: boolean;
  readPath: string;
  plan: (id: string, keys: string[]) => PropertyDeleteRequest[];
}

/**
 * Shared delete flow: read the current properties, plan requests for the keys
 * that exist, and either record the plan (dry run) or send it and re-read.
 * Keys that are not present are reported in `missingKeys` and never sent.
 */
async function deletePropertiesFlow(
  context: MethodContext,
  o: DeleteFlowOptions,
): Promise<{ dataHandles: DataHandle[] }> {
  // Validate before any network call so a blank key fails fast.
  o.plan(o.id, o.keys);
  const before = await readProperties(o.readPath, context.globalArgs);
  const existing = new Set(before.items.map((i) => i.key));
  const presentKeys = o.keys.filter((k) => existing.has(k));
  const missingKeys = o.keys.filter((k) => !existing.has(k));
  const requests = presentKeys.length > 0 ? o.plan(o.id, presentKeys) : [];
  const apply = !o.dryRun && requests.length > 0;

  if (apply) {
    await sendDeletes(requests, context.globalArgs);
    context.logger.info("Deleted {count} properties on {target} {id}", {
      count: presentKeys.length,
      target: o.target,
      id: o.id,
    });
  } else {
    context.logger.info(
      "{mode}: {count} properties on {target} {id} would be deleted",
      {
        mode: o.dryRun ? "Dry run" : "Nothing to delete",
        count: presentKeys.length,
        target: o.target,
        id: o.id,
      },
    );
  }

  const handles: DataHandle[] = [];
  handles.push(
    await context.writeResource(
      "propertyDeletion",
      `${o.target}-${sanitizeId(o.id)}`,
      {
        target: o.target,
        id: o.id,
        requestedKeys: o.keys,
        presentKeys,
        missingKeys,
        requests: requests.map((r) => ({ ...r })),
        dryRun: o.dryRun,
        applied: apply,
        capturedAt: new Date().toISOString(),
      },
    ),
  );
  if (apply) {
    const after = await readProperties(o.readPath, context.globalArgs);
    handles.push(
      ...await writePropertyRecords(context, o.target, o.id, after, false),
    );
  }
  return { dataHandles: handles };
}

/**
 * A write this model would send, recorded instead of sent while dryRun is
 * true (the default for sendCommand and createTaskDeployment).
 */
const RequestPlanSchema = z.object({
  method: z.string(),
  path: z.string(),
  body: z.record(z.string(), z.unknown()),
  dryRun: z.literal(true),
  plannedAt: z.string(),
});

/**
 * Commands that restart, reset, power off, wipe or reconfigure a player.
 * The published Device Service OpenAPI declares no command list for
 * SendDeviceCommandAsync, so this is matched by name and errs wide.
 */
const DISRUPTIVE_COMMAND =
  /restart|reboot|reset|factory|shutdown|power|wipe|clear|reinstall|update|upgrade|firmware|config|unregister|deregister|format/i;

/** True when a command name is in the reboot/reset/reconfigure class. */
export function isDisruptiveCommand(command: string): boolean {
  return DISRUPTIVE_COMMAND.test(command);
}

const DeviceCommandSchema = z.object({
  deviceId: z.string(),
  command: z.string(),
  parameters: z.record(z.string(), z.unknown()),
  // SendDeviceCommandAsync answers 202 ICommandResultOfNegotiator; kept as
  // returned because the Negotiator result type is unresolved in the spec.
  result: z.unknown(),
  sentAt: z.string(),
});

const DeviceConfigurationSchema = z.object({
  deviceId: z.string(),
  configuration: z.unknown(),
});

const DeviceScreenCaptureSchema = z.object({
  deviceId: z.string(),
  capture: z.unknown(),
});

/** `DeploymentTarget` from the Device Service OpenAPI. */
const DeploymentTargetSchema = z.object({
  targetId: z.string(),
  targetName: z.string().nullish(),
  // Enum is unresolved (null) in the published spec; kept as returned.
  targetType: z.unknown(),
}).passthrough();

/**
 * `TaskDeployment` / `TaskDeploymentSummary` from the Device Service OpenAPI.
 * Vendor entity: documented fields declared, passthrough keeps the rest.
 */
const TaskDeploymentSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  taskTemplateId: z.string().nullish(),
  classificationId: z.string().nullish(),
  taskClass: z.unknown().optional(),
  isActive: z.boolean().nullish(),
  deploymentTargets: z.array(DeploymentTargetSchema).nullish(),
  updatedAt: z.string().nullish(),
}).passthrough();

const ListArgs = z.object({
  locationId: z.string().optional().describe(
    "Filter by location ID",
  ),
  groupId: z.string().optional().describe(
    "Filter by device group ID (sent as the documented GroupIds query parameter)",
  ),
  status: z.string().optional().describe(
    "Filter by status (Online, Offline, etc.; sent as the documented Statuses query parameter)",
  ),
  maxItems: z.number().optional().default(500).describe(
    "Maximum devices to return",
  ),
});

const GetArgs = z.object({
  id: z.string().describe("Device ID (UUID)"),
});

const GetStatusesArgs = z.object({
  locationId: z.string().describe(
    "Location (network) ID. The API answers 400 'A location must be specified' without one.",
  ),
  includeSubLocation: z.boolean().default(true).describe(
    "Include devices in child locations",
  ),
  deviceIds: z.array(z.string()).optional().describe(
    "Optional device IDs to keep; filtered client-side because the API has no device filter",
  ),
  maxItems: z.number().int().positive().default(1000).describe(
    "Maximum statuses to read",
  ),
});

const IncludeValuesArg = z.boolean().default(false).describe(
  "When true, also write the property values to the sensitive *PropertyValues spec (vault-backed). Default false: only keys and origin are recorded, because values can hold credentials.",
);

const GetPropertiesArgs = z.object({
  deviceId: z.string().describe("Device ID"),
  includeValues: IncludeValuesArg,
});

const SetPropertiesArgs = z.object({
  deviceId: z.string().describe("Device ID"),
  properties: z.record(z.string(), z.string().meta({ sensitive: true }))
    .describe(
      "Map of property key → value",
    ),
  includeValues: IncludeValuesArg,
});

const DryRunArg = z.boolean().default(true).describe(
  "When true (the default), report the delete requests that would be sent and change nothing. Set false to delete.",
);

const DeletePropertiesArgs = z.object({
  deviceId: z.string().describe("Device ID"),
  propertyNames: z.array(z.string()).min(1).describe(
    "Property keys to delete from the device itself (inherited location or account values are not touched)",
  ),
  dryRun: DryRunArg,
});

const DeleteLocationPropertiesArgs = z.object({
  locationId: z.string().describe("Location (network) ID"),
  propertyNames: z.array(z.string()).min(1).describe(
    "Property keys to delete from the location",
  ),
  dryRun: DryRunArg,
});

const GetLocationPropertiesArgs = z.object({
  locationId: z.string().describe("Location (network) ID"),
  includeValues: IncludeValuesArg,
});

const SetLocationPropertiesArgs = z.object({
  locationId: z.string().describe("Location (network) ID"),
  properties: z.record(z.string(), z.string().meta({ sensitive: true }))
    .describe(
      "Map of property key → value",
    ),
  includeValues: IncludeValuesArg,
});

const SendCommandArgs = z.object({
  deviceId: z.string().describe("Device ID"),
  command: z.string().describe(
    "Command name (e.g., 'restart', 'reload', 'screenshot')",
  ),
  parameters: z.record(z.string(), z.unknown()).optional().describe(
    "Optional command parameters",
  ),
  dryRun: z.boolean().default(true).describe(
    "Default true: record the exact request in deviceCommandPlan and send nothing. Pass false to send.",
  ),
  confirm: z.boolean().default(false).describe(
    "Required true to send a reboot/reset/power/reconfigure-class command (e.g. restart, reset, update) live",
  ),
});

const GetConfigurationArgs = z.object({
  deviceId: z.string().describe("Device ID"),
});

const ScreenCaptureArgs = z.object({
  deviceId: z.string().describe("Device ID"),
});

const ListGroupsArgs = z.object({
  maxItems: z.number().int().positive().default(1000).describe(
    "Maximum device groups to return",
  ),
});

const SyncArgs = z.object({
  deviceIds: z.array(z.string()).describe("Device IDs to sync"),
});

const ListIntegrationsArgs = z.object({
  maxItems: z.number().int().positive().default(1000).describe(
    "Maximum integrations to return",
  ),
});

// QueryTaskDeploymentsAsync (GET /api/v3/devices/tasks/deployments): taskClass
// is required; targetId/targetType/status filter; start/limit page.
const ListTaskDeploymentsArgs = z.object({
  taskClass: z.string().describe(
    "Deployed task class (required by the API), e.g. advanced, monitoring, configuration",
  ),
  targetId: z.string().optional().describe(
    "Deployment target ID (location, device or device group)",
  ),
  targetType: z.string().optional().describe(
    "Deployment target type, as the API spells it (e.g. system, location)",
  ),
  status: z.string().optional().describe("Filter on summary status"),
  maxItems: z.number().int().positive().default(500).describe(
    "Maximum deployments to return",
  ),
});

const CreateTaskDeploymentArgs = z.object({
  taskTemplateId: z.string().describe("Task template ID to deploy"),
  targetType: z.enum(["device", "deviceGroup", "location"]).describe(
    "What to target",
  ),
  targetIds: z.array(z.string()).describe("IDs of targets"),
  scheduledAt: z.string().optional().describe(
    "ISO 8601 datetime to schedule the deployment (defaults to immediate)",
  ),
  dryRun: z.boolean().default(true).describe(
    "Default true: record the exact request in taskDeploymentPlan and deploy nothing. Pass false to deploy to real devices.",
  ),
});

// GetDeviceTaskResponsesAsync: deviceId and taskClass are both required.
const GetTaskResponsesArgs = z.object({
  deviceId: z.string().describe("Device ID"),
  taskClass: z.string().describe(
    "Task class (required by the API), e.g. advanced, monitoring, configuration",
  ),
});

/** Instance name for a device: label plus id suffix (names are not unique). */
function deviceName(d: Record<string, unknown>): string {
  return instanceName(d.name, d.id);
}

/** Unwrap an ICommandResultOf<T> envelope; pass a bare entity through. */
function unwrapCommandResult(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  if ("isSuccess" in o && "result" in o) {
    const r = o.result;
    return r && typeof r === "object" ? r as Record<string, unknown> : null;
  }
  return o;
}

/**
 * Page QueryTaskDeploymentsAsync. Its answer is IQueryResultOf
 * TaskDeploymentSummary[] (items under `result`) even though it takes
 * start/limit, so appspacePaged (which reads `items`) does not fit. Asks for
 * one item past maxItems to report truncation honestly.
 */
async function readTaskDeployments(
  g: z.infer<typeof AppspaceGlobalArgsSchema>,
  filters: Record<string, string | undefined>,
  maxItems: number,
): Promise<{ items: Array<Record<string, unknown>>; truncated: boolean }> {
  const pageSize = 100;
  const results: Array<Record<string, unknown>> = [];
  let start = 0;
  while (results.length <= maxItems) {
    const limit = Math.min(pageSize, maxItems + 1 - results.length);
    const body = await appspaceApi(
      "/api/v3/devices/tasks/deployments",
      g,
      { params: { ...filters, start, limit } },
    ) as
      | {
        result?: Array<Record<string, unknown>> | null;
        items?: Array<Record<string, unknown>> | null;
      }
      | null;
    const page = body?.result ?? body?.items ?? [];
    if (page.length === 0) break;
    results.push(...page);
    if (page.length < limit) break;
    start += page.length;
  }
  if (results.length > maxItems) {
    return { items: results.slice(0, maxItems), truncated: true };
  }
  return { items: results, truncated: false };
}

/**
 * `@dougschaefer/appspace-device` model — manage Appspace player devices on
 * a tenant. Covers listing, status reporting, Player Properties on devices
 * and locations (get/set/delete; keys and origins are recorded, values only
 * with includeValues; CardAPI matches keys case-insensitively), one-shot
 * commands, pre-deployed integrations, and task deployments with response
 * reads. sendCommand, createTaskDeployment and the property deletes are
 * dry-run by default; reboot/reset-class commands also need confirm:true.
 */
export const model = {
  type: "@dougschaefer/appspace-device",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "deleteProperties now deletes (dry-run by default) and deleteLocationProperties is new; getStatuses requires locationId and filters deviceIds client-side. " +
        "deviceProperties/locationProperties now record keys and origin only (no values); pass includeValues:true to also write the sensitive devicePropertyValues/locationPropertyValues " +
        "specs. deviceStatuses, deviceIntegrations and taskResponses hold item arrays plus a truncated flag instead of a re-built paged envelope. list/listGroups instance names carry an id " +
        "suffix. list sends the documented LocationId/GroupIds/Statuses filters; getStatuses and listGroups send one GET (no start/limit, which the spec does not declare) and read truncation from the envelope; screenCapture reads the documented /api/v3/devices/{id}/screencapture; " +
        "createTaskDeployment sends the required taskId query, fails on 409 (no read-back) and fails when a live answer has no deployment id; sync is gated by the api-reachable check. " +
        "sendCommand and createTaskDeployment are dry-run by default (pass dryRun:false; reboot/reset/reconfigure-class commands also need confirm:true). listTaskDeployments takes the API's taskClass (required)/targetId/targetType filters; getTaskResponses requires taskClass. Every list writes a listResult record. " +
        "globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    taskResponses: {
      description: "Task responses reported by a device",
      schema: TaskResponsesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceIntegrations: {
      description: "Integrations pre-deployed to devices",
      schema: DeviceIntegrationsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceSync: {
      description: "Result of a device sync request",
      schema: DeviceSyncSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceStatuses: {
      description: "Online/offline status for the tenant's devices",
      schema: DeviceStatusesSchema,
      lifetime: "1d",
      garbageCollection: 10,
    },
    device: {
      description:
        "Appspace-managed display device with location, group, channel, and runtime status",
      schema: DeviceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceGroup: {
      description: "Group of Appspace devices for batch operations",
      schema: DeviceGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceProperties: {
      description:
        "Player Property keys and origins a device resolves (values are not recorded here)",
      schema: DevicePropertiesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    devicePropertyValues: {
      description:
        "Player Property values for a device, written only with includeValues; every value is sensitive and stored in the vault",
      schema: DevicePropertyValuesSchema,
      sensitiveOutput: true,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    locationPropertyValues: {
      description:
        "Player Property values for a location, written only with includeValues; every value is sensitive and stored in the vault",
      schema: LocationPropertyValuesSchema,
      sensitiveOutput: true,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listResult: listResultResource,
    propertyDeletion: {
      description:
        "Planned or applied Player Property delete for a device or location: the keys found, the requests built, and whether they were sent",
      schema: PropertyDeletionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    locationProperties: {
      description:
        "Player Property keys and origins defined on a location (network); devices in the location inherit them (values are not recorded here)",
      schema: LocationPropertiesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceCommandPlan: {
      description:
        "Dry-run of sendCommand: the exact request that would be sent (nothing was sent)",
      schema: RequestPlanSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    taskDeploymentPlan: {
      description:
        "Dry-run of createTaskDeployment: the exact request that would be sent (nothing was deployed)",
      schema: RequestPlanSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    deviceCommand: {
      description: "Result of a one-shot command sent to a device",
      schema: DeviceCommandSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceConfiguration: {
      description: "Runtime configuration the player reports for a device",
      schema: DeviceConfigurationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deviceScreenCapture: {
      description: "Latest screen capture metadata (image URL) for a device",
      schema: DeviceScreenCaptureSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    taskDeployment: {
      description:
        "Task deployed to a device, group, or location (firmware update, command, etc.)",
      schema: TaskDeploymentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  checks: {
    "api-reachable": {
      description:
        "Verify the Appspace API is reachable and credentials are valid before executing impactful device operations.",
      labels: ["live"],
      appliesTo: [
        "sendCommand",
        "createTaskDeployment",
        "sync",
        "setProperties",
        "setLocationProperties",
        "deleteProperties",
        "deleteLocationProperties",
      ],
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

  methods: {
    list: {
      description:
        "Query devices with optional filtering. Pages through results automatically and records whether maxItems truncated the list.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing devices (maxItems {max})", {
          max: args.maxItems,
        });
        // QueryDevicesAsync (GET /api/v3/devices) documents LocationId,
        // GroupIds and Statuses (comma-separated strings) plus start/limit.
        const params: Record<string, string | number> = {};
        if (args.locationId) params.LocationId = args.locationId;
        if (args.groupId) params.GroupIds = args.groupId;
        if (args.status) params.Statuses = args.status;

        const { items: devices, truncated } = await appspacePaged(
          "/api/v3/devices",
          context.globalArgs,
          { params, maxItems: args.maxItems },
        );

        context.logger.info("Found {count} devices", { count: devices.length });

        const handles: DataHandle[] = [];
        for (const d of devices) {
          handles.push(
            await context.writeResource("device", deviceName(d), d),
          );
        }
        handles.push(
          await writeListResult(context, "list", {
            count: devices.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get details for a specific device by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting device {id}", { id: args.id });
        const device = await appspaceApi(
          `/api/v3/devices/${encodeURIComponent(args.id)}`,
          context.globalArgs,
        ) as Record<string, unknown>;

        const handle = await context.writeResource(
          "device",
          deviceName({ id: args.id, ...device }),
          device,
        );
        context.logger.info("Recorded device {id} as {name}", {
          id: args.id,
          name: handle.name,
        });
        return { dataHandles: [handle] };
      },
    },

    getStatuses: {
      description:
        "Query live status for devices (online/offline, sync state, etc.).",
      arguments: GetStatusesArgs,
      execute: async (
        args: z.infer<typeof GetStatusesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading device statuses for location {loc}", {
          loc: args.locationId,
        });
        // The Device Service OpenAPI declares no query parameters for this
        // operation, but the API requires a location: without `locationId`
        // it answers 400 "A location must be specified" (verified
        // 2026-12-14). `locationId` + `includeSubLocation` are what the
        // Appspace console sends. There is no device filter, so `deviceIds`
        // (formerly sent as an undeclared parameter) is applied here.
        const includeSubLocation = args.includeSubLocation ?? true;
        // GetDeviceStatus declares no start/limit either, so one GET is
        // sent and truncation is read from the PagedResult envelope.
        const { items, truncated } = await appspaceSinglePage(
          "/api/v3/devices/devicestatuses",
          context.globalArgs,
          {
            params: {
              locationId: args.locationId,
              includeSubLocation: String(includeSubLocation),
            },
            maxItems: args.maxItems ?? 1000,
          },
        );
        const wanted = args.deviceIds && args.deviceIds.length > 0
          ? new Set(args.deviceIds)
          : null;
        const kept = wanted
          ? items.filter((i) => wanted.has(String(i.deviceId)))
          : items;
        if (truncated) {
          context.logger.info(
            "WARNING: device statuses for {loc} are incomplete (server page or maxItems {max}); more exist",
            { loc: args.locationId, max: args.maxItems ?? 1000 },
          );
        }
        const handle = await context.writeResource(
          "deviceStatuses",
          sanitizeId(`device-statuses-${args.locationId}`),
          {
            locationId: args.locationId,
            includeSubLocation,
            deviceIdsFilter: wanted ? [...wanted] : null,
            statuses: kept,
            truncated,
          },
        );
        context.logger.info(
          "Recorded {count} device statuses for location {loc} (truncated {truncated})",
          { count: kept.length, loc: args.locationId, truncated },
        );
        return { dataHandles: [handle] };
      },
    },

    getProperties: {
      description:
        "Get every Player Property key a device resolves, including ones inherited from its location or the account. Each key's origin.type says where it comes from (Device, Network, or the account default). Values are recorded only with includeValues:true, in the sensitive devicePropertyValues spec.",
      arguments: GetPropertiesArgs,
      execute: async (
        args: z.infer<typeof GetPropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading properties for device {id}", {
          id: args.deviceId,
        });
        const read = await readProperties(
          devicePropertiesPath(args.deviceId),
          context.globalArgs,
        );
        return {
          dataHandles: await writePropertyRecords(
            context,
            "device",
            args.deviceId,
            read,
            args.includeValues === true,
          ),
        };
      },
    },

    setProperties: {
      description:
        "Add or update Player Properties on a device (merge — properties not named are left alone). Keys keep the casing you send; cards match ${property.<key>} case-insensitively. Records keys only unless includeValues is true.",
      arguments: SetPropertiesArgs,
      execute: async (
        args: z.infer<typeof SetPropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Merging {count} properties on device {id}", {
          count: Object.keys(args.properties).length,
          id: args.deviceId,
        });
        await mergeProperties(
          devicePropertiesPath(args.deviceId),
          args.properties,
          context.globalArgs,
        );
        context.logger.info("Merged {count} properties on device {id}", {
          count: Object.keys(args.properties).length,
          id: args.deviceId,
        });
        const read = await readProperties(
          devicePropertiesPath(args.deviceId),
          context.globalArgs,
        );
        return {
          dataHandles: await writePropertyRecords(
            context,
            "device",
            args.deviceId,
            read,
            args.includeValues === true,
          ),
        };
      },
    },

    deleteProperties: {
      description:
        "Remove Player Properties set on a device (POST /api/v3/devices/{id}/properties/delete). Dry-run by default: writes the planned request to `propertyDeletion` and changes nothing until dryRun is false. Values the device inherits from its location or the account are not affected.",
      arguments: DeletePropertiesArgs,
      execute: async (
        args: z.infer<typeof DeletePropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Deleting {count} properties on device {id} (dryRun {dryRun})",
          {
            count: args.propertyNames.length,
            id: args.deviceId,
            dryRun: args.dryRun !== false,
          },
        );
        return await deletePropertiesFlow(context, {
          target: "device",
          id: args.deviceId,
          keys: args.propertyNames,
          dryRun: args.dryRun !== false,
          readPath: devicePropertiesPath(args.deviceId),
          plan: deviceDeleteRequests,
        });
      },
    },

    deleteLocationProperties: {
      description:
        "Remove Player Properties defined on a location (DELETE /api/v3/networks/{id}/properties?key=..., one call per key). Dry-run by default: writes the planned requests to `propertyDeletion` and changes nothing until dryRun is false.",
      arguments: DeleteLocationPropertiesArgs,
      execute: async (
        args: z.infer<typeof DeleteLocationPropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Deleting {count} properties on location {id} (dryRun {dryRun})",
          {
            count: args.propertyNames.length,
            id: args.locationId,
            dryRun: args.dryRun !== false,
          },
        );
        return await deletePropertiesFlow(context, {
          target: "location",
          id: args.locationId,
          keys: args.propertyNames,
          dryRun: args.dryRun !== false,
          readPath: locationPropertiesPath(args.locationId),
          plan: locationDeleteRequests,
        });
      },
    },

    getLocationProperties: {
      description:
        "Get the Player Property keys defined on a location (network). Devices assigned to the location inherit them unless they override the key. Values are recorded only with includeValues:true, in the sensitive locationPropertyValues spec.",
      arguments: GetLocationPropertiesArgs,
      execute: async (
        args: z.infer<typeof GetLocationPropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading properties for location {id}", {
          id: args.locationId,
        });
        const read = await readProperties(
          locationPropertiesPath(args.locationId),
          context.globalArgs,
        );
        return {
          dataHandles: await writePropertyRecords(
            context,
            "location",
            args.locationId,
            read,
            args.includeValues === true,
          ),
        };
      },
    },

    setLocationProperties: {
      description:
        "Add or update Player Properties on a location (merge). Every device in the location inherits them unless it overrides the key. Records keys only unless includeValues is true.",
      arguments: SetLocationPropertiesArgs,
      execute: async (
        args: z.infer<typeof SetLocationPropertiesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Merging {count} properties on location {id}", {
          count: Object.keys(args.properties).length,
          id: args.locationId,
        });
        await mergeProperties(
          locationPropertiesPath(args.locationId),
          args.properties,
          context.globalArgs,
        );
        context.logger.info("Merged {count} properties on location {id}", {
          count: Object.keys(args.properties).length,
          id: args.locationId,
        });
        const read = await readProperties(
          locationPropertiesPath(args.locationId),
          context.globalArgs,
        );
        return {
          dataHandles: await writePropertyRecords(
            context,
            "location",
            args.locationId,
            read,
            args.includeValues === true,
          ),
        };
      },
    },

    sendCommand: {
      description:
        "Send a command to a device (restart, reload, screenshot, etc.). Available commands depend on device type. Dry-run by default: records the request in deviceCommandPlan; pass dryRun:false to send. Reboot/reset/power/reconfigure-class commands also need confirm:true.",
      arguments: SendCommandArgs,
      execute: async (
        args: z.infer<typeof SendCommandArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "sendCommand {cmd} to device {id} (dryRun={dryRun})",
          {
            cmd: args.command,
            id: args.deviceId,
            dryRun: args.dryRun !== false,
          },
        );
        const disruptive = isDisruptiveCommand(args.command);
        if (args.dryRun === false && disruptive && args.confirm !== true) {
          throw new Error(
            `Command "${args.command}" restarts, resets or reconfigures the device; pass confirm:true together with dryRun:false to send it`,
          );
        }
        const path = `/api/v3/devices/${
          encodeURIComponent(args.deviceId)
        }/command`;
        if (args.dryRun !== false) {
          context.logger.info(
            "Dry run: would POST {path} with command {cmd}{note}; nothing sent",
            {
              path,
              cmd: args.command,
              note: disruptive ? " (needs confirm:true to send)" : "",
            },
          );
          const handle = await context.writeResource(
            "deviceCommandPlan",
            sanitizeId(`cmd-${args.command}-${args.deviceId}`),
            {
              method: "POST",
              path,
              body: {
                command: args.command,
                parameters: args.parameters ?? {},
              },
              dryRun: true,
              plannedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info("Sending command {cmd} to device {id}", {
          cmd: args.command,
          id: args.deviceId,
        });
        // SendDeviceCommandAsync: POST /api/v3/devices/{deviceid}/command,
        // answering 202 ICommandResultOfNegotiator. The published OpenAPI
        // declares no request body for it; `{command, parameters}` is the
        // body this model has always sent and is not spec-verified.
        const parameters = args.parameters ?? {};
        const result = await appspaceApi(
          path,
          context.globalArgs,
          {
            method: "POST",
            body: { command: args.command, parameters },
          },
        );
        context.logger.info("Sent command {cmd} to device {id}", {
          cmd: args.command,
          id: args.deviceId,
        });
        const handle = await context.writeResource(
          "deviceCommand",
          sanitizeId(`cmd-${args.command}-${args.deviceId}`),
          {
            deviceId: args.deviceId,
            command: args.command,
            parameters,
            result,
            sentAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    getConfiguration: {
      description: "Get the runtime configuration for a device.",
      arguments: GetConfigurationArgs,
      execute: async (
        args: z.infer<typeof GetConfigurationArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading configuration for device {id}", {
          id: args.deviceId,
        });
        const config = await appspaceApi(
          `/api/v3/devices/${encodeURIComponent(args.deviceId)}/configuration`,
          context.globalArgs,
        );
        const handle = await context.writeResource(
          "deviceConfiguration",
          `config-${sanitizeId(args.deviceId)}`,
          { deviceId: args.deviceId, configuration: config },
        );
        context.logger.info("Recorded configuration for device {id}", {
          id: args.deviceId,
        });
        return { dataHandles: [handle] };
      },
    },

    screenCapture: {
      description:
        "Get the latest screen capture URL for a device (only available for devices with screencapture capability).",
      arguments: ScreenCaptureArgs,
      execute: async (
        args: z.infer<typeof ScreenCaptureArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading screen capture for device {id}", {
          id: args.deviceId,
        });
        // GetDeviceScreenCaptureAsync: GET /api/v3/devices/{deviceid}/
        // screencapture answers 200 ScreenCapture, or 204 when the device
        // has no capture yet (recorded as capture: null).
        const capture = await appspaceApi(
          `/api/v3/devices/${encodeURIComponent(args.deviceId)}/screencapture`,
          context.globalArgs,
        );
        const handle = await context.writeResource(
          "deviceScreenCapture",
          `screen-${sanitizeId(args.deviceId)}`,
          { deviceId: args.deviceId, capture },
        );
        context.logger.info(
          capture === null
            ? "Device {id} has no screen capture yet (204)"
            : "Recorded screen capture for device {id}",
          { id: args.deviceId },
        );
        return { dataHandles: [handle] };
      },
    },

    listGroups: {
      description: "List all device groups.",
      arguments: ListGroupsArgs,
      execute: async (
        args: z.infer<typeof ListGroupsArgs>,
        context: MethodContext,
      ) => {
        const maxItems = args.maxItems ?? 1000;
        context.logger.info("Listing device groups (maxItems {max})", {
          max: maxItems,
        });
        // GetDeviceGroupsAsync declares no paging parameters: one GET, and
        // truncation is read from the envelope.
        const { items: groups, truncated } = await appspaceSinglePage(
          "/api/v3/devices/devicegroups",
          context.globalArgs,
          { maxItems },
        );
        context.logger.info("Found {count} device groups", {
          count: groups.length,
        });
        const handles: DataHandle[] = [];
        for (const g of groups) {
          handles.push(
            await context.writeResource(
              "deviceGroup",
              instanceName(g.name, g.id),
              g,
            ),
          );
        }
        handles.push(
          await writeListResult(context, "listGroups", {
            count: groups.length,
            truncated,
            maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    sync: {
      description:
        "Trigger a content sync on one or more devices (push channel/playlist updates).",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Requesting sync on {count} devices", {
          count: args.deviceIds.length,
        });
        const result = await appspaceApi(
          "/api/v3/devices/sync",
          context.globalArgs,
          { method: "POST", body: { deviceIds: args.deviceIds } },
        );
        context.logger.info("Triggered sync on {count} devices", {
          count: args.deviceIds.length,
        });
        const handle = await context.writeResource(
          "deviceSync",
          "sync-result",
          { deviceIds: args.deviceIds, result },
        );
        return { dataHandles: [handle] };
      },
    },

    listIntegrations: {
      description:
        "List device integrations configured for the account (Microsoft Teams Rooms, Zoom Rooms). Pages through results.",
      arguments: ListIntegrationsArgs,
      execute: async (
        args: z.infer<typeof ListIntegrationsArgs>,
        context: MethodContext,
      ) => {
        const maxItems = args.maxItems ?? 1000;
        context.logger.info("Listing device integrations (maxItems {max})", {
          max: maxItems,
        });
        // PagedResultOfDeviceIntegration (start/limit), parsed before write.
        const { items, truncated } = await appspacePaged(
          "/api/v3/devices/integrations",
          context.globalArgs,
          { maxItems },
        );
        const integrations = z.array(DeviceIntegrationSchema).parse(items);
        const handles: DataHandle[] = [
          await context.writeResource(
            "deviceIntegrations",
            "integrations",
            { integrations, truncated },
          ),
        ];
        handles.push(
          await writeListResult(context, "listIntegrations", {
            count: integrations.length,
            truncated,
            maxItems,
          }),
        );
        context.logger.info("Found {count} device integrations{more}", {
          count: integrations.length,
          more: truncated ? " (truncated)" : "",
        });
        return { dataHandles: handles };
      },
    },

    listTaskDeployments: {
      description:
        "Query task deployments of one task class (QueryTaskDeploymentsAsync), optionally for one target. Pages through results and records whether maxItems truncated the list.",
      arguments: ListTaskDeploymentsArgs,
      execute: async (
        args: z.infer<typeof ListTaskDeploymentsArgs>,
        context: MethodContext,
      ) => {
        const maxItems = args.maxItems ?? 500;
        context.logger.info(
          "Listing {taskClass} task deployments (maxItems {max})",
          { taskClass: args.taskClass, max: maxItems },
        );
        const { items, truncated } = await readTaskDeployments(
          context.globalArgs,
          {
            taskClass: args.taskClass,
            targetId: args.targetId,
            targetType: args.targetType,
            status: args.status,
          },
          maxItems,
        );
        const deployments = z.array(TaskDeploymentSchema).parse(items);
        const handles: DataHandle[] = [];
        for (const dep of deployments) {
          handles.push(
            await context.writeResource(
              "taskDeployment",
              instanceName(dep.name, dep.id),
              dep,
            ),
          );
        }
        handles.push(
          await writeListResult(context, "listTaskDeployments", {
            count: deployments.length,
            truncated,
            maxItems,
            scope: args.taskClass,
          }),
        );
        context.logger.info(
          "Found {count} {taskClass} task deployments{more}",
          {
            count: deployments.length,
            taskClass: args.taskClass,
            more: truncated ? " (truncated)" : "",
          },
        );
        return { dataHandles: handles };
      },
    },

    createTaskDeployment: {
      description:
        "Deploy a task (firmware update, configuration, command) to one or more targets. Dry-run by default: records the exact request in taskDeploymentPlan; pass dryRun:false to deploy. A 409 fails with a pointer to listTaskDeployments (the spec has no endpoint that returns one deployment), and a live answer without a deployment id fails rather than reporting success.",
      arguments: CreateTaskDeploymentArgs,
      execute: async (
        args: z.infer<typeof CreateTaskDeploymentArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Creating deployment of task {tmpl} to {count} {type}(s)",
          {
            tmpl: args.taskTemplateId,
            count: args.targetIds.length,
            type: args.targetType,
          },
        );
        // CreateTaskDeploymentsAsync (POST /api/v3/devices/tasks/deployments)
        // answers ICommandResultOfTaskDeployment. The published Device
        // Service OpenAPI documents a required `taskId` query parameter (the
        // task template id, sent below) and no request body, and leaves the DeploymentTarget.targetType
        // enum unresolved; its only targetType example (the GET filter) is
        // lowercase ("system, location"). The body below is unchanged and
        // NOT spec-verified; confirm against a live console capture.
        const body: Record<string, unknown> = {
          taskTemplateId: args.taskTemplateId,
          targetType: args.targetType,
          targetIds: args.targetIds,
        };
        if (args.scheduledAt) body.scheduledAt = args.scheduledAt;

        if (args.dryRun !== false) {
          context.logger.info(
            "Dry run: would POST /api/v3/devices/tasks/deployments?taskId={tmpl} to {count} {type}(s); nothing deployed",
            {
              tmpl: args.taskTemplateId,
              count: args.targetIds.length,
              type: args.targetType,
            },
          );
          const handle = await context.writeResource(
            "taskDeploymentPlan",
            sanitizeId(`deploy-${args.taskTemplateId}`),
            {
              method: "POST",
              path: `/api/v3/devices/tasks/deployments?taskId=${
                encodeURIComponent(args.taskTemplateId)
              }`,
              body,
              dryRun: true,
              plannedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }

        let created: unknown;
        try {
          created = await appspaceApi(
            "/api/v3/devices/tasks/deployments",
            context.globalArgs,
            {
              method: "POST",
              params: { taskId: args.taskTemplateId },
              body,
            },
          );
        } catch (e) {
          if (!isHttpStatus(e, 409)) throw e;
          // The only single-deployment read in the spec,
          // QueryTaskDeploymentAsync, answers ICommandResultOfBoolean, so the
          // existing record cannot be read back here; fail clearly instead.
          throw new Error(
            `Task deployment for template ${args.taskTemplateId} conflicts with an existing deployment (409); nothing recorded. Run listTaskDeployments to find it.`,
            { cause: e },
          );
        }
        const deployment = unwrapCommandResult(created);
        if (!deployment || typeof deployment.id !== "string") {
          const summary = JSON.stringify(created ?? null).slice(0, 300);
          throw new Error(
            `Task deployment for template ${args.taskTemplateId} was sent but the answer carried no deployment id, so nothing was recorded; a deployment may exist. Run listTaskDeployments to check. Response: ${summary}`,
          );
        }
        context.logger.info(
          "Deployed task {tmpl} to {count} {type}(s) as deployment {id}",
          {
            tmpl: args.taskTemplateId,
            count: args.targetIds.length,
            type: args.targetType,
            id: deployment.id,
          },
        );
        const parsed = TaskDeploymentSchema.parse(deployment);
        const handle = await context.writeResource(
          "taskDeployment",
          instanceName(parsed.name, parsed.id),
          parsed,
        );
        return { dataHandles: [handle] };
      },
    },

    getTaskResponses: {
      description:
        "Get task execution responses for a device and task class (GetDeviceTaskResponsesAsync).",
      arguments: GetTaskResponsesArgs,
      execute: async (
        args: z.infer<typeof GetTaskResponsesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Reading {taskClass} task responses for device {id}",
          { taskClass: args.taskClass, id: args.deviceId },
        );
        const raw = await appspaceApi(
          "/api/v3/devices/tasks/responses",
          context.globalArgs,
          { params: { deviceId: args.deviceId, taskClass: args.taskClass } },
        );
        // Spec: a plain TaskResponse[] with no paging. Accept a paged
        // envelope too, and flag it truncated when its page is full.
        let list: unknown[] = [];
        let truncated = false;
        if (Array.isArray(raw)) {
          list = raw;
        } else if (raw && typeof raw === "object") {
          const env = raw as { items?: unknown[] | null; limit?: number };
          list = env.items ?? [];
          truncated = typeof env.limit === "number" && env.limit > 0 &&
            list.length >= env.limit;
        }
        const responses = z.array(TaskResponseSchema).parse(list);
        if (truncated) {
          context.logger.info(
            "WARNING: task responses for device {id} came back as one full page; more may exist",
            { id: args.deviceId },
          );
        }
        const handle = await context.writeResource(
          "taskResponses",
          sanitizeId(`task-responses-${args.deviceId}-${args.taskClass}`),
          {
            deviceId: args.deviceId,
            taskClass: args.taskClass,
            responses,
            truncated,
          },
        );
        context.logger.info(
          "Recorded {count} {taskClass} task responses for device {id}",
          {
            count: responses.length,
            taskClass: args.taskClass,
            id: args.deviceId,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};

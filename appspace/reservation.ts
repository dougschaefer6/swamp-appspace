import { z } from "npm:zod@4.3.6";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspaceSinglePage,
  type CheckContext,
  CommandResultOfBooleanSchema,
  instanceName,
  isHttpStatus,
  listResultResource,
  type MethodContext,
  sanitizeId,
  writeListResult,
} from "./_client.ts";

// Vendor shapes below follow the Reservation Service OpenAPI
// (/api/v3/reservation/openapi). Entity objects keep `.passthrough()`: an
// event view carries ~60 documented fields plus provider-specific metadata,
// so the fields callers filter on are declared and the rest are kept as
// returned. See _client.ts.

/** `ResourceEventView` (GET /api/v3/reservation/users/me/events items). */
const ResourceEventViewSchema = z.object({
  id: z.string(),
  title: z.string().nullish(),
  status: z.string().nullish(),
  type: z.string().nullish(),
  startAt: z.string().nullish(),
  endAt: z.string().nullish(),
  startTimeZone: z.string().nullish(),
  endTimeZone: z.string().nullish(),
  isAllDay: z.boolean().nullish(),
  resourceId: z.string().nullish(),
  resourceName: z.string().nullish(),
  reservationId: z.string().nullish(),
  requiredCheckin: z.boolean().nullish(),
  organizer: z.record(z.string(), z.unknown()).nullish(),
  attendees: z.array(z.record(z.string(), z.unknown())).nullish(),
}).passthrough();

/**
 * Events for the token user, read page by page from
 * GET /api/v3/reservation/users/me/events (PagedResultOfResourceEventView).
 */
const MyEventsSchema = z.object({
  startAt: z.string().nullable(),
  endAt: z.string().nullable(),
  items: z.array(ResourceEventViewSchema),
  count: z.number().int(),
  truncated: z.boolean(),
});

/** `UserAvailabilityView` (POST /api/v3/reservation/useravailabilities). */
const UserAvailabilityViewSchema = z.object({
  email: z.string().nullish(),
  // Undefined | Available | Busy per the spec.
  status: z.string(),
});

const UserAvailabilitySchema = z.object({
  attendees: z.array(z.string()),
  startAt: z.string(),
  endAt: z.string(),
  organizerId: z.string(),
  isAllDay: z.boolean(),
  result: z.array(UserAvailabilityViewSchema).nullable(),
});

/** `ScheduleView` (POST /api/v3/reservation/schedules). */
const ScheduleViewSchema = z.object({
  attendees: z.array(
    z.object({
      email: z.string().nullish(),
      isVirtual: z.boolean().nullish(),
      user: z.string().nullish(),
    }).passthrough(),
  ).nullish(),
  resources: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullish(),
      type: z.string().nullish(),
      // Full `Resource` record (rules, layout, provider data); open-ended.
      resource: z.record(z.string(), z.unknown()).nullish(),
    }).passthrough(),
  ).nullish(),
});

/** CursorPagedResultOfReservableResourceView (GET .../resources/reservable). */
const ReservablePageSchema = z.object({
  isEndOfPage: z.boolean().nullish(),
  items: z.array(z.record(z.string(), z.unknown())).nullish(),
  nextPage: z.string().nullish(),
}).passthrough();

const ScheduleSchema = z.object({
  resourceIds: z.array(z.string()),
  startAt: z.string(),
  endAt: z.string(),
  isAllDay: z.boolean(),
  includeSourceObject: z.boolean(),
  timeZone: z.string().nullable(),
  schedule: ScheduleViewSchema.nullable(),
});

const ReservationPlanSchema = z.object({
  dryRun: z.literal(true),
  method: z.literal("POST"),
  path: z.string(),
  // CreateResourceReservationPayload as built by createReservation.
  body: z.object({
    title: z.string(),
    effectiveStartAt: z.string(),
    effectiveEndAt: z.string(),
    startTimeZone: z.string(),
    endTimeZone: z.string(),
    resourceIds: z.array(z.string()),
    organizer: z.object({
      id: z.unknown(),
      name: z.unknown(),
      type: z.literal("User"),
    }),
    notes: z.string(),
    isAllDay: z.boolean(),
    attendees: z.array(z.object({ email: z.string() })).optional(),
  }),
  capturedAt: z.string(),
});

const ReservationDeletionSchema = z.object({
  reservationId: z.string(),
  // DELETE answers 202 with ICommandResultOfBoolean; null when the
  // reservation was already gone (404).
  result: CommandResultOfBooleanSchema.nullable(),
  alreadyGone: z.boolean(),
});

const ResourceRefSchema = z.object({
  resourceId: z.string(),
  resourceName: z.string().optional(),
  resourceType: z.string().optional(),
  resourceSubType: z.string().optional(),
  resourceNetworkId: z.string().optional(),
}).passthrough();

const EventSchema = z.object({
  id: z.string(),
  reservationId: z.string().optional(),
  resourceId: z.string().optional(),
  resources: z.array(ResourceRefSchema).optional(),
  provider: z.record(z.string(), z.unknown()).optional(),
  origin: z.string().optional(),
}).passthrough();

const ReservationSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  notes: z.string().optional(),
  startAt: z.string().optional(),
  endAt: z.string().optional(),
  status: z.string().optional(),
  isRecurring: z.boolean().optional(),
  isAllDay: z.boolean().optional(),
  organizer: z.record(z.string(), z.unknown()).optional(),
  resources: z.array(ResourceRefSchema).optional(),
  events: z.array(z.unknown()).optional(),
  attendees: z.array(z.unknown()).optional(),
}).passthrough();

const ReservableResourceSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  type: z.string().optional(),
  subType: z.string().optional(),
  networkId: z.string().optional(),
  networkName: z.string().optional(),
  capacity: z.number().optional(),
  isReservable: z.boolean().optional(),
  reservableStatus: z.string().optional(),
}).passthrough();

const ListEventsArgs = z.object({
  startAt: z.string().optional().describe(
    "ISO 8601 — return events at or after this time",
  ),
  endAt: z.string().optional().describe(
    "ISO 8601 — return events at or before this time",
  ),
  resourceId: z.string().optional().describe(
    "Filter by resource ID (room, desk, etc.)",
  ),
  maxItems: z.number().optional().default(500),
});

const GetEventArgs = z.object({
  eventId: z.string(),
});

const CancelEventArgs = z.object({
  eventId: z.string(),
  updateOption: z.enum(["ThisEventOnly", "ThisAndFollowingEvents", "AllEvents"])
    .default("ThisEventOnly").describe(
      "Which occurrences to cancel (CancelResourceEventPayload.updateOption, required by the API)",
    ),
});

const EndEventArgs = z.object({ eventId: z.string() });

const ExtendEventArgs = z.object({
  eventId: z.string(),
  endAt: z.string().describe("New end time (ISO 8601)"),
});

const ReleaseEventArgs = z.object({
  eventId: z.string(),
  resourceIds: z.array(z.string()).optional().describe(
    "Resources to release (ReleaseResourceEventPayload.resourceIds, required by the API). When omitted, every resource on the event is released.",
  ),
});

const CheckinEventArgs = z.object({ eventId: z.string() });

const ListReservationsArgs = z.object({
  startAt: z.string().optional(),
  endAt: z.string().optional(),
  resourceId: z.string().optional(),
  organizerId: z.string().optional().describe(
    "Filter by organizer user ID (sent as the documented `organizerId`)",
  ),
  organizerEmail: z.string().optional().describe(
    "Filter by organizer email: resolved to a user ID by exact match in the directory (error if not found), then sent as `organizerId`",
  ),
  maxItems: z.number().optional().default(500),
});

const GetReservationArgs = z.object({ reservationId: z.string() });

const CreateReservationArgs = z.object({
  title: z.string().describe("Reservation title"),
  startAt: z.string().describe("Start time (ISO 8601)"),
  endAt: z.string().describe("End time (ISO 8601)"),
  resourceIds: z.array(z.string()).describe(
    "Reservable resource IDs (rooms, desks, etc.)",
  ),
  organizerEmail: z.string().optional().describe(
    "Organizer email (defaults to token user)",
  ),
  attendees: z.array(z.string()).optional().describe(
    "Attendee emails",
  ),
  notes: z.string().optional(),
  isAllDay: z.boolean().optional(),
  timeZone: z.string().optional().describe(
    "IANA time zone for start/end (default UTC), e.g. America/New_York",
  ),
  dryRun: z.boolean().default(true).describe(
    "When true (the default), resolve the organizer, build the request body and record it as `reservationPlan` without creating anything. Set false to create the reservation.",
  ),
});

const UpdateReservationArgs = z.object({
  reservationId: z.string(),
  title: z.string().optional(),
  startAt: z.string().optional().describe(
    "New start (ISO 8601); sent as effectiveStartAt",
  ),
  endAt: z.string().optional().describe(
    "New end (ISO 8601); sent as effectiveEndAt",
  ),
  notes: z.string().optional(),
});

const DeleteReservationArgs = z.object({ reservationId: z.string() });

const ListReservableResourcesArgs = z.object({
  resourceType: z.string().optional().describe(
    "Filter by type, sent as `types` (Building, Floor, Room, Space, Network)",
  ),
  buildingId: z.string().optional().describe(
    "Limit to one location (building or floor) ID, sent as `locationId`",
  ),
  maxItems: z.number().optional().default(500),
});

const GetMyEventsArgs = z.object({
  startAt: z.string().optional(),
  endAt: z.string().optional(),
  maxItems: z.number().optional().default(500),
});

const CheckUserAvailabilityArgs = z.object({
  attendees: z.array(z.string()).min(1).describe("List of attendee emails"),
  startAt: z.string().describe("Start time (ISO 8601)"),
  endAt: z.string().describe("End time (ISO 8601)"),
  organizerId: z.string().optional().describe(
    "Organizer user ID. When omitted it is resolved from organizerEmail, or is the token's own user.",
  ),
  organizerEmail: z.string().optional().describe(
    "Organizer email, looked up in the directory when organizerId is not given",
  ),
  isAllDay: z.boolean().default(false).describe(
    "Whether the window is an all-day block",
  ),
  timeZone: z.string().optional().describe(
    "IANA time zone for startAt/endAt, e.g. America/New_York",
  ),
});

const GetScheduleArgs = z.object({
  resourceIds: z.array(z.string()).describe("Resources to include"),
  startAt: z.string(),
  endAt: z.string(),
  isAllDay: z.boolean().default(false).describe(
    "Whether the window is an all-day block (GetScheduleRequest.isAllDay, required by the API)",
  ),
  includeSourceObject: z.boolean().default(false).describe(
    "Ask the API to include each event's source object (GetScheduleRequest.includeSourceObject, required by the API)",
  ),
  timeZone: z.string().optional().describe(
    "IANA time zone for startAt/endAt, e.g. America/New_York",
  ),
});

/** An organizer reference as CreateResourceReservationPayload takes it. */
interface OrganizerRef {
  id: unknown;
  name: unknown;
  type: "User";
}

/**
 * Resolve an organizer: the directory user whose email matches `email`
 * exactly, or the token's own user when no email is given.
 */
async function resolveOrganizer(
  context: MethodContext,
  email?: string,
): Promise<OrganizerRef> {
  if (email) {
    // `Keyword` is the documented directory filter; an undocumented
    // `search` parameter is silently ignored and returns an unfiltered
    // first page (verified 2026-12-14), so the exact email match below
    // would miss anyone past it.
    const users = await appspaceApi(
      "/api/v3/users",
      context.globalArgs,
      { params: { Keyword: email, limit: 200 } },
    ) as { items?: Array<Record<string, unknown>> };
    const match = (users.items ?? []).find((u) =>
      String(u.email ?? "").toLowerCase() === email.toLowerCase()
    );
    if (!match) {
      throw new Error(`Organizer ${email} not found in this tenant`);
    }
    return { id: match.id, name: match.name, type: "User" };
  }
  const me = await appspaceApi(
    "/api/v3/users/me",
    context.globalArgs,
  ) as Record<string, unknown>;
  return { id: me.id, name: me.name, type: "User" };
}

/** GET an event and write it under its id. */
async function refreshEvent(context: MethodContext, eventId: string) {
  const updated = await appspaceApi(
    `/api/v3/reservation/events/${encodeURIComponent(eventId)}`,
    context.globalArgs,
  ) as Record<string, unknown>;
  return await context.writeResource("event", sanitizeId(eventId), updated);
}

/** POST an event action (end, extend, release, checkin, cancel). */
async function eventAction(
  context: MethodContext,
  eventId: string,
  action: string,
  body: Record<string, unknown>,
) {
  await appspaceApi(
    `/api/v3/reservation/events/${encodeURIComponent(eventId)}/${action}`,
    context.globalArgs,
    { method: "POST", body },
  );
}

/**
 * `@dougschaefer/appspace-reservation` model — room and desk reservations on
 * Appspace Cloud. Covers reservable resources, event lifecycle (list, get,
 * cancel, end, extend, release, checkin), reservation CRUD, host
 * availability lookups, and per-resource schedule pulls. The reservable-
 * resource shape uses `id`/`name`/`type` at the top level (not the
 * `resourceId`/`resourceName`/`resourceType` triple — that variant only
 * shows up nested inside event resource references).
 */
export const model = {
  type: "@dougschaefer/appspace-reservation",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "createReservation sends CreateResourceReservationPayload (resourceIds, effective times, organizer, time zones) and is dry-run by default (pass dryRun: false to book); a 409 on " +
        "createReservation now fails (slot taken) instead of reporting success; updateReservation sends effectiveStartAt/effectiveEndAt; deleteReservation treats 404 as already gone; event " +
        "actions send their documented payloads (cancel updateOption, release resourceIds); myEvents records hold parsed items with a truncated flag; listReservableResources names instances " +
        "label+id and sends types/locationId; list methods write a listResult record; checkUserAvailability sends organizerId and isAllDay; " +
        "listReservations takes organizerId/organizerEmail (resolved to the documented organizerId) instead of the ignored organizer param; getSchedule sends the required " +
        "includeSourceObject/isAllDay (new args, default false); cancelEvent no longer takes reason (CancelResourceEventPayload has none); listEvents, listReservations and getMyEvents read " +
        "one page (no start/limit, which those endpoints do not declare) and flag truncation from the envelope; globalArguments unchanged",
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
    listResult: listResultResource,
    reservationPlan: {
      description:
        "Request body createReservation would send, recorded on a dry run",
      schema: ReservationPlanSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    schedule: {
      description: "Schedule for a resource over a time window",
      schema: ScheduleSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    userAvailability: {
      description: "Free/busy availability for the requested users",
      schema: UserAvailabilitySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    myEvents: {
      description: "Events for the authenticated user",
      schema: MyEventsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    reservationDeletion: {
      description: "Result of deleting a reservation",
      schema: ReservationDeletionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    event: {
      description:
        "Reservation event — a scheduled instance bound to one or more resources, possibly synced from an external calendar provider",
      schema: EventSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    reservation: {
      description:
        "Reservation record — the booking abstraction that owns one or more events and tracks attendees, checkpoints, and resources",
      schema: ReservationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    reservableResource: {
      description: "Resource (room, desk, equipment) that can be reserved",
      schema: ReservableResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  checks: {
    "api-reachable": {
      description:
        "Verify the Appspace API is reachable and credentials are valid before executing mutating reservation operations.",
      labels: ["live"],
      appliesTo: [
        "createReservation",
        "updateReservation",
        "deleteReservation",
        "cancelEvent",
        "endEvent",
        "extendEvent",
        "releaseEvent",
        "checkinEvent",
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
    listEvents: {
      description:
        "List reservation events with optional date and resource filtering. One read (the endpoint declares no paging), capped at maxItems; listResult records whether it was truncated.",
      arguments: ListEventsArgs,
      execute: async (
        args: z.infer<typeof ListEventsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing reservation events (max {max})", {
          max: args.maxItems,
        });
        const params: Record<string, string | number> = {};
        if (args.startAt) params.startAt = args.startAt;
        if (args.endAt) params.endAt = args.endAt;
        // The documented filter is `resourceIds` (comma-separated GUIDs).
        if (args.resourceId) params.resourceIds = args.resourceId;

        // GET /reservation/events declares no start/limit paging: one read,
        // truncation judged from the envelope.
        const { items: events, truncated } = await appspaceSinglePage(
          "/api/v3/reservation/events",
          context.globalArgs,
          { params, maxItems: args.maxItems },
        );
        context.logger.info("Found {count} events", { count: events.length });

        const handles = [];
        for (const e of events) {
          const handle = await context.writeResource(
            "event",
            sanitizeId(e.id as string),
            e,
          );
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "listEvents", {
            count: events.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getEvent: {
      description: "Get details for a specific event.",
      arguments: GetEventArgs,
      execute: async (
        args: z.infer<typeof GetEventArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting event {id}", { id: args.eventId });
        const handle = await refreshEvent(context, args.eventId);
        context.logger.info("Read event {id}", { id: args.eventId });
        return { dataHandles: [handle] };
      },
    },

    cancelEvent: {
      description: "Cancel an event.",
      arguments: CancelEventArgs,
      execute: async (
        args: z.infer<typeof CancelEventArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Cancelling event {id} ({option})", {
          id: args.eventId,
          option: args.updateOption,
        });
        // CancelResourceEventPayload requires updateOption.
        const body: Record<string, unknown> = {
          updateOption: args.updateOption ?? "ThisEventOnly",
        };
        await eventAction(context, args.eventId, "cancel", body);
        context.logger.info("Cancelled event {id}", { id: args.eventId });
        const handle = await refreshEvent(context, args.eventId);
        return { dataHandles: [handle] };
      },
    },

    endEvent: {
      description:
        "End an event early (releases the resource for the remaining duration).",
      arguments: EndEventArgs,
      execute: async (
        args: z.infer<typeof EndEventArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Ending event {id} early", { id: args.eventId });
        // EndResourceEventPayload: body required, all fields optional.
        await eventAction(context, args.eventId, "end", {});
        context.logger.info("Ended event {id}", { id: args.eventId });
        const handle = await refreshEvent(context, args.eventId);
        return { dataHandles: [handle] };
      },
    },

    extendEvent: {
      description: "Extend an event's end time.",
      arguments: ExtendEventArgs,
      execute: async (
        args: z.infer<typeof ExtendEventArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Extending event {id} to {endAt}", {
          id: args.eventId,
          endAt: args.endAt,
        });
        await eventAction(context, args.eventId, "extend", {
          endAt: args.endAt,
        });
        context.logger.info("Extended event {id}", { id: args.eventId });
        const handle = await refreshEvent(context, args.eventId);
        return { dataHandles: [handle] };
      },
    },

    releaseEvent: {
      description: "Release resources from an event without cancelling it.",
      arguments: ReleaseEventArgs,
      execute: async (
        args: z.infer<typeof ReleaseEventArgs>,
        context: MethodContext,
      ) => {
        let resourceIds = args.resourceIds;
        if (!resourceIds || resourceIds.length === 0) {
          // ReleaseResourceEventPayload requires resourceIds: default to
          // every resource on the event.
          const event = await appspaceApi(
            `/api/v3/reservation/events/${encodeURIComponent(args.eventId)}`,
            context.globalArgs,
          ) as Record<string, unknown>;
          const ids = new Set<string>();
          if (typeof event.resourceId === "string") ids.add(event.resourceId);
          for (
            const r of (event.resources ?? []) as Array<Record<string, unknown>>
          ) {
            if (typeof r.resourceId === "string") ids.add(r.resourceId);
          }
          resourceIds = [...ids];
        }
        if (resourceIds.length === 0) {
          throw new Error(
            `Event ${args.eventId} has no resources to release; pass resourceIds`,
          );
        }
        context.logger.info("Releasing {n} resource(s) from event {id}", {
          n: resourceIds.length,
          id: args.eventId,
        });
        await eventAction(context, args.eventId, "release", { resourceIds });
        context.logger.info("Released resources from event {id}", {
          id: args.eventId,
        });
        const handle = await refreshEvent(context, args.eventId);
        return { dataHandles: [handle] };
      },
    },

    checkinEvent: {
      description: "Check in to an event (confirm occupancy).",
      arguments: CheckinEventArgs,
      execute: async (
        args: z.infer<typeof CheckinEventArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Checking in to event {id}", { id: args.eventId });
        // CheckinResourceEventPayload: body required, all fields optional.
        await eventAction(context, args.eventId, "checkin", {});
        context.logger.info("Checked in to event {id}", { id: args.eventId });
        const handle = await refreshEvent(context, args.eventId);
        return { dataHandles: [handle] };
      },
    },

    listReservations: {
      description:
        "Query reservations with optional date, resource and organizer filtering (organizerEmail is resolved to the documented organizerId). One read (the endpoint declares no paging), capped at maxItems; listResult records whether it was truncated.",
      arguments: ListReservationsArgs,
      execute: async (
        args: z.infer<typeof ListReservationsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing reservations (max {max})", {
          max: args.maxItems,
        });
        const params: Record<string, string | number> = {};
        if (args.startAt) params.startAt = args.startAt;
        if (args.endAt) params.endAt = args.endAt;
        // The documented filter is `resourceIds` (comma-separated GUIDs).
        if (args.resourceId) params.resourceIds = args.resourceId;
        // GetReservationsByResource documents organizerId (no organizer
        // email parameter); an email is resolved to an id first.
        if (args.organizerId) {
          params.organizerId = args.organizerId;
        } else if (args.organizerEmail) {
          const organizer = await resolveOrganizer(
            context,
            args.organizerEmail,
          );
          params.organizerId = String(organizer.id);
        }

        // GET /reservation/reservations declares no start/limit paging.
        const { items: reservations, truncated } = await appspaceSinglePage(
          "/api/v3/reservation/reservations",
          context.globalArgs,
          { params, maxItems: args.maxItems },
        );
        context.logger.info("Found {count} reservations", {
          count: reservations.length,
        });

        const handles = [];
        for (const r of reservations) {
          const handle = await context.writeResource(
            "reservation",
            sanitizeId(r.id as string),
            r,
          );
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "listReservations", {
            count: reservations.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getReservation: {
      description: "Get details for a specific reservation.",
      arguments: GetReservationArgs,
      execute: async (
        args: z.infer<typeof GetReservationArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting reservation {id}", {
          id: args.reservationId,
        });
        const r = await appspaceApi(
          `/api/v3/reservation/reservations/${
            encodeURIComponent(args.reservationId)
          }`,
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info("Read reservation {id}", {
          id: args.reservationId,
        });
        const handle = await context.writeResource(
          "reservation",
          sanitizeId(args.reservationId),
          r,
        );
        return { dataHandles: [handle] };
      },
    },

    createReservation: {
      description:
        "Create a new reservation (POST /api/v3/reservation/reservations). Dry-run by default: the organizer is resolved and the request body is written to `reservationPlan`, and nothing is booked until dryRun is false. A 409 (slot already booked) fails the method.",
      arguments: CreateReservationArgs,
      execute: async (
        args: z.infer<typeof CreateReservationArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Creating reservation {title} from {startAt} to {endAt} (dryRun {dryRun})",
          {
            title: args.title,
            startAt: args.startAt,
            endAt: args.endAt,
            dryRun: args.dryRun !== false,
          },
        );
        // Shape per CreateResourceReservationPayload in the tenant's
        // /api/v3/reservation/openapi: resourceIds (string[]), effective*
        // times, and a required organizer {id, name, type}. The earlier
        // resources[]/startAt/organizer.username shape returned a bare 400.
        const organizer = await resolveOrganizer(
          context,
          args.organizerEmail,
        );
        const tz = args.timeZone ?? "UTC";
        const body: Record<string, unknown> = {
          title: args.title,
          effectiveStartAt: args.startAt,
          effectiveEndAt: args.endAt,
          startTimeZone: tz,
          endTimeZone: tz,
          resourceIds: args.resourceIds,
          organizer,
          notes: args.notes ?? "",
          isAllDay: args.isAllDay ?? false,
        };
        if (args.attendees) {
          body.attendees = args.attendees.map((email: string) => ({ email }));
        }

        if (args.dryRun !== false) {
          context.logger.info(
            "Dry run: reservation {title} not created; request body recorded",
            { title: args.title },
          );
          const plan = await context.writeResource(
            "reservationPlan",
            `plan-${sanitizeId(args.title)}`,
            {
              dryRun: true,
              method: "POST",
              path: "/api/v3/reservation/reservations",
              body,
              capturedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [plan] };
        }

        let result: Record<string, unknown>;
        try {
          result = await appspaceApi(
            "/api/v3/reservation/reservations",
            context.globalArgs,
            { method: "POST", body },
          ) as Record<string, unknown>;
        } catch (e) {
          if (!isHttpStatus(e, 409)) throw e;
          // A 409 on booking means the slot conflicts with an existing
          // reservation (possibly someone else's). That is a failure, not
          // convergence: nothing was booked for this caller.
          throw new Error(
            `Reservation "${args.title}" was not created: the requested slot ${args.startAt} to ${args.endAt} conflicts with an existing reservation (409). ${
              (e as Error).message
            }`,
          );
        }

        const id = result?.id;
        if (typeof id !== "string" || id === "") {
          throw new Error(
            "Appspace accepted the reservation but returned no id; check the tenant before retrying",
          );
        }
        context.logger.info("Created reservation {id}: {title}", {
          id,
          title: args.title,
        });
        const handle = await context.writeResource(
          "reservation",
          sanitizeId(id),
          result,
        );
        return { dataHandles: [handle] };
      },
    },

    updateReservation: {
      description:
        "Update one or more properties of an existing reservation (PATCH with UpdateResourceReservationPayload).",
      arguments: UpdateReservationArgs,
      execute: async (
        args: z.infer<typeof UpdateReservationArgs>,
        context: MethodContext,
      ) => {
        const { reservationId } = args;
        // UpdateResourceReservationPayload (Reservation Service OpenAPI,
        // PATCH /api/v3/reservation/reservations/{reservationId}) names the
        // times effectiveStartAt/effectiveEndAt; it has no startAt/endAt.
        const body: Record<string, unknown> = {};
        if (args.title !== undefined) body.title = args.title;
        if (args.notes !== undefined) body.notes = args.notes;
        if (args.startAt !== undefined) body.effectiveStartAt = args.startAt;
        if (args.endAt !== undefined) body.effectiveEndAt = args.endAt;
        if (Object.keys(body).length === 0) {
          throw new Error(
            "updateReservation needs at least one field to change",
          );
        }
        context.logger.info("Updating reservation {id}: {fields}", {
          id: reservationId,
          fields: Object.keys(body).join(", "),
        });

        await appspaceApi(
          `/api/v3/reservation/reservations/${
            encodeURIComponent(reservationId)
          }`,
          context.globalArgs,
          { method: "PATCH", body },
        );
        // Re-fetch to store current reservation state.
        const updated = await appspaceApi(
          `/api/v3/reservation/reservations/${
            encodeURIComponent(reservationId)
          }`,
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info(
          "Updated reservation {id} ({fields}) and re-read its current state",
          { id: reservationId, fields: Object.keys(body).join(", ") },
        );
        const handle = await context.writeResource(
          "reservation",
          sanitizeId(reservationId),
          updated,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteReservation: {
      description:
        "Delete a reservation. A reservation that is already gone (404) counts as deleted.",
      arguments: DeleteReservationArgs,
      execute: async (
        args: z.infer<typeof DeleteReservationArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Deleting reservation {id}", {
          id: args.reservationId,
        });
        let result: unknown = null;
        let alreadyGone = false;
        try {
          result = await appspaceApi(
            `/api/v3/reservation/reservations/${
              encodeURIComponent(args.reservationId)
            }`,
            context.globalArgs,
            { method: "DELETE" },
          );
          context.logger.info("Deleted reservation {id}", {
            id: args.reservationId,
          });
        } catch (e) {
          if (!isHttpStatus(e, 404)) throw e;
          alreadyGone = true;
          context.logger.info(
            "Reservation {id} not found (404); treating as already deleted",
            { id: args.reservationId },
          );
        }
        const handle = await context.writeResource(
          "reservationDeletion",
          `delete-${sanitizeId(args.reservationId)}`,
          { reservationId: args.reservationId, result, alreadyGone },
        );
        return { dataHandles: [handle] };
      },
    },

    listReservableResources: {
      description:
        "List resources (rooms, desks, equipment) that can be reserved. The endpoint is cursor-paged; one page of up to maxItems is read and the listResult record says whether more exist.",
      arguments: ListReservableResourcesArgs,
      execute: async (
        args: z.infer<typeof ListReservableResourcesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing reservable resources (max {max})", {
          max: args.maxItems,
        });
        // GET .../resources/reservable answers
        // CursorPagedResultOfReservableResourceView and documents `Limit`,
        // `types` and `locationId`; it documents no start offset, so one
        // page is read and truncation is reported rather than guessed past.
        const params: Record<string, string | number> = {
          Limit: args.maxItems + 1,
        };
        if (args.resourceType) params.types = args.resourceType;
        if (args.buildingId) params.locationId = args.buildingId;

        const page = ReservablePageSchema.parse(
          await appspaceApi(
            "/api/v3/reservation/resources/reservable",
            context.globalArgs,
            { params },
          ) ?? {},
        );
        const all = page.items ?? [];
        const truncated = all.length > args.maxItems ||
          page.isEndOfPage === false;
        const resources = all.slice(0, args.maxItems);
        context.logger.info("Found {count} reservable resources", {
          count: resources.length,
        });

        const handles = [];
        for (const r of resources) {
          const handle = await context.writeResource(
            "reservableResource",
            instanceName(r.name, r.id),
            r,
          );
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "listReservableResources", {
            count: resources.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getMyEvents: {
      description:
        "Get events related to the current user (the Service Account behind the token). One read (the endpoint declares no paging), capped at maxItems, with an honest truncated flag.",
      arguments: GetMyEventsArgs,
      execute: async (
        args: z.infer<typeof GetMyEventsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting events for the token user (max {max})", {
          max: args.maxItems,
        });
        const params: Record<string, string> = {};
        if (args.startAt) params.startAt = args.startAt;
        if (args.endAt) params.endAt = args.endAt;

        // GET /reservation/users/me/events declares no start/limit paging.
        const { items, truncated } = await appspaceSinglePage(
          "/api/v3/reservation/users/me/events",
          context.globalArgs,
          { params, maxItems: args.maxItems },
        );
        const events = z.array(ResourceEventViewSchema).parse(items);
        if (truncated) {
          context.logger.info(
            "WARNING: getMyEvents stopped at {count} events; more exist",
            { count: events.length },
          );
        }
        const handle = await context.writeResource(
          "myEvents",
          "my-events",
          {
            startAt: args.startAt ?? null,
            endAt: args.endAt ?? null,
            items: events,
            count: events.length,
            truncated,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    checkUserAvailability: {
      description:
        "Check whether one or more users are available during a given time window.",
      arguments: CheckUserAvailabilityArgs,
      execute: async (
        args: z.infer<typeof CheckUserAvailabilityArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Checking availability of {n} attendee(s) from {startAt} to {endAt}",
          {
            n: args.attendees.length,
            startAt: args.startAt,
            endAt: args.endAt,
          },
        );
        // CheckUserAvailabilityRequest requires organizerId and isAllDay
        // alongside startAt/endAt (Reservation Service OpenAPI).
        let organizerId = args.organizerId;
        if (!organizerId) {
          const resolved = await resolveOrganizer(context, args.organizerEmail);
          if (typeof resolved.id !== "string" || resolved.id === "") {
            throw new Error("Could not resolve an organizer ID for the check");
          }
          organizerId = resolved.id;
        }
        const body: Record<string, unknown> = {
          attendees: args.attendees,
          startAt: args.startAt,
          endAt: args.endAt,
          organizerId,
          isAllDay: args.isAllDay ?? false,
        };
        if (args.timeZone) body.timeZone = args.timeZone;
        // 200 answers UserAvailabilityView[].
        const result = z.array(UserAvailabilityViewSchema).nullable().parse(
          await appspaceApi(
            "/api/v3/reservation/useravailabilities",
            context.globalArgs,
            { method: "POST", body },
          ),
        );
        context.logger.info(
          "Availability answered for {n} attendee(s)",
          { n: result?.length ?? 0 },
        );
        const handle = await context.writeResource(
          "userAvailability",
          "user-availability",
          {
            attendees: args.attendees,
            startAt: args.startAt,
            endAt: args.endAt,
            organizerId,
            isAllDay: body.isAllDay as boolean,
            result,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    getSchedule: {
      description:
        "Get a schedule view across resources for a given time window.",
      arguments: GetScheduleArgs,
      execute: async (
        args: z.infer<typeof GetScheduleArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Getting schedule for {n} resource(s) from {startAt} to {endAt}",
          {
            n: args.resourceIds.length,
            startAt: args.startAt,
            endAt: args.endAt,
          },
        );
        const scheduleBody: Record<string, unknown> = {
          resourceIds: args.resourceIds,
          startAt: args.startAt,
          endAt: args.endAt,
          includeSourceObject: args.includeSourceObject ?? false,
          isAllDay: args.isAllDay ?? false,
        };
        if (args.timeZone) scheduleBody.timeZone = args.timeZone;
        // 200 answers ScheduleView.
        const schedule = ScheduleViewSchema.nullable().parse(
          await appspaceApi(
            "/api/v3/reservation/schedules",
            context.globalArgs,
            {
              method: "POST",
              // GetScheduleRequest requires includeSourceObject and isAllDay.
              body: scheduleBody,
            },
          ),
        );
        context.logger.info(
          "Read schedule for {n} resource(s)",
          { n: args.resourceIds.length },
        );
        const handle = await context.writeResource(
          "schedule",
          "schedule",
          {
            resourceIds: args.resourceIds,
            startAt: args.startAt,
            endAt: args.endAt,
            isAllDay: args.isAllDay ?? false,
            includeSourceObject: args.includeSourceObject ?? false,
            timeZone: args.timeZone ?? null,
            schedule,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};

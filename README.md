# @dougschaefer/appspace

A Swamp extension for Appspace Cloud v3 that works as an administration toolkit
across digital-signage devices, room reservations and events, the user
directory, and visitor management with native walk-in routing, and that carries
the whole custom card development lifecycle, including pulling existing cards
from a tenant so they can be customized.

## Models

The extension splits the tenant into seven models, one per Appspace v3 service
area, and they all authenticate the same way from shared global arguments (see
[Configuration in models](#configuration-in-models)). The table lists each model
with its purpose and every method it exposes.

| Model | Purpose | Methods |
| --- | --- | --- |
| `@dougschaefer/appspace-device` | Manage Appspace-managed display devices | list, get, getStatuses, getProperties, setProperties, deleteProperties, getLocationProperties, setLocationProperties, deleteLocationProperties, sendCommand, getConfiguration, screenCapture, listGroups, sync, listIntegrations, listTaskDeployments, createTaskDeployment, getTaskResponses |
| `@dougschaefer/appspace-reservation` | Room reservations, events, resources | listEvents, getEvent, cancelEvent, endEvent, extendEvent, releaseEvent, checkinEvent, listReservations, getReservation, createReservation, updateReservation, deleteReservation, listReservableResources, getMyEvents, checkUserAvailability, getSchedule |
| `@dougschaefer/appspace-user` | User directory + groups | list, get, findByEmail, me, listGroups, getGroupMembers |
| `@dougschaefer/appspace-visitor` | Visitor Management + walk-in DropIn workflow | list, get, create, update, delete, getConfiguration, createDropInInvitation, listEvents, checkin, checkout |
| `@dougschaefer/appspace-card` | Custom card development + REST instance management + channel/content inspection | scaffold, pullCard, validate, build, package, verifyPackage, renderScreens, listTemplateTypes, listTemplates, getTemplate, createTemplate, updateTemplate, deleteTemplate, inspectChannel, getContentModel |
| `@dougschaefer/appspace-channel` | Channels, playlists, live EPG, and publish targets | list, get, findByName, listGroups, listPlaylistItems, listPlaylistSources, getPublishTo, listLiveEpg, setPublishTargets, publishToDevice |
| `@dougschaefer/appspace-platform` | Read-only discovery of the tenant's v3 services and endpoints | discover, probe |

### Walk-in workflow (one method call)

A walk-in visitor needs a visitor record and a DropIn invitation, and
`createDropInInvitation` creates both in a single call so the host notification
fires through Appspace's own routing:

```bash
swamp model method run my-visitor createDropInInvitation --input '{
  "firstName": "Alice",
  "lastName": "Example",
  "email": "alice@example.com",
  "company": "Acme",
  "notes": "Vendor demo for AV upgrade",
  "hostUserId": "<appspace-user-uuid>",
  "hostEmail": "frontdesk@example.com",
  "durationMinutes": 15,
  "timezone": "America/New_York",
  "dryRun": false
}'
```

Without `"dryRun": false` the method only records the visitor and invitation
bodies it would send in `dropInPlan`. A live run first looks for an open DropIn
invitation for the same visitor email and host; if one exists it is recorded and
no second notification goes out.

A live run creates the visitor record and the DropIn invitation together, and
Appspace's configured Notifications (Teams Passport bot, Appspace app push,
Concierge fan-out, email) handle the routing from there, so **no card-side
webhook is required**. Configure your notification routing in `Admin > Notifications` and
your concierge assignments in `Admin > Reservations > Concierge`.

### Creating a reservation

`createReservation` sends Appspace's `CreateResourceReservationPayload`
(`POST /api/v3/reservation/reservations`): `resourceIds`, `effectiveStartAt` and
`effectiveEndAt`, a start and end time zone (`timeZone`, an IANA name, default
`UTC`), and a required organizer. The organizer is the token's user unless you
pass `organizerEmail`, which I look up in the user directory with the documented
`Keyword` filter and match exactly; an email not found there is an error and
nothing is posted. Attendees are sent as `{ "email": ... }`. The method is
**dry-run by default**: it records the exact request body in `reservationPlan`
and books nothing until you pass `"dryRun": false`. A live booking that answers
409 means the slot is already taken, and the method fails rather than reporting
success.

### Card customization workflow (replaces the manual curl-loop staging)

Customizing an existing card runs from finding its template through pulling its
source, editing, validating and packaging, and every step except the final
upload is a model method. The sequence below replaces staging files by hand with
a loop of curl calls:

```bash
# 1. Find the card you want to customize
swamp model method run my-card listTemplates --input '{"maxItems":50}'

# 2. Pull all source files from the tenant (includes platform bundles for offline editing)
swamp model method run my-card pullCard --input '{
  "templateId": "<card-template-uuid>",
  "destDir": "cards/my-customization",
  "includeAssets": true
}'

# 2b. A card placed straight into a channel has no library template
#     (its contentTemplateId is all zeros). Pull it by the content item's
#     contentURL from appspace-channel listPlaylistItems instead. Pass exactly
#     one of templateId or contentUrl; contentUrl must be https.
swamp model method run my-card pullCard --input '{
  "contentUrl": "https://<tenant-host>/contents/<network-id>/<content-id>/<version>/index.html",
  "destDir": "cards/my-channel-card"
}'

#     pullCard refuses any file reference in index.html that is absolute, has
#     a URL scheme, or contains a .. segment, so a bundle can never write
#     outside destDir.

# 3. Edit the customer files (manifest.json, schema.json, model.json, your *-patch.js)
# 4. Validate the Big Three for consistency
swamp model method run my-card validate --input '{"path":"cards/my-customization"}'

# 5. Package as a .zip ready for upload
swamp model method run my-card package --input '{
  "sourceDir": "cards/my-customization",
  "outputZip": "dist/my-customization.zip"
}'

# 6. Upload via Appspace console: Library > Cards > Upload (the v3 API does
#    NOT expose a card-template-type upload endpoint — POST cardtemplatetypes
#    returns 405 Method Not Allowed.)
```

### Inspecting deployed channel content (debugging "is the kiosk seeing what I configured?")

When a card is added to a channel, Appspace makes a content item with its own
per-instance `model.json` overrides, separate from the library template's
defaults, and the kiosk runtime consumes those overrides rather than the template
defaults. When a configured value isn't behaving as expected, the authoritative
answer is therefore the live `model.json` on the content item.

```bash
# Probe a channel: returns channel metadata + every playlist item + the
# deployed model.json for each card item (the live per-instance config).
swamp model method run my-card inspectChannel --input '{
  "channelId": "<appspace-channel-uuid>"
}'

# Or, if you only have a contentId (e.g., from a playlist item), pull
# its deployed model.json directly:
swamp model method run my-card getContentModel --input '{
  "contentId": "<appspace-content-uuid>"
}'
```

Both methods write a `contentModel` resource named `<contentId>-v<version>`
whose `inputs` field holds the same shape as the card's `model.json`, with each
schema input carrying its currently saved value. Use this to verify host UUIDs, host
emails, copy strings, and toggle states match what was intended.

## Card customization pitfalls (read before re-basing on a customer's card)

These are lessons I took from real customization work, written down because
each one would otherwise cost hours of debugging.

### 1. Customer-modified cards may have stripped bundles

Appspace's official Visitor Kiosk Card ships ~340 files (~50MB unpacked): icon
fonts, 25 language translation dictionaries, ~150 React components, help text,
configcat, smcta SVGs. When customers customize and re-upload a card, their
build process often strips dynamically-loaded files (anything not referenced
statically from `index.html`). The card _runs_, but with broken icons (missing
fonts), untranslated keys (missing `console/lang/*.json`), and missing UI
components.

**`pullCard` follows what's referenced from index.html, so it can't see
dynamically-loaded files.** If you `pullCard` a customer's customized card to
re-base on, you inherit their stripped bundle. Two habits avoid that:

- For an established Appspace card type (Visitor Kiosk, Banner, Counter, Alert,
  etc.), **download the official template type's full bundle as a fresh upload**
  from the Appspace console instead of pulling from a customer variant. Apply
  the customer's customization JS patch on top.
- A bundle with fewer than ~50 files is suspiciously thin for a major card
  type, and `pullCard` logs a warning when `includeAssets` pulls fewer than 50.
  If it returns 22 files, you almost certainly have a stripped bundle.

### 2. AngularJS template overrides and `$templateCache` races

The customer-bundled `templates-*.js` registers all card templates against a
specific module (often `as.console`). If your patch puts a template into
`$templateCache` from a different module's `.run()` block, AngularJS load-order
doesn't guarantee yours wins, and the symptom is that your customizations don't
appear at runtime even though the patch script clearly loads.

**Reliable pattern**: use `$provide.decorator()` to override the _directive
definition object_ directly:

```js
angular.module("as.guests").config(["$provide", function ($provide) {
  $provide.decorator("yourDirectiveDirective", [
    "$delegate",
    function ($delegate) {
      var ddo = $delegate[0];
      ddo.template = "<div>...</div>"; // inline template — bypasses $templateCache
      delete ddo.templateUrl;
      ddo.controller = ["yourDeps", function (yourDeps) {/* ... */}];
      return $delegate;
    },
  ]);
}]);
```

This sets the template on the directive itself; nothing else can override it.

### 3. New screens: use UI Router states, not in-place ng-show toggles

If your customization adds a new "screen" (form, confirmation, etc.), register
it as a new state via `$stateProvider.state(...)` in a config block on
`as.guests`:

```js
angular.module("as.guests").config([
  "$stateProvider",
  function ($stateProvider) {
    $stateProvider.state("guests.visitors.kiosk.walkin", {
      component: "visitorsKioskWalkin",
    });
  },
]);
```

Navigate with `visitorKioskHelper.goNext("walkin")`. This makes your screen
behave like a real kiosk state, as the Cancel/Back buttons in the kiosk shell
auto-render, the state machine handles transitions, and your component lifecycle
runs (`$onInit`, `$onDestroy`).

### 4. CSS injection timing

If you need to inject CSS to hide platform UI elements, the `<style>` tag needs
to land in `document.head` AFTER all platform stylesheets, with sufficient
selector specificity to win. Some kiosk runtimes don't have `document.head`
ready when the patch script first runs, so inject from BOTH a synchronous IIFE
(works for normal browsers) AND a `.run()` block fired through `$timeout(0)`
after Angular bootstrap (catches the late-DOM cases).

### 5. Hidden v3 endpoints

The public OpenAPI at `/api/v3/<service>/openapi` significantly underrepresents
the API surface. These are the notable hidden endpoints I found by reading the
bundled JS:

- `POST /api/v3/visitormanagement/visitors` creates a visitor (OpenAPI only
  shows DELETE/PATCH on `/visitors/{id}`).
- `POST /api/v3/visitormanagement/invitations` creates an invitation
  (`type: "DropIn"` for walk-ins). This is what fires the host-notification
  chain (Teams Passport bot, Concierge fan-out, Appspace app push, email).

When the public OpenAPI says something is impossible, grep the card bundle's
`app-*-min.js` for the function name; the real endpoint is usually there.

## Authentication

Appspace API v3 uses a Subject ID + Refresh Token pair. Both are issued at token
creation time, and **the refresh token is shown only once**, so capture both values
immediately using these steps:

1. In the Appspace console: **Admin → Integrations → API Tokens → +ADD**
2. Name the token, attach it to a Service Account user with appropriate
   permissions (User Reader, Device Reader, Reservation Reader/Writer, etc.)
3. On the confirmation screen, copy **both** the Subject ID and the Refresh
   Token. Save the Refresh Token immediately, because it cannot be retrieved later.

Store credentials in a swamp vault:

```bash
swamp vault create local_encryption appspace
echo -n "<subject-id-uuid>"       | swamp vault put appspace subject-id
echo -n "<refresh-token-uuid>"    | swamp vault put appspace refresh-token
echo -n "https://<tenant>.cloud.appspace.com" | swamp vault put appspace base-url
```

The `base-url` differs by tenant. Public cloud is
`https://api.cloud.appspace.com`, and dedicated tenants use the form
`https://appNN.cloud.appspace.com`, where `NN` is the number of the cluster
assigned to your tenant.

## Configuration in models

All seven models share the same three global arguments, resolved from the
vault entries created above:

```yaml
attributes:
  subjectId: "${{ vault.get(appspace, subject-id) }}"
  refreshToken: "${{ vault.get(appspace, refresh-token) }}"
  baseUrl: "${{ vault.get(appspace, base-url) }}"
```

Access tokens are exchanged automatically and cached in-process for ~1 hour (the
lifetime returned by Appspace, minus a 60-second safety buffer).

## Token permissions

The Service Account user the token impersonates inherits its scopes from the
account user object, so the permissions assigned to that user decide which
models work. Full coverage needs User Manager plus Device Reader/Writer for
device management, Reservation Reader/Writer for reservation management, and
Library Reader/Writer for card management. Operational methods (sendCommand,
createTaskDeployment, deleteReservation) require write scopes, while queries are
read-only.

## Dry-run writes

`createReservation`, `deleteProperties`, `deleteLocationProperties`,
`sendCommand`, `createTaskDeployment`, `createDropInInvitation`, visitor
`update` and card `deleteTemplate` change nothing unless you pass
`"dryRun": false` (`deleteTemplate` also needs `"confirm": true`). A dry run of `sendCommand` or `createTaskDeployment` writes
the exact request it would send to `deviceCommandPlan` / `taskDeploymentPlan`.
`sendCommand` additionally refuses a live reboot, reset, power, update or
reconfigure-class command (for example `restart`) unless you also pass
`"confirm": true`; the published OpenAPI has no command list, so this is
matched by command name and errs wide. A dry run still performs the reads it
needs (the organizer lookup, the current properties) and records what it would
send: `reservationPlan` holds the full `CreateResourceReservationPayload` body,
and `propertyDeletion` holds the planned delete requests.

## Reliability, paging and safety

Every request has a timeout (30 seconds by default). Reads, PUTs and DELETEs
are retried with exponential backoff on 429 (honouring `Retry-After`), 5xx, and
network failures, up to three retries. POST and PATCH are sent once and never
retried, because they are not idempotent. A failed call throws an error that
carries the HTTP status, and the models branch on that status rather than on
the message text.

List methods stop at `maxItems`. Each run also writes a `listResult` record
(kept seven days) with the item count and a `truncated` flag, which is true
only when the tenant holds more items than the cap allowed. A truncated run
also logs a `WARNING:` line. Endpoints that return a single page are flagged
the same way when the page is full.

Records are named with the object's label plus the first eight characters of
its id (for example `lobby-display-aaaaaaaa`), because Appspace display names
are not unique and two same-named rooms, devices or groups would otherwise
collide.

Deletes treat a 404 as already gone and record `alreadyGone: true`. A 409 on
`createReservation` means the slot is taken and fails the method. A 409 on
visitor `create`/`createDropInInvitation` re-reads the existing record and
stores it; if it cannot be identified, the method fails rather than storing a
partial record. A 409 on `createTaskDeployment` fails with a pointer to
`listTaskDeployments`.

`publishToDevice` with `publishingRule: "Overwrite"` replaces the channel's
publish targets with the one device; the default (Append) keeps the existing
targets. `setPublishTargets` refuses an empty target list, which would
unpublish the channel from every display.

`renderScreens` runs headless Chromium with its sandbox on. It adds
`--no-sandbox` only when running as root or when `SWAMP_CHROMIUM_NO_SANDBOX=1`
is set.

`pullCard` caps downloads at 25 MiB per file and 200 MiB per pull.

`build` and `renderScreens` kill a subprocess that outlives its deadline (10
minutes for a build, 60 seconds per screenshot) and fail the method, so a hung
toolchain or browser never holds the model lock. On macOS and Linux each
subprocess runs in its own process group, and at the deadline the whole group
is killed. On Windows only the direct child is killed, so grandchildren started
by the build or the browser can be left running. On every platform the method
returns at the deadline, even if a grandchild still holds the output pipes. `updateTemplate` fails when Appspace
answers the PUT with `false`.

`deleteTemplate` removes a card template instance
(`DELETE /api/v3/libraries/cardtemplates/{id}`). It is dry-run by default: it
reads the template and records what would be deleted in `templateDeletion`. A
live delete needs both `"dryRun": false` and `"confirm": true`. A template that
is already gone (404) counts as deleted.

`publishToDevice` with Append re-sends every existing target with its exact
`PublishingTargetType` (all 11 members, numeric or string as the API reports
them) and refuses to write when a target has an unknown type, so appending a
device never rewrites a location or user-group target. `setPublishTargets`
accepts every `PublishingTargetType` member. Both methods refuse to write unless the
current-targets read answers a complete `PagedResultOfPublishTo`: an `items`
array, numeric `start`/`limit`/`size`, `start` 0, `size` no larger than the
items returned, `isEndOfPage` not false and no `nextPage` cursor (an empty
body, 204 or `{}` never counts as "no targets"). The same checks apply to the
read-back after the PUT; a failed read-back reports that the PUT was accepted
and asks you to run `getPublishTo` to confirm the current targets. Target ids
are compared case-insensitively. The methods also fail when the PUT
answer is not a `CommandResultOfBoolean` with `isSuccess: true`, and fail when
a read-back does not hold exactly the intended target set.

### Player Property values are not stored by default

Player Properties can hold credentials, so `getProperties`,
`setProperties`, `getLocationProperties` and `setLocationProperties` store
only each key, whether it is disabled, and its origin. Pass
`"includeValues": true` to also write the values into the
`devicePropertyValues` / `locationPropertyValues` specs, which are marked
sensitive.

## Calls aligned with the published OpenAPI

Several methods were brought into line with the request and response shapes the
Appspace v3 OpenAPI documents, and in a few places the live API disagrees with
the spec, in which case the method follows what the API and console actually do.
Each note below records what a method sends and why, so a caller upgrading from
an earlier version can see what changed.

- `getStatuses` needs a `locationId`. The Device Service OpenAPI declares no
  parameters for `GET /api/v3/devices/devicestatuses`, but the API answers 400
  "A location must be specified" without one. The method sends `locationId` and
  `includeSubLocation` (default true), as the Appspace console does, in a
  single request with no `start`/`limit` (the spec declares no paging), flags
  the result `truncated` from the response envelope, and applies the optional
  `deviceIds` filter itself, because the API has no device filter.
- `checkUserAvailability` sends the `organizerId` and `isAllDay` that
  `CheckUserAvailabilityRequest` requires. Pass `organizerId` directly, or
  `organizerEmail` to look it up; with neither, the organizer is the token's own
  user. `isAllDay` defaults to false and `timeZone` is optional.
- `updateTemplate` sends the `cardTemplateId` and `cardTemplateTypeId` that
  `UpdateCardTemplateRequest` requires. If you omit `cardTemplateTypeId`, the
  method reads the template first and uses its `cardTemplateType.id`.

- `listReservations` takes `organizerId`, or `organizerEmail`, which is
  resolved to the documented `organizerId` (the old `organizer` argument is
  gone). `getSchedule` sends the required `includeSourceObject` and `isAllDay`
  (default false). `cancelEvent` no longer sends `reason`, which
  `CancelResourceEventPayload` does not have.
- `listEvents`, `listReservations`, `getMyEvents` and the visitor list reads
  make one request without `start`/`limit`, because those endpoints declare no
  paging; `truncated` comes from the response envelope or `maxItems`.
- `findByEmail` sends the documented `Keyword` filter and matches the email
  exactly by default. User, visitor and group-member records are named email
  (or label) plus an id suffix, because sanitized emails can collide;
  `getGroupMembers` writes its own `groupMember` spec and reads the documented
  cursor endpoint `GET /api/v3/users/group-members/cursor?UserGroupIds=<id>`,
  following `nextPage` until `isEndOfPage`, and flags `truncated` only when
  members exist past `maxItems`. User `list` no longer takes `userType`; the
  users API has no such filter, so it was silently ignored.
- `updateReservation` sends `effectiveStartAt`/`effectiveEndAt`, the fields
  `UpdateResourceReservationPayload` declares (it has no `startAt`/`endAt`).
- `listTaskDeployments` takes the documented `taskClass` (required),
  `targetId`, `targetType` and `status` filters and reads the `result` array
  the API returns. `getTaskResponses` requires `taskClass`.
- `cancelEvent` sends the required `updateOption` (default `ThisEventOnly`);
  `releaseEvent` sends the required `resourceIds` (default: every resource on
  the event); `endEvent` and `checkinEvent` send the required empty body.
- `updateTemplate` reads the template and merges your fields over it before
  its full-replace PUT, so a name-only update no longer blanks the model or
  schema. `createTemplate` returns an existing template with the same name and
  type instead of creating a duplicate.
- `createTaskDeployment` sends the `taskId` query parameter that
  `CreateTaskDeploymentsAsync` requires (the task template id). The spec
  declares no request body and leaves the `targetType` enum unresolved, so the
  JSON body follows what the console sends and is not spec-verified; the same is
  true of `sendCommand`'s body (`POST /api/v3/devices/{deviceid}/command`). A
  409 on `createTaskDeployment` fails and points you to `listTaskDeployments`,
  because the spec has no call that returns a single deployment
  (`GET /tasks/deployments/{taskId}` answers a boolean). A live answer without a
  deployment id also fails rather than reporting success, since a deployment may
  still have been created.
- `list` sends the documented `LocationId`, `GroupIds` and `Statuses` filters.
  `getStatuses` and `listGroups` send one request with no `start`/`limit` (the
  spec declares none) and take truncation from the response envelope.
  `screenCapture` reads the documented
  `GET /api/v3/devices/{deviceid}/screencapture`; a 204 is recorded as
  `capture: null`.

### Upgrade note (2026.12.14.1)

`createReservation` used to book immediately. It now defaults to `dryRun: true`
and only records the request body in `reservationPlan`. Workflows that create
reservations must add `dryRun: false` to keep booking. `getStatuses` now
requires `locationId` (calls without one were already rejected by the API).
`deleteProperties` previously always failed; it now works, dry-run by default.

Other changes for existing callers in this version: Player Property records
hold keys and origins only (values need `includeValues: true`);
`deviceStatuses`, `deviceIntegrations`, `taskResponses` and `myEvents` records
changed shape; device, device-group, reservable-resource and user-group
instance names gained an id suffix; visitor events moved from the `invitation`
spec to `visitorEvent`; every list method writes a `listResult` record;
`sendCommand` and `createTaskDeployment` are dry-run by default (reboot/reset-class commands also need `confirm: true`); `publishToDevice` Overwrite now really overwrites; `setPublishTargets` rejects
an empty list; a 409 on `createReservation` fails; `createTemplate` is
idempotent; `pullCard` enforces size caps.

## Custom card development

Custom card development on Appspace has one hard limit that shapes the whole
workflow:

**`POST /api/v3/libraries/cardtemplatetypes` is not exposed in the public v3 API
(HTTP 405).** A new card template type can only be registered by uploading the
.zip via the Appspace console (`Library > Cards > Upload`). After that one-time
step, all instance management is REST-driven.

The `appspace-card` model bridges this gap in three stages:

1. **Build locally**: `scaffold` → edit → `validate` → (optional `build`) →
   `package`. The `package` method emits a .zip with the contents-not-folder
   gotcha handled, plus the `Big Three` JSON files lined up correctly.
2. **Register via console**: upload the .zip in `Library > Cards > Upload`.
3. **Manage via REST**: `listTemplateTypes` to find the new
   `cardTemplateTypeId`, then `createTemplate` / `updateTemplate` to spin up
   configured instances and push them to channels and devices.

### The "Big Three" files

Every card requires three JSON files plus an `index.html` entry point:

- `manifest.json`: card identity (Id, Name, Version, Startup, Schema, Model,
  Thumbnail, DisplayFormats, Network.RequiresConnection, BaseCardTemplate, and
  optional CloudScopes/ConstellationScopes/TopicSubscriptions/Passports).
- `schema.json`: defines the admin-facing configuration form. Supports 19+
  input types (textbox, richtext, fileupload, fontupload, colorpicker, radio,
  dropdown, multiselect, celldata, datepicker, duration, toggle, checkbox,
  textstyle, background, label, text, tagsinput, textarea), input grouping,
  conditional visibility (`conditions` DSL), validation, and separate
  `editor`/`themeeditor` views.
- `model.json`: default values matching schema input names, as an array of
  `{name, type, value}`. The Golden Rule: every named schema input needs a
  matching entry in `model.inputs`. Use the array form; the player delivers
  models that way and CardAPI iterates `model.inputs` as an array, so an object
  keyed by input name silently breaks `${model.<name>}` lookups. `validate`
  flags the object form.

The scaffold method emits a minimal vanilla-HTML/JS card that needs no build
step. Its `index.html` uses CardAPI the way Appspace's own cards do: the global
`$cardApi`, `subscribeModelUpdate` registered before `init()`, then
`notifyOnLoad()` once `isReady()` resolves. Input values arrive with any
`${property.<key>}` tokens already replaced.

Appspace's own cards bundle CardAPI rather than relying on the player to inject
it, and it needs jQuery. The scaffold therefore loads `console/cardapi.js` and
`console/jquery-3.7.1.min.js` and writes a `SOURCES.md` saying where to get
them: `cardapi.js` from any of Appspace's stock cards via `pullCard`, and jQuery
from cdnjs. I don't redistribute `cardapi.js` here because it's Appspace's code.
`verifyPackage` refuses a zip whose `index.html` references a `console/` script
that isn't in it, so a card can't ship without them.

### Player Properties (per-device and per-location values)

Player Properties are key/value pairs set on a device or on a location. A device
inherits every property on its location unless it sets the same key itself. At
playback the player hands them to the card in CardAPI's `api.init` message as
`config.properties`, and CardAPI replaces any `${property.<key>}` token in the
card's input values before the card sees them. The key match is
case-insensitive. A key the device doesn't have is left in place as literal
text, so a card that depends on one should check for an unresolved token.

That makes one card serve many sites. A Web View card whose address is
`https://dashboards.example.com/site?id=${property.site_id}` loads a different
page on every display, driven only by each location's `site_id`. I verified this
on Samsung Tizen players with the stock Web View card.

Set them with the `appspace-device` model:

```bash
# one display
swamp model method run my-device setProperties --input '{
  "deviceId": "<uuid>",
  "properties": { "site_id": "1042" }
}'

# every display in a location inherits this
swamp model method run my-device setLocationProperties --input '{
  "locationId": "<location uuid>",
  "properties": { "site_id": "1042" }
}'
```

Both writes merge, so keys you don't name are left alone. `getProperties`
returns everything a device resolves, including inherited and account-default
values; each item's `origin.type` says whether it comes from the `Device` or a
`Network` (location).

These methods use `/api/v3/networks/devices/{id}/properties` and
`/api/v3/networks/{id}/properties`, which is what the Appspace console calls.
The documented `/api/v3/devices/{id}/properties` returned 400 on every verb on
the tenant I tested against.

Deleting uses the calls the Appspace console makes. `deleteProperties` sends
`POST /api/v3/devices/{id}/properties/delete` with `{"keys": [...]}` (the
`DeleteDevicePropertiesAsync` route in the Device Service OpenAPI). It removes
only values set on the device itself, so a key the device inherits comes back
from its location. `deleteLocationProperties` sends one
`DELETE /api/v3/networks/{id}/properties?key=<key>` per key. Both are **dry-run
by default**: they read the current properties and write a `propertyDeletion`
record listing the keys found, the keys missing, and the exact requests, without
sending anything. Pass `"dryRun": false` to delete. Keys that aren't present are
reported and never sent, and an empty or blank key is refused before any request
goes out.

```bash
swamp model method run my-device deleteLocationProperties --input '{
  "locationId": "<location uuid>",
  "propertyNames": ["site_id"],
  "dryRun": false
}'
```

## Service availability

The following v3 services are modeled by this extension and have been verified
functional: `authorization`, `users`, `reservation`, `channeldirectory`,
`channelplaylist`, `livechannel`, `libraries`, `devices`, `networks` (Player
Properties), and `visitormanagement`. The `contentfeed` service is not modeled. The `signschannel` (Advanced Channel) service returned 500
InternalServerError on the tenant used for development and is not modeled here.
Service availability may vary by tenant version, so if a method unexpectedly
errors, check `/api/v3/<service>/openapi` on your tenant.

The deprecated `appNN.cloud.appspace.com/docs` API is not used and should not be
referenced, because it lists services (networks, spaces, accounts, applications,
campaigns, notifications, webhooks, system actions) that are not present in v3.

/**
 * Start / stop / watch for the Espresso Series 1.
 *
 * Everything here is built around one fact: a 200 from Fellow's cloud does not
 * mean the machine did anything. The original `start` was accepted and ignored
 * on firmware 2.3.20 and 2.5.15. So these helpers report what was sent, what
 * Fellow replied and what the device object did afterwards, and never claim
 * that a shot started or stopped.
 *
 * The evidence behind each variant, and the order to try them in, is in
 * docs/series-1-start-stop.md.
 */

import {
  forbiddenProperties,
  type SoloClient,
  type SoloCommandReply,
  type SoloCommandRequest,
} from "./solo-api.js";

export type DeviceState = Record<string, unknown>;

/**
 * Cloudflare's free plan allows 50 outbound requests per incoming request.
 * Auth, device lookup and the command itself need a few of them.
 */
const MAX_SAMPLES = 40;
const MIN_INTERVAL_MS = 2000;

/** Bulky lists that do not describe what the machine is doing right now. */
const IGNORED_FIELDS = new Set(["profiles", "recipes"]);

/**
 * Fields already seen on an idle Series 1 (firmware 2.3.20 and 2.5.15). None
 * carries pressure, flow, temperature or a shot timer. Anything outside this
 * set is new, and is reported so a firmware or API update that starts exposing
 * shot data does not go unnoticed.
 */
const KNOWN_FIELDS = new Set([
  "id", "displayName", "deviceType", "sku", "serialNumber", "firmwareVersion",
  "firmwareUpgradeRequired", "isConnected", "connectionTimestamp", "activeProfileId",
  "metricUnit", "preciseUnit", "dvolUnit", "tempUnit", "bvolUnit", "whUnit", "htUnit",
  "showDrops", "settingsVersion", "version", "enabledFlags", "deviceTimezone",
  "elevation", "displayClock", "displayClock24hrMode", "missingWater", "awsStatus",
  "chimeVolume", "chime", "autoStop", "brewGuidance", "groupRinse", "language",
  "preheat", "showerRem", "backflushRem", "descaleRem", "totalDescaleCount",
  "totalBackflushCount", "totalShowerCount", "waterHardness", "deletedAt",
]);

export interface FieldChange {
  /** seconds since the watch began */
  at: number;
  field: string;
  from: unknown;
  to: unknown;
}

export interface WatchResult {
  seconds: number;
  samples: number;
  failedReads: number;
  changes: FieldChange[];
  newFields: Record<string, unknown>;
}

export function diffState(before: DeviceState, after: DeviceState, at: number): FieldChange[] {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: FieldChange[] = [];
  for (const field of fields) {
    if (IGNORED_FIELDS.has(field)) continue;
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      changes.push({ at, field, from: before[field], to: after[field] });
    }
  }
  return changes;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Read-only: sample the device object and record every field that changes. */
export async function watchMachine(
  client: SoloClient,
  seconds: number,
  baseline?: DeviceState,
): Promise<WatchResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.round((Date.now() - startedAt) / 100) / 10;
  const interval = Math.max(MIN_INTERVAL_MS, Math.ceil((seconds * 1000) / (MAX_SAMPLES - 1)));

  let previous = baseline ?? null;
  let samples = 0;
  let failedReads = 0;
  const changes: FieldChange[] = [];
  const newFields: Record<string, unknown> = {};

  for (let i = 0; i < MAX_SAMPLES; i++) {
    try {
      const state = await client.getState();
      samples++;
      if (previous) changes.push(...diffState(previous, state, elapsed()));
      for (const [field, value] of Object.entries(state)) {
        if (!KNOWN_FIELDS.has(field) && !IGNORED_FIELDS.has(field)) newFields[field] = value;
      }
      previous = state;
    } catch {
      // One dropped read should not throw away the rest of the recording.
      failedReads++;
    }
    if (Date.now() - startedAt + interval > seconds * 1000) break;
    await sleep(interval);
  }
  return { seconds: elapsed(), samples, failedReads, changes, newFields };
}

export function formatWatch(w: WatchResult): string {
  const lines = [
    `Watched for ${w.seconds}s: ${w.samples} good reads, ${w.failedReads} failed.`,
  ];
  if (!w.samples) {
    lines.push("No successful reads, so this says nothing about the machine.");
    return lines.join("\n");
  }
  if (w.changes.length) {
    lines.push("Fields that changed:");
    for (const c of w.changes) {
      lines.push(`  +${c.at}s  ${c.field}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`);
    }
  } else {
    lines.push("No field changed.");
  }
  const added = Object.entries(w.newFields);
  lines.push(
    added.length
      ? `Fields not seen on earlier firmware: ${added.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}`
      : "No fields beyond the ones already known.",
  );
  return lines.join("\n");
}

/** Why a start must not be sent, or null when the cloud-side checks pass. */
export function startBlocker(
  state: DeviceState,
  expected: { id?: string; title?: string } | null,
  requested: string,
): string | null {
  if (state.isConnected !== true) {
    return "The Series 1 is not reporting as connected, so a start could be lost or arrive late.";
  }
  if (!expected) {
    return `No espresso profile matched "${requested}". Run list_espresso_profiles — titles are case-sensitive.`;
  }
  if (state.activeProfileId !== expected.id) {
    return (
      `The active profile is ${JSON.stringify(state.activeProfileId)}, not "${expected.title ?? expected.id}". ` +
      "Starting now would brew the wrong recipe. Set the active profile first."
    );
  }
  return null;
}

export const START_VARIANTS = ["app", "profile", "profile-confirmed", "profile-water", "profile-water-confirmed", "aiden-route", "aiden-route-full", "original"] as const;
export type StartVariant = (typeof START_VARIANTS)[number];

export const STOP_VARIANTS = ["app", "aiden-route", "original"] as const;
export type StopVariant = (typeof STOP_VARIANTS)[number];

/** Fellow refuses less: "amountOfWater must not be less than 150". Presumably mL. */
const MIN_WATER = 150;

export function startRequest(variant: StartVariant, profileId: string): SoloCommandRequest {
  switch (variant) {
    // What the Fellow app sends first for the Aiden's Instant Brew. It adds
    // `confirm` only after the cloud has answered with a warning.
    case "app":
      return { command: "start" };
    // The app's other start names the recipe. `amountOfWater` is left out: a
    // Series 1 profile sets its own yield, and Fellow's minimum is far above it.
    case "profile":
      return { command: "start", body: { profileId } };
    case "profile-confirmed":
      return { command: "start", confirm: true, body: { profileId } };
    // The app's complete Aiden request. Could dispense the full amount.
    case "profile-water":
      return { command: "start", body: { profileId, amountOfWater: MIN_WATER } };
    case "profile-water-confirmed":
      return { command: "start", confirm: true, body: { profileId, amountOfWater: MIN_WATER } };
    // The app has no `solo/` start at all, so this is literally its only route.
    case "aiden-route":
      return { command: "start", sharedRoute: true };
    // Address and body both exactly as the app builds them for the Aiden.
    case "aiden-route-full":
      return { command: "start", sharedRoute: true, body: { profileId, amountOfWater: MIN_WATER } };
    // Known to be ignored on 2.3.20 and 2.5.15. Kept to re-test new firmware.
    case "original":
      return { command: "start", confirm: true };
  }
}

export function stopRequest(variant: StopVariant): SoloCommandRequest {
  switch (variant) {
    // The app never sends `confirm` with a stop.
    case "app":
      return { command: "stop" };
    case "aiden-route":
      return { command: "stop", sharedRoute: true };
    case "original":
      return { command: "stop", confirm: true };
  }
}

/** `PATCH solo/…/start {"profileId":"5_lever"}` — without the device id. */
export function describeRequest(req: SoloCommandRequest): string {
  return (
    `PATCH ${req.sharedRoute ? "" : "solo/"}devices/…/${req.command}${req.confirm ? "?confirm=true" : ""}` +
    (req.body ? ` ${JSON.stringify(req.body)}` : " (no body)")
  );
}

export interface CommandOutcome {
  /** accepted = cloud said 2xx; rejected = it refused; unknown = no clear answer */
  result: "accepted" | "rejected" | "unknown";
  text: string;
  /** Fellow's parsed reply body, when one arrived */
  body?: unknown;
}

const MAX_REPLY_CHARS = 1500;

function formatReply(reply: SoloCommandReply): string {
  const raw = JSON.stringify(reply.body);
  return raw.length > MAX_REPLY_CHARS ? `${raw.slice(0, MAX_REPLY_CHARS)}… (cut short)` : raw;
}

/** Send one command exactly once and describe only what is actually known. */
export async function sendCommand(
  client: SoloClient,
  req: SoloCommandRequest,
): Promise<CommandOutcome> {
  const sent = describeRequest(req);
  // Resolve the device first, so that failing to do so is never reported as
  // a command that might have gone out.
  await client.getDevice();
  let reply: SoloCommandReply;
  try {
    reply = await client.sendCommand(req);
  } catch (err) {
    return {
      result: "unknown",
      text:
        `No answer to ${sent} (${err instanceof Error ? err.message : String(err)}). ` +
        "It may or may not have reached the machine. Check the machine before sending anything again.",
    };
  }
  const facts =
    `Sent: ${sent}\nAt: ${reply.sentAt.toISOString()} (round trip ${reply.roundTripMs} ms)\n` +
    `Fellow replied: HTTP ${reply.status} ${formatReply(reply)}`;
  const { body } = reply;
  if (reply.ok) {
    return {
      result: "accepted",
      body,
      text:
        `Fellow's cloud accepted "${req.command}". This does NOT prove the machine acted — ` +
        `ask the user what the panel and pump did.\n${facts}`,
    };
  }
  if (reply.status < 500) {
    return { result: "rejected", body, text: `Fellow's cloud refused "${req.command}".\n${facts}` };
  }
  return {
    result: "unknown",
    body,
    text:
      `Fellow's cloud failed while handling "${req.command}". It may or may not have reached the ` +
      `machine. Check the machine before sending anything again.\n${facts}`,
  };
}

/** Fellow refuses a start carrying this field (seen live on 2.5.15). */
const GUARD_FIELD = "settingsVersion";

/** Names worth asking about: the Aiden's two, then guesses for an espresso start. */
const CANDIDATE_FIELDS: Record<string, unknown> = {
  profileId: "",
  amountOfWater: 0,
  confirm: true,
  profile: "",
  activeProfileId: "",
  dose: 0,
  ratio: 0,
  volume: 0,
  duration: 0,
  command: "",
  action: "",
  source: "",
};

/**
 * Ask which fields `start` accepts without starting anything: Fellow names
 * every field it does not allow, and the guard field makes it refuse the whole
 * request. That refusal is observed behaviour, not a guarantee, so callers
 * still need the user at the machine.
 */
export async function checkStartFields(client: SoloClient): Promise<CommandOutcome> {
  const outcome = await sendCommand(client, {
    command: "start",
    body: { [GUARD_FIELD]: Math.floor(Date.now() / 1000), ...CANDIDATE_FIELDS },
  });
  const reading =
    outcome.result === "rejected"
      ? readFieldCheck(outcome.body)
      : "Fellow did NOT refuse this as expected, so treat it as a real start and check the machine now.";
  return { ...outcome, text: `${reading}\n\n${outcome.text}` };
}

/** Split the candidates by whether Fellow's refusal named them. */
function readFieldCheck(body: unknown): string {
  const refused = new Set(forbiddenProperties(body));
  if (!refused.has(GUARD_FIELD)) {
    return "Inconclusive: the refusal was not about field names.";
  }
  const names = Object.keys(CANDIDATE_FIELDS);
  const no = names.filter((n) => refused.has(n));
  const maybe = names.filter((n) => !refused.has(n));
  if (!no.length) {
    return "Inconclusive: Fellow named only the guard field, so it may stop at the first problem.";
  }
  return [
    `Not allowed: ${no.join(", ")}`,
    maybe.length
      ? `Not refused, so probably real fields: ${maybe.join(", ")}`
      : "None of the candidates is a real field, so start takes no body we know of.",
  ].join("\n");
}

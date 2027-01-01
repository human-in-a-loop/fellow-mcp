/**
 * Start / stop / watch for the Espresso Series 1.
 *
 * Everything here is built around one fact: a 200 from Fellow's cloud does not
 * mean the machine did anything. Firmware 2.3.20 ignored `start` and `rinse`
 * after the cloud accepted them, and 2.5.15 did the same with `start` when
 * tried on a real, heated machine on 2027-01-01 (the device object stayed
 * unchanged for 29 s). `stop` has only been sent with no shot known to be
 * running, so it is still unproven. So these helpers report what was sent and
 * what the device object did afterwards, and never claim that a shot started
 * or stopped.
 */

import { FellowApiError } from "./fellow-api.js";
import type { SoloClient, SoloCommand } from "./solo-api.js";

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

export interface CommandOutcome {
  /** accepted = cloud said 2xx; rejected = it refused; unknown = no answer */
  result: "accepted" | "rejected" | "unknown";
  text: string;
}

/** Send one command exactly once and describe only what is actually known. */
export async function sendCommand(
  client: SoloClient,
  command: SoloCommand,
): Promise<CommandOutcome> {
  const sentAt = new Date();
  try {
    const body = await client.sendCommand(command);
    return {
      result: "accepted",
      text:
        `Fellow's cloud accepted "${command}" sent at ${sentAt.toISOString()} ` +
        `(round trip ${Date.now() - sentAt.getTime()} ms). This does NOT prove the machine acted — ` +
        `ask the user what the panel and pump did.\nRaw response: ${JSON.stringify(body)}`,
    };
  } catch (err) {
    if (err instanceof FellowApiError && err.status && err.status < 500) {
      return {
        result: "rejected",
        text: `Fellow's cloud refused "${command}" (HTTP ${err.status}): ${err.message}`,
      };
    }
    return {
      result: "unknown",
      text:
        `No clear answer to "${command}" (${err instanceof Error ? err.message : String(err)}). ` +
        "It may or may not have reached the machine. Check the machine before sending anything again.",
    };
  }
}

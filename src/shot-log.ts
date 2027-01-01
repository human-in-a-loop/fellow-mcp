/**
 * Espresso shot log, kept in this server's own KV namespace.
 *
 * Fellow stores no shot history, so the user reports each shot and we save it
 * with a snapshot of the recipe. The snapshot matters: a custom profile can be
 * edited later, and a log that only pointed at it would silently change.
 *
 * Keys are scoped by the Series 1 id that Fellow returns for the signed-in
 * account, never by anything the caller passes in, so one account cannot read
 * another's log. Records have no expiry; they go when the user deletes them.
 */

import type { SoloProfile } from "./solo-api.js";

export const TASTES = ["sour", "bitter", "astringent", "thin", "balanced"] as const;
export type Taste = (typeof TASTES)[number];

const RECIPE_FIELDS = [
  "id", "title", "folder", "dose", "ratio", "temperature", "adaptive", "decliningTemp",
  "preInfusionEnabled", "preInfusionDuration", "preInfusionFillFlowRate",
  "preInfusionHoldPressure", "infusion", "rampDownEnabled", "rampDownDuration",
  "rampDownEndPressure",
] as const;

export type ShotRecipe = Pick<SoloProfile, (typeof RECIPE_FIELDS)[number]>;

export interface LoggedShot {
  id: string;
  at: string;
  bean: string;
  grinder: string;
  grindSetting: number;
  doseG: number;
  yieldG?: number;
  timeS: number;
  taste: Taste[];
  rating?: number;
  notes?: string;
  recipe: ShotRecipe;
}

/** KV's bulk read takes at most 100 keys. */
const SCAN_LIMIT = 100;

const prefix = (deviceId: string) => `shot:${deviceId}:`;

export function snapshotRecipe(profile: SoloProfile): ShotRecipe {
  return Object.fromEntries(
    RECIPE_FIELDS.filter((f) => profile[f] != null).map((f) => [f, profile[f]]),
  ) as ShotRecipe;
}

export async function saveShot(
  kv: KVNamespace,
  deviceId: string,
  shot: Omit<LoggedShot, "id" | "at">,
): Promise<LoggedShot> {
  const now = Date.now();
  // KV lists keys in ascending order, so an inverted clock puts newest first.
  const id = `${String(9_999_999_999_999 - now).padStart(13, "0")}-${crypto.randomUUID().slice(0, 4)}`;
  const record: LoggedShot = { id, at: new Date(now).toISOString(), ...shot };
  await kv.put(prefix(deviceId) + id, JSON.stringify(record));
  return record;
}

/** Newest first, looking back over the last 100 shots. */
export async function recentShots(
  kv: KVNamespace,
  deviceId: string,
  bean?: string,
): Promise<LoggedShot[]> {
  const { keys } = await kv.list({ prefix: prefix(deviceId), limit: SCAN_LIMIT });
  if (!keys.length) return [];
  const names = keys.map((k) => k.name);
  const found = await kv.get<LoggedShot>(names, "json");
  const shots = names.map((n) => found.get(n)).filter((s): s is LoggedShot => s != null);
  const wanted = bean?.trim().toLowerCase();
  return wanted ? shots.filter((s) => s.bean.toLowerCase().includes(wanted)) : shots;
}

export async function removeShot(
  kv: KVNamespace,
  deviceId: string,
  id: string,
): Promise<LoggedShot | null> {
  const key = prefix(deviceId) + id;
  const shot = await kv.get<LoggedShot>(key, "json");
  if (shot) await kv.delete(key);
  return shot;
}

export function formatShot(s: LoggedShot): string {
  const bits = [
    `grind ${s.grindSetting}`,
    `${s.doseG} g in`,
    s.yieldG != null ? `${s.yieldG} g out` : "yield not recorded",
    `${s.timeS}s`,
    s.taste.length ? s.taste.join(" + ") : "",
    s.rating != null ? `${s.rating}/10` : "",
  ].filter(Boolean);
  return (
    `${s.at.slice(0, 16).replace("T", " ")} UTC  ${s.bean} on "${s.recipe.title ?? s.recipe.id}"\n` +
    `  ${bits.join(", ")} (${s.grinder})${s.notes ? `\n  ${s.notes}` : ""}\n  id: ${s.id}`
  );
}

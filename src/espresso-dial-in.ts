/**
 * Next-step suggestion for an espresso shot: one change at a time.
 *
 * These are general espresso rules of thumb, not values harvested from Fellow
 * data — the Aiden has a profile dataset behind its heuristics, the Series 1
 * does not. The one thing that is the user's own evidence is the grind bracket:
 * once the log holds a too-slow and a too-fast shot, the answer lies between.
 */

import type { LoggedShot, ShotRecipe } from "./shot-log.js";

/** The server rejects anything hotter (curvia's FELLOW_API.md). */
const MAX_TEMP_C = 94;
/** Outside these, flow is off enough that taste says little about the recipe. */
const SLOW = 1.25;
const FAST = 0.8;
const YIELD_TOLERANCE = 0.15;

export function plannedSeconds(r: ShotRecipe): number | null {
  if (!r.infusion?.length) return null;
  return (
    r.infusion.reduce((sum, stage) => sum + stage.duration, 0) +
    (r.preInfusionEnabled ? (r.preInfusionDuration ?? 0) : 0) +
    (r.rampDownEnabled ? (r.rampDownDuration ?? 0) : 0)
  );
}

type Pace = "slow" | "fast" | "ok";

function pace(shot: LoggedShot): Pace | null {
  const planned = plannedSeconds(shot.recipe);
  if (!planned) return null;
  const ratio = shot.timeS / planned;
  return ratio > SLOW ? "slow" : ratio < FAST ? "fast" : "ok";
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Grind settings are only comparable when everything else matched. */
function comparable(a: LoggedShot, b: LoggedShot): boolean {
  return (
    same(a.bean, b.bean) &&
    same(a.grinder, b.grinder) &&
    Math.abs(a.doseG - b.doseG) <= 0.5 &&
    JSON.stringify(a.recipe) === JSON.stringify(b.recipe)
  );
}

function suggestGrind(shot: LoggedShot, direction: "slow" | "fast", earlier: LoggedShot[]): string {
  const word = direction === "slow" ? "coarser" : "finer";
  const opposite = direction === "slow" ? "fast" : "slow";
  const others = earlier.filter((s) => comparable(s, shot) && s.grindSetting !== shot.grindSetting);

  const good = others.find((s) => pace(s) === "ok");
  if (good) {
    return `Go back to grind ${good.grindSetting}: with these beans and this recipe it ran on time (${good.timeS}s).`;
  }

  const gap = (s: LoggedShot) => Math.abs(s.grindSetting - shot.grindSetting);
  const bracket = others
    .filter((s) => pace(s) === opposite)
    .sort((a, b) => gap(a) - gap(b))[0];
  if (bracket) {
    const range = `Grind ${shot.grindSetting} ran ${shot.timeS}s and ${bracket.grindSetting} ran ${bracket.timeS}s`;
    const wholeSteps = Number.isInteger(shot.grindSetting) && Number.isInteger(bracket.grindSetting);
    if (wholeSteps && gap(bracket) <= 1) {
      return `${range}, one step apart. Stay on one of them and change the dose by 0.5 g instead.`;
    }
    const middle = (shot.grindSetting + bracket.grindSetting) / 2;
    const target = wholeSteps ? Math.round(middle) : Math.round(middle * 10) / 10;
    return `${range}, so try about ${target}, between the two.`;
  }
  return `Grind ${word}. Keep the dose, recipe and everything else the same.`;
}

export function suggestNext(shot: LoggedShot, earlier: LoggedShot[]): string {
  const { recipe } = shot;
  const planned = plannedSeconds(recipe);
  const target = recipe.ratio ? shot.doseG * recipe.ratio : null;
  const editNote =
    recipe.folder === "custom"
      ? ""
      : " This profile is read-only, so that needs a custom copy — ask before creating one.";

  if (target && shot.yieldG != null && Math.abs(shot.yieldG - target) / target > YIELD_TOLERANCE) {
    return (
      `Yield was ${shot.yieldG} g against a target of about ${Math.round(target)} g, so time and taste are hard to judge. ` +
      "If the shot was not stopped by hand, check the dose and the machine's volume calibration (Settings > Setup) before changing the recipe."
    );
  }

  const p = pace(shot);
  if (p === "slow" || p === "fast") {
    return `The shot took ${shot.timeS}s against a planned ${planned}s. ${suggestGrind(shot, p, earlier)}`;
  }

  const taste = new Set(shot.taste);
  const temp = recipe.temperature;
  if ((taste.has("sour") && taste.has("bitter")) || taste.has("astringent")) {
    return (
      "Sour and bitter together, or a dry finish, usually means water found a channel through the puck. " +
      "Repeat the same recipe with careful distribution and a level tamp before changing anything."
    );
  }
  if (taste.has("sour")) {
    return temp != null && temp < MAX_TEMP_C
      ? `Sour suggests under-extraction. Raise the temperature 1°C, to ${Math.min(MAX_TEMP_C, temp + 1)}°C.${editNote}`
      : "Sour suggests under-extraction, and temperature is already at its limit. Grind slightly finer.";
  }
  if (taste.has("bitter")) {
    return temp != null
      ? `Bitter suggests over-extraction. Lower the temperature 1°C, to ${temp - 1}°C.${editNote}`
      : "Bitter suggests over-extraction. Grind slightly coarser.";
  }
  if (taste.has("thin")) {
    return recipe.ratio != null && recipe.ratio > 1.5
      ? `Thin suggests too much water for the dose. Lower the ratio to 1:${Math.round((recipe.ratio - 0.25) * 100) / 100}.${editNote}`
      : "Thin at an already short ratio: raise the dose by 0.5 g if the basket has room.";
  }
  if (taste.has("balanced")) {
    return "On time and balanced. Keep this recipe and repeat it once to confirm.";
  }
  return planned
    ? "Flow looks on plan. Describe the taste to get a recipe suggestion."
    : "This recipe has no planned time to compare with. Describe the taste to get a suggestion.";
}

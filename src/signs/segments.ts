import { id, type Locale, type Proof } from "../program/events.js";
import { origins, type Program } from "../program/intake.js";
import { routeSchedule } from "./calendar.js";
import { chooseLanguage } from "./localized.js";

export interface SegmentLanguageResult {
  requested: Locale;
  /** "displayable" has an independently approved text; "review" is held for audit. */
  disposition: "displayable" | "review";
  /** Resolver state of the requested language itself. */
  status: string;
  /** The locale whose text is actually adopted (the requested language or a legal zh fallback). */
  adopted: Locale | null;
  fallback: boolean;
  text: string | null;
  auditor: string | null;
  witnesses: Proof[];
}

export interface SegmentResult {
  display: string;
  revision: number;
  stop: string;
  start: number;
  end: number;
  languages: SegmentLanguageResult[];
}

export interface SegmentLanguageReport {
  area: string;
  revision: number;
  from: number;
  to: number;
  locales: Locale[];
  name: string | null;
  segments: SegmentResult[];
  blocked: { display: string; revision: number; cause: string; origins: Proof[] }[];
  issues: string[];
  counts: { segments: number; displayable: number; review: number; blocked: number };
}

function languageSelection(locales: Locale[]): Locale[] {
  const chosen = Array.from(new Set(locales)).sort() as Locale[];
  if (!chosen.length || chosen.some(x => !["zh", "en", "yue"].includes(x))) {
    throw new RangeError("invalid board language selection");
  }
  return chosen;
}

/**
 * One row per scheduled road segment (the applicable event version inside the
 * requested time window) and requested language, split into displayable and
 * pending-review outcomes. The decision uses the same scope/version-aware rule
 * as the public board, so the two views can never disagree about which text is
 * adopted.
 */
export function segmentLanguageResults(
  data: Program, area: string, version: number, from: number, to: number, locales: Locale[],
): SegmentLanguageReport {
  id(area);
  const chosen = languageSelection(locales);
  const schedule = routeSchedule(data, area, version, from, to);
  const segments: SegmentResult[] = schedule.events.map(item => {
    const { display, revision, stop, start, end } = item.record;
    const languages: SegmentLanguageResult[] = chosen.map(requested => {
      const choice = chooseLanguage(data, item.record, requested);
      const { found, fallback, rendered } = choice;
      const displayable = rendered?.status === "approved" && typeof rendered.text === "string";
      return {
        requested,
        disposition: displayable ? "displayable" : "review",
        status: found.status,
        adopted: rendered?.locale ?? null,
        fallback: rendered ? rendered.locale !== requested : false,
        text: rendered?.text ?? null,
        auditor: rendered?.auditor ?? found.auditor ?? null,
        witnesses: origins([
          ...(schedule.route?.origins ?? []),
          ...item.origins,
          ...(rendered?.origins ?? found.origins),
          ...(fallback?.origins ?? []),
        ]),
      };
    });
    return { display, revision, stop, start, end, languages };
  });
  const displayable = segments.reduce((sum, segment) =>
    sum + segment.languages.filter(row => row.disposition === "displayable").length, 0);
  const review = segments.reduce((sum, segment) =>
    sum + segment.languages.filter(row => row.disposition === "review").length, 0);
  return {
    area, revision: version, from, to, locales: chosen, name: schedule.route?.record.name ?? null,
    segments, blocked: schedule.blocked, issues: schedule.notices,
    counts: { segments: segments.length, displayable, review, blocked: schedule.blocked.length },
  };
}

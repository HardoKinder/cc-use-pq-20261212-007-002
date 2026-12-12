import { type Item, recordKey, type Caption, type Review, type Proof, type Locale, type Event } from "../program/events.js";
import { type Program, typed, origins } from "../program/intake.js";
import { hash } from "../stream/framing.js";

export const LANGUAGES = ["zh", "en", "yue"] as const;
export const captionHash = (text: string) => hash(Buffer.from(text.normalize("NFC"), "utf-8"));
export type CaptionStatus = "pending" | "contested" | "approved" | "returned" | "stale" | "same-editor";

export interface Localization {
  locale: Locale;
  status: CaptionStatus;
  text: string | null;
  auditor: string | null;
  origins: Proof[];
}

interface LanguageFamilyGroup {
  captions: Item<Caption>[];
  reviews: Item<Review>[];
}

/**
 * Every caption/review variant for the exact `(area, display, locale)` scope,
 * grouped by the revision the record itself points at. Records for another
 * display or language are deliberately excluded: a card from another booth can
 * never certify this segment's language.
 */
function languageFamily(data: Program, area: string, display: string, locale: Locale) {
  const groups = new Map<number, LanguageFamilyGroup>();
  const collect = (kind: "caption" | "review") => {
    const prefix = `${area}/${kind}/${display}/`;
    const suffix = `/${locale}`;
    const consider = (key: string, item: Item) => {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) {
        return;
      }
      const revision = Number(key.slice(prefix.length, key.length - suffix.length));
      if (!Number.isSafeInteger(revision) || revision < 1) {
        return;
      }
      const group = groups.get(revision) ?? { captions: [], reviews: [] };
      if (kind === "caption" && item.record.kind === "caption") {
        group.captions.push(item as Item<Caption>);
      } else if (kind === "review" && item.record.kind === "review") {
        group.reviews.push(item as Item<Review>);
      }
      groups.set(revision, group);
    };
    for (const [key, item] of data.accepted) {
      consider(key, item);
    }
    for (const [key, variants] of data.conflicting) {
      for (const item of variants) {
        consider(key, item);
      }
    }
  };
  collect("caption");
  collect("review");
  return groups;
}

function familyProofs(groups: Map<number, LanguageFamilyGroup>): Proof[] {
  return origins(Array.from(groups.values()).flatMap(group => [
    ...group.captions.flatMap(item => item.origins),
    ...group.reviews.flatMap(item => item.origins),
  ]));
}

export function localeReview(data: Program, entry: Event, requested: Locale): Localization {
  const state: Localization = { locale: requested, status: "pending", text: null, auditor: null, origins: [] };
  // The event revision is the version the schedule is presenting at this time point.
  const applicableRevision = entry.revision;
  const scope = { area: entry.area, display: entry.display, revision: applicableRevision, locale: requested };
  const c = recordKey({ ...scope, kind: "caption", text: "", author: "" });
  const r = recordKey({ ...scope, kind: "review", reviewer: "", result: "return", textHash: "" });
  const rejected = [...data.conflicting.get(c) ?? [], ...data.conflicting.get(r) ?? []];
  if (rejected.length) {
    return { ...state, status: "contested", origins: origins(rejected.flatMap(item => item.origins)) };
  }
  const draft = data.accepted.get(c);
  const approval = data.accepted.get(r);
  if (draft?.record.kind === "caption" && approval?.record.kind === "review") {
    const history = origins([...draft.origins, ...approval.origins]);
    if (approval.record.reviewer === draft.record.author) {
      return { ...state, status: "same-editor", origins: history };
    }
    if (approval.record.textHash !== captionHash(draft.record.text)) {
      return { ...state, status: "stale", origins: history };
    }
    if (approval.record.result === "return") {
      return { ...state, status: "returned", auditor: approval.record.reviewer, origins: history };
    }
    return { ...state, status: "approved", text: draft.record.text, auditor: approval.record.reviewer, origins: history };
  }

  // The applicable revision lacks a complete, independently valid pair. The slot may still carry
  // an adjudication proof that points at a different version of the SAME segment+language (a
  // wrong-version confirmation), or competing variants. Those are explicit review holds: the
  // Chinese fallback must not mask them. Only a language with no adjudication evidence at all
  // remains "pending" and may use the compliant Chinese draft of the same activity.
  const family = languageFamily(data, entry.area, entry.display, requested);
  let competingVariants = false;
  let wrongVersionConfirmation = false;
  for (const [revision, group] of family) {
    if (group.captions.length > 1 || group.reviews.length > 1) {
      competingVariants = true;
    }
    if (revision !== applicableRevision && group.reviews.length > 0) {
      wrongVersionConfirmation = true;
    }
  }
  const orphanConfirmation = approval?.record.kind === "review" && draft?.record.kind !== "caption";
  if (competingVariants || wrongVersionConfirmation || orphanConfirmation) {
    const evidence = origins([
      ...(draft?.origins ?? []),
      ...(approval?.origins ?? []),
      ...familyProofs(family),
    ]);
    return { ...state, status: competingVariants ? "contested" : "stale", origins: evidence };
  }
  return { ...state, origins: origins([...(draft?.origins ?? []), ...(approval?.origins ?? [])]) };
}

export interface LanguageChoice {
  requested: Locale;
  found: Localization;
  fallback: Localization | null;
  rendered: Localization | null;
}

/**
 * Single decision rule shared by boards, explanations and segment reports.
 * A non-Chinese request falls back to the approved Chinese draft of the same
 * activity only while the requested language is genuinely still pending
 * (no usable or rejected confirmation). Invalid/conflicting/wrong-version
 * evidence keeps the slot on the review list instead of triggering fallback.
 */
export function chooseLanguage(data: Program, entry: Event, requested: Locale): LanguageChoice {
  const found = localeReview(data, entry, requested);
  const fallback = requested !== "zh" && found.status === "pending"
    ? localeReview(data, entry, "zh")
    : null;
  const rendered = found.status === "approved" ? found
    : fallback?.status === "approved" ? fallback
      : null;
  return { requested, found, fallback, rendered };
}

export function captionHistory(data: Program, area: string, display: string) {
  const listed = typed(data, area, "event").filter(row => row.record.display === display);
  const missing = Array.from(data.conflicting.entries()).filter(([key]) => key.startsWith(area + "/event/" + display + "/"));
  const accepted = listed.map(item => ({ revision: item.record.revision, contested: false,
    state: LANGUAGES.map(lang => localeReview(data, item.record, lang)), origin: item.origins }));
  return [...accepted, ...missing.map(([, group]) => ({
    revision: group[0].record.revision, contested: true, state: [],
    origin: origins(group.flatMap(row => row.origins)) }))].sort((a, b) => a.revision - b.revision);
}

export function compareLanguages(data: Program, area: string, first: Locale, second: Locale, limit: number) {
  if (first === second || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new RangeError("select two languages and a valid result cap");
  }
  const records = typed(data, area, "event").toSorted((a, b) => a.record.display.localeCompare(b.record.display, "en")
    || a.record.revision - b.record.revision);
  const available: Array<{ display: string; revision: number; first: Localization; second: Localization }> = [];
  const missing: typeof available = [];
  for (const item of records) {
    const left = localeReview(data, item.record, first);
    const right = localeReview(data, item.record, second);
    const record = { display: item.record.display, revision: item.record.revision, first: left, second: right };
    (left.status === "approved" && right.status === "approved" ? available : missing).push(record);
  }
  return { area, first, second, complete: available.length, incomplete: missing.length,
    available: available.slice(0, limit), missing: missing.slice(0, limit) };
}

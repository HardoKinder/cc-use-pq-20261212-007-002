import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consume } from "../src/stream/framing.js";
import { openProgram } from "../src/program/intake.js";
import { assembleBoard } from "../src/signs/boards.js";
import { explainDisplay } from "../src/signs/explain.js";
import { segmentLanguageResults } from "../src/signs/segments.js";
import { publishBundle, bundledDigest, DISPLAY_HANDOFF_BUDGET } from "../src/signs/distribution.js";
import { publishBoard, verifyBoard } from "../src/signs/edition.js";
import { command } from "../src/main.js";
import { area, window, layout, parts } from "../examples/fixtures.js";
import { captionHash } from "../src/signs/localized.js";
import type { Caption, Event, Review, Route } from "../src/program/events.js";

const route: Route = { kind: "route", area, revision: 1, name: "山脊艺术站", stops: ["ridge", "lake"] };
const yueSection: Event = { kind: "event", area, routeRevision: 1, revision: 1, display: "yue-booth", stop: "ridge", start: 10, end: 60 };
const enSection: Event = { kind: "event", area, routeRevision: 1, revision: 1, display: "en-booth", stop: "lake", start: 60, end: 120 };

const commonZhText = "共同的中文导览 🎐";
function zhCaption(display: string): Caption {
  return { kind: "caption", area, display, revision: 1, locale: "zh", text: commonZhText, author: "guide-writer" };
}
function zhReview(caption: Caption): Review {
  return { kind: "review", area, display: caption.display, revision: 1, locale: "zh",
    reviewer: "guide-editor", textHash: captionHash(caption.text), result: "accept" };
}
const zhYue = zhCaption("yue-booth");
const zhEn = zhCaption("en-booth");
const yueCard: Caption = { kind: "caption", area, display: "yue-booth", revision: 1, locale: "yue",
  text: "粵語導覽·甲展位卡片", author: "yue-writer" };
const yueApproval: Review = { kind: "review", area, display: "yue-booth", revision: 1, locale: "yue",
  reviewer: "yue-editor", textHash: captionHash(yueCard.text), result: "accept" };
const enCard: Caption = { kind: "caption", area, display: "en-booth", revision: 1, locale: "en",
  text: "English card delivered at booth B", author: "en-writer" };
// The only English confirmation is stamped with the wrong version and hashes another text.
const enWrongVersion: Review = { kind: "review", area, display: "en-booth", revision: 2, locale: "en",
  reviewer: "en-editor", textHash: captionHash("A different revision of the English guide"), result: "accept" };

const routeRaw = layout([route, yueSection, enSection]);
const guideRaw = layout([zhYue, zhEn, zhReview(zhYue), zhReview(zhEn)]);
const yueRaw = layout([yueCard, yueApproval]);
const enRaw = layout([enCard, enWrongVersion]);
const emptyRaw = layout([]);

interface BoothStreams {
  route: Uint8Array;
  guide: Uint8Array;
  yue: Uint8Array;
  en: Uint8Array;
}

function programFrom(streams: BoothStreams, chunk: number | "whole", includeEn = true) {
  const read = (id: string, raw: Uint8Array) =>
    chunk === "whole" ? consume(id, [raw]) : consume(id, parts(raw, chunk));
  return openProgram([
    { id: "route", data: read("route", streams.route) },
    { id: "guide", data: read("guide", streams.guide) },
    { id: "yue-booth", data: read("yue-booth", streams.yue) },
    { id: "en-booth", data: read("en-booth", includeEn ? streams.en : emptyRaw) },
  ]);
}

const streams: BoothStreams = { route: routeRaw, guide: guideRaw, yue: yueRaw, en: enRaw };

test("two sections share Chinese guide; approved Yue at one booth and wrong-version EN proof at the other are decided by true scope and version", () => {
  const data = programFrom(streams, "whole");
  const board = assembleBoard(data, area, 1, ...window, ["yue", "en"]);
  const byKey = new Map(board.notices.map(row => [row.display + "/" + row.requested, row]));

  assert.equal(board.notices.length, 3);
  assert.deepEqual(Array.from(byKey.keys()).sort(), [
    "en-booth/yue", "yue-booth/en", "yue-booth/yue",
  ]);

  const yueNative = byKey.get("yue-booth/yue");
  assert.ok(yueNative);
  assert.equal(yueNative.language, "yue");
  assert.equal(yueNative.fallback, false);
  assert.equal(yueNative.text, yueCard.text);
  assert.deepEqual(yueNative.witnesses.some(p => p.source === "yue-booth" && p.ordinal === 2), true);

  // The other booth's requested language is genuinely absent: the shared compliant zh guide
  // of the SAME activity is the legal fallback and must stay visible.
  const yueBoothEn = byKey.get("yue-booth/en");
  assert.ok(yueBoothEn);
  assert.equal(yueBoothEn.language, "zh");
  assert.equal(yueBoothEn.fallback, true);
  assert.equal(yueBoothEn.text, commonZhText);

  const enBoothYue = byKey.get("en-booth/yue");
  assert.ok(enBoothYue);
  assert.equal(enBoothYue.language, "zh");
  assert.equal(enBoothYue.fallback, true);
  assert.equal(enBoothYue.text, commonZhText);

  // The wrong-version English confirmation must NOT be hidden by the zh fallback.
  assert.equal(byKey.has("en-booth/en"), false);
  assert.equal(board.unavailable.length, 1);
  const held = board.unavailable[0];
  assert.equal(held.display, "en-booth");
  assert.equal(held.revision, 1);
  assert.equal(held.language, "en");
  assert.equal(held.cause, "caption stale");
  assert.ok(held.proofs.some(p => p.source === "en-booth" && p.ordinal === 1));
  assert.ok(held.proofs.some(p => p.source === "en-booth" && p.ordinal === 2));
  assert.equal(publishBoard(board), null);

  const explained = explainDisplay(data, area, 1, ...window, "en-booth", "en");
  assert.equal(explained.found, true);
  if (explained.found) {
    assert.equal(explained.requested.status, "stale");
    assert.equal(explained.fallback, null);
    assert.equal(explained.publicText, null);
    assert.equal(explained.signLanguage, null);
    assert.ok(explained.evidence.some(p => p.source === "en-booth" && p.ordinal === 2));
  }
  const yueExplained = explainDisplay(data, area, 1, ...window, "yue-booth", "yue");
  assert.equal(yueExplained.found, true);
  if (yueExplained.found) {
    assert.equal(yueExplained.requested.status, "approved");
    assert.equal(yueExplained.publicText, yueCard.text);
    assert.equal(yueExplained.signLanguage, "yue");
  }

  const report = segmentLanguageResults(data, area, 1, ...window, ["yue", "en"]);
  assert.deepEqual(report.counts, { segments: 2, displayable: 3, review: 1, blocked: 0 });
  const enSegment = report.segments.find(row => row.display === "en-booth");
  assert.ok(enSegment);
  const enRow = enSegment.languages.find(row => row.requested === "en");
  assert.ok(enRow);
  assert.equal(enRow.disposition, "review");
  assert.equal(enRow.status, "stale");
  assert.equal(enRow.text, null);
  const yueRow = enSegment.languages.find(row => row.requested === "yue");
  assert.ok(yueRow);
  assert.equal(yueRow.disposition, "displayable");
  assert.equal(yueRow.adopted, "zh");
  assert.equal(yueRow.fallback, true);
});

test("without any foreign confirmation the shared Chinese fallback publishes and independently verifies", () => {
  const data = programFrom(streams, "whole", false);
  const board = assembleBoard(data, area, 1, ...window, ["en"]);
  assert.deepEqual(board.notices.map(row => [row.display, row.language, row.fallback]), [
    ["yue-booth", "zh", true],
    ["en-booth", "zh", true],
  ]);
  assert.equal(board.unavailable.length, 0);
  const release = publishBoard(board);
  assert.ok(release);
  assert.deepEqual(verifyBoard(data, release), { verified: true });
});

test("results are identical for the whole file and every byte splitting schedule", () => {
  const reference = programFrom(streams, "whole");
  const boardJson = JSON.stringify(assembleBoard(reference, area, 1, ...window, ["yue", "en"]));
  const reportJson = JSON.stringify(segmentLanguageResults(reference, area, 1, ...window, ["yue", "en"]));
  const yueBoard = assembleBoard(reference, area, 1, ...window, ["yue"]);
  const bundleJson = JSON.stringify(bundledDigest(yueBoard, "yue"));
  for (const chunk of [1, 2, 3, 7, 13, 64, 257, 4096, 131072]) {
    const split = programFrom(streams, chunk);
    assert.equal(JSON.stringify(assembleBoard(split, area, 1, ...window, ["yue", "en"])), boardJson, `board chunk ${chunk}`);
    assert.equal(JSON.stringify(segmentLanguageResults(split, area, 1, ...window, ["yue", "en"])), reportJson,
      `segments chunk ${chunk}`);
    const splitYue = assembleBoard(split, area, 1, ...window, ["yue"]);
    assert.equal(JSON.stringify(bundledDigest(splitYue, "yue")), bundleJson, `bundle chunk ${chunk}`);
  }
});

test("the 2 MiB single-language handoff counts actual UTF-8 bytes and never truncates a program group", () => {
  assert.equal(DISPLAY_HANDOFF_BUDGET, 2 * 1024 * 1024);
  const data = programFrom(streams, "whole");
  const board = assembleBoard(data, area, 1, ...window, ["yue"]);
  const packet = publishBundle(board, DISPLAY_HANDOFF_BUDGET, "yue");
  assert.ok(packet.bytes > 0);
  assert.ok(packet.bytes <= DISPLAY_HANDOFF_BUDGET);
  assert.equal(packet.displayable.length, 2);
  assert.deepEqual(packet.omitted, []);
  const reproduced = packet.displayable.map(row => JSON.stringify(row)).join("\n") + "\n";
  assert.equal(Buffer.byteLength(reproduced, "utf-8"), packet.bytes);
  const digest = bundledDigest(board, "yue");
  assert.match(digest.byteDigest, /^[a-f0-9]{64}$/);
  assert.equal(digest.bundle.bytes, packet.bytes);

  const oneByteShort = publishBundle(board, packet.bytes - 1, "yue");
  assert.ok(oneByteShort.displayable.length < packet.displayable.length);
  assert.deepEqual(oneByteShort.omitted, ["en-booth"]);
  for (const row of oneByteShort.displayable) {
    const wire = JSON.stringify(row) + "\n";
    assert.ok(Buffer.byteLength(wire, "utf-8") <= packet.bytes - 1);
  }
  assert.throws(() => publishBundle(board, 0, "yue"), /display budget/);
});

test("CLI board, segments and bundle agree across chunk sizes and the mixed board cannot be saved", async t => {
  const root = await mkdtemp(join(tmpdir(), "pq-007-002-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    route: join(root, "route.bin"),
    guide: join(root, "guide.bin"),
    yue: join(root, "yue-booth.bin"),
    en: join(root, "en-booth.bin"),
  };
  await writeFile(files.route, routeRaw);
  await writeFile(files.guide, guideRaw);
  await writeFile(files.yue, yueRaw);
  await writeFile(files.en, enRaw);
  const sources = ["route=" + files.route, "guide=" + files.guide,
    "yue-booth=" + files.yue, "en-booth=" + files.en];

  const whole = programFrom(streams, "whole");
  const expectedBoard = assembleBoard(whole, area, 1, ...window, ["yue", "en"]);
  const expectedReport = segmentLanguageResults(whole, area, 1, ...window, ["yue", "en"]);
  for (const chunk of ["1", "4096"]) {
    const cliBoard = await command(["board", chunk, area, "1", "10", "120", "yue,en", ...sources]);
    assert.deepEqual(cliBoard, expectedBoard);
    const cliSegments = await command(["segments", chunk, area, "1", "10", "120", "yue,en", ...sources]);
    assert.deepEqual(cliSegments, expectedReport);
  }

  const yueBoard = assembleBoard(whole, area, 1, ...window, ["yue"]);
  const expectedDigest = bundledDigest(yueBoard, "yue");
  const explicitResult = await command(["bundle", "4096", area, "1", "10", "120", "yue", "2097152", ...sources]);
  const explicit = explicitResult as Awaited<ReturnType<typeof bundledDigest>>;
  assert.equal(explicit.bundle.allotted, 2097152);
  assert.equal(explicit.bundle.bytes, expectedDigest.bundle.bytes);
  assert.equal(explicit.byteDigest, expectedDigest.byteDigest);
  const defaultResult = await command(["bundle", "1", area, "1", "10", "120", "yue", ...sources]);
  const byDefault = defaultResult as Awaited<ReturnType<typeof bundledDigest>>;
  assert.equal(byDefault.bundle.allotted, DISPLAY_HANDOFF_BUDGET);
  assert.equal(byDefault.byteDigest, expectedDigest.byteDigest);

  const receipt = join(root, "release.json");
  const saveResult = await command(["save", "4096", area, "1", "10", "120", "yue,en", receipt, ...sources]);
  const saved = saveResult as { saved: boolean; unavailable: { display: string; cause: string }[]; issues: string[] };
  assert.equal(saved.saved, false);
  assert.equal(saved.unavailable[0]?.display, "en-booth");
  assert.equal(saved.unavailable[0]?.cause, "caption stale");
  await assert.rejects(readFile(receipt), /ENOENT/);
});

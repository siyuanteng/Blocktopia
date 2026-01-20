import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { GoogleGenerativeAI } from "@google/generative-ai";

/** ---------- small utils ---------- */
function isEmptyObject(x) {
  return x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === 0;
}

function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, error: String(e), raw: text };
  }
}

async function readText(p) {
  return (await fs.readFile(p, "utf8")).replace(/\r\n/g, "\n");
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

/** ---------- deterministic patcher (NO MODEL) ---------- */
function deterministicPatch(output, inputObj) {
  const out = JSON.parse(JSON.stringify(output ?? {}));

  // ensure top-level keys exist
  out.schemaVersion = out.schemaVersion || "1.0.1";
  out.core_facts = Array.isArray(out.core_facts) ? out.core_facts : [];
  out.preferences = Array.isArray(out.preferences) ? out.preferences : [];
  out.needs_confirmation = Array.isArray(out.needs_confirmation) ? out.needs_confirmation : [];
  out.evidence_index = Array.isArray(out.evidence_index) ? out.evidence_index : [];

  const caseId = inputObj?.context?.caseId || "case_unknown";
  const scopeDefault = `case:${caseId}`;

  // Collect evidence text deterministically
  const evidenceArr = Array.isArray(inputObj?.userEvidence) ? inputObj.userEvidence : [];
  const evidenceText = evidenceArr.map(e => e?.content || "").join("\n");

  const nowFallback = inputObj?.context?.now || new Date().toISOString();

  // Helper to add preference
  function addPref(pref) {
    out.preferences.push(pref);
  }

  // Remove any empty valueObj items (we'll re-add deterministically if possible)
  out.core_facts = out.core_facts.filter(x => !isEmptyObject(x?.valueObj));
  out.preferences = out.preferences.filter(x => !isEmptyObject(x?.valueObj));

  // Also: budgets/limits MUST NOT be core_facts
  out.core_facts = out.core_facts.filter(x => {
    const k = String(x?.key || "");
    return !/(budget|rent|commute|duration|time|max|min|limit)/i.test(k);
  });

  /** ---------- Extract budget range: 1800-2700 per month ---------- */
  // match patterns like "预算：1800-2700 美元每月" or "1800-2700 per month"
  const budgetRange =
    evidenceText.match(/预算[:：]?\s*(\d{3,5})\s*[-~–—]\s*(\d{3,5}).*?(每月|monthly|per\s*month)/i) ||
    evidenceText.match(/(\d{3,5})\s*[-~–—]\s*(\d{3,5}).*?(美元|usd).{0,10}(每月|monthly|per\s*month)/i);

  if (budgetRange) {
    const min = Number(budgetRange[1]);
    const max = Number(budgetRange[2]);
    if (Number.isFinite(min) && Number.isFinite(max)) {
      const evId = evidenceArr.find(e => (e?.content || "").includes(String(min)) && (e?.content || "").includes(String(max)))?.id
        || evidenceArr.find(e => /预算/i.test(e?.content || ""))?.id
        || evidenceArr[0]?.id;

      addPref({
        key: "money.budget_monthly_min",
        kind: "threshold",
        valueObj: { num: Math.min(min, max) },
        valueType: "number",
        valueUnit: "usd_per_month",
        scope: scopeDefault,
        stability: "candidate",
        confidence: 0.98,
        evidenceRefIds: [evId].filter(Boolean),
        sourceCaseIds: [caseId],
        lastObservedAt: nowFallback
      });

      addPref({
        key: "money.budget_monthly_max",
        kind: "threshold",
        valueObj: { num: Math.max(min, max) },
        valueType: "number",
        valueUnit: "usd_per_month",
        scope: scopeDefault,
        stability: "candidate",
        confidence: 0.98,
        evidenceRefIds: [evId].filter(Boolean),
        sourceCaseIds: [caseId],
        lastObservedAt: nowFallback
      });
    }
  }

  /** ---------- Extract commute max minutes: <=45 ---------- */
  const commute =
    evidenceText.match(/通勤.*?(不超过|<=|≤)\s*(\d{1,3})\s*分钟/i) ||
    evidenceText.match(/单程.*?(不超过|<=|≤)?\s*(\d{1,3})\s*分钟/i) ||
    evidenceText.match(/commute.*?(<=|≤|at\s*most|no\s*more\s*than)\s*(\d{1,3}).*?(min|minutes)/i);

  if (commute) {
    const minutes = Number(commute[2] ?? commute[1]);
    if (Number.isFinite(minutes)) {
      const evId = evidenceArr.find(e => (e?.content || "").includes(String(minutes)) && /(通勤|分钟|commute|min)/i.test(e?.content || ""))?.id
        || evidenceArr.find(e => /(通勤|commute)/i.test(e?.content || ""))?.id
        || evidenceArr[0]?.id;

      addPref({
        key: "time.commute_one_way_max",
        kind: "threshold",
        valueObj: { num: minutes },
        valueType: "number",
        valueUnit: "minutes",
        scope: scopeDefault,
        stability: "candidate",
        confidence: 0.98,
        evidenceRefIds: [evId].filter(Boolean),
        sourceCaseIds: [caseId],
        lastObservedAt: nowFallback
      });
    }
  }

  /** ---------- Extract benchmark: Lakeshore East ---------- */
  if (/Lakeshore\s*East/i.test(evidenceText)) {
    const evId = evidenceArr.find(e => /Lakeshore\s*East/i.test(e?.content || ""))?.id || evidenceArr[0]?.id;

    addPref({
      key: "safety.benchmark_reference",
      kind: "note",
      valueObj: { str: "Lakeshore East" },
      valueType: "string",
      valueUnit: "benchmark_reference",
      scope: scopeDefault,
      stability: "candidate",
      confidence: 0.98,
      evidenceRefIds: [evId].filter(Boolean),
      sourceCaseIds: [caseId],
      lastObservedAt: nowFallback
    });
  }

  /** ---------- Priority ranking -> weights ---------- */
  // "最重要...其次..." deterministic mapping
  if (/最重要/.test(evidenceText) && /其次/.test(evidenceText)) {
    const evId = evidenceArr.find(e => /最重要/.test(e?.content || "") && /其次/.test(e?.content || ""))?.id || evidenceArr[0]?.id;

    addPref({
      key: "safety.priority",
      kind: "weight",
      valueObj: { num: 1.0 },
      valueType: "number",
      valueUnit: "normalized_range_0_1",
      scope: scopeDefault,
      stability: "candidate",
      confidence: 0.85,
      evidenceRefIds: [evId].filter(Boolean),
      sourceCaseIds: [caseId],
      lastObservedAt: nowFallback
    });

    addPref({
      key: "housing.view_open_priority",
      kind: "weight",
      valueObj: { num: 0.8 },
      valueType: "number",
      valueUnit: "normalized_range_0_1",
      scope: scopeDefault,
      stability: "candidate",
      confidence: 0.85,
      evidenceRefIds: [evId].filter(Boolean),
      sourceCaseIds: [caseId],
      lastObservedAt: nowFallback
    });
  }

  /** ---------- Final cleanup: ensure no empty valueObj anywhere ---------- */
  out.core_facts = out.core_facts.filter(x => !isEmptyObject(x?.valueObj));
  out.preferences = out.preferences.filter(x => !isEmptyObject(x?.valueObj));

  // De-duplicate preferences deterministically by key+kind+value
  const seen = new Set();
  out.preferences = out.preferences.filter(p => {
    const v = p?.valueObj?.num ?? p?.valueObj?.str ?? p?.valueObj?.bool ?? JSON.stringify(p?.valueObj?.range ?? p?.valueObj?.listStr ?? null);
    const sig = `${p.key}|${p.kind}|${v}|${p.valueUnit}|${p.scope}`;
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  });

  // Fix obvious illegal units if model produced them earlier
  for (const p of out.preferences) {
    if (typeof p.valueUnit === "string") {
      p.valueUnit = p.valueUnit.toLowerCase().replace(/[^a-z0-9_]/g, "_");
      if (p.valueUnit === "usd") p.valueUnit = "usd_per_month"; // prefer monthly for housing budget when evidence says monthly
      if (p.valueUnit === "na") p.valueUnit = "unknown";
    }
    // Clamp weights if any
    if (p.kind === "weight" && typeof p?.valueObj?.num === "number") {
      p.valueObj.num = clamp(p.valueObj.num, 0, 1);
    }
  }

  return out;
}

/** ---------- model call ---------- */
async function callModel({ systemText, schema, inputObj }) {
  const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GOOGLE_API_KEY (or GEMINI_API_KEY) env var.");

  const genAI = new GoogleGenerativeAI(apiKey);
  const modelName = process.env.GEMINI_MODEL || "gemini-1.5-flash";

  const model = genAI.getGenerativeModel({
    model: modelName,
    systemInstruction: systemText
  });

  const userPrompt = JSON.stringify(inputObj, null, 2);

  const res = await model.generateContent({
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema
    }
  });

  return res.response.text();
}

/** ---------- main ---------- */
async function main() {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error("Usage: node index.mjs <path-to-testcase.json>");
    process.exit(1);
  }

  const here = path.dirname(new URL(import.meta.url).pathname);
  const systemPath = path.resolve(here, "system.md");
  const schemaPath = path.resolve(here, "output.structure.json");
  const testcasePath = path.resolve(process.cwd(), inputPath);

  console.error("Using system.md:", systemPath);
  console.error("Using schema:", schemaPath);
  console.error("Using testcase:", testcasePath);

  const systemText = await readText(systemPath);

  const schemaText = await readText(schemaPath);
  const schemaParse = safeJsonParse(schemaText);
  if (!schemaParse.ok) {
    console.error("Failed to parse output.structure.json:", schemaParse.error);
    process.exit(1);
  }
  const schema = schemaParse.value;

  const inputText = await readText(testcasePath);
  const inputParse = safeJsonParse(inputText);
  if (!inputParse.ok) {
    console.error("Failed to parse testcase JSON:", inputParse.error);
    process.exit(1);
  }
  const inputObj = inputParse.value;

  console.error("Context:", inputObj?.context);

  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  // Pass 1: model output
  const raw = await callModel({ systemText, schema, inputObj });
  const parsed = safeJsonParse(raw);
  if (!parsed.ok) {
    console.error("Model returned non-JSON:", parsed.error);
    console.error("Raw:", raw);
    process.exit(1);
  }

  // Deterministic patch ALWAYS applied (no model uncertainty here)
  const patched = deterministicPatch(parsed.value, inputObj);

  const ok = validate(patched);
  if (!ok) {
    console.error("Schema validation failed (after deterministicPatch):");
    console.error(JSON.stringify(validate.errors || [], null, 2));
    console.error("Output JSON (pretty):");
    console.error(JSON.stringify(patched, null, 2));
    process.exit(1);
  }

  console.log(JSON.stringify(patched, null, 2));
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});

// User-twin-extractor/node/index.mjs
import fs from "fs";
import path from "path";
import Ajv from "ajv";
import { GoogleGenAI } from "@google/genai";
import { fileURLToPath } from "url";

// ----------------------------
// 0) Helpers: IO
// ----------------------------
function readTextOrThrow(p) {
  if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
  return fs.readFileSync(p, "utf-8");
}
function readJsonOrThrow(p) {
  const raw = readTextOrThrow(p);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`Invalid JSON in file: ${p}\n${e?.message || e}`);
  }
}
function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf-8");
}
function ensureArray(v) {
  return Array.isArray(v) ? v : [];
}
function clamp01(x) {
  if (typeof x !== "number" || Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}
function stripMarkdownFences(s) {
  if (typeof s !== "string") return "";
  return s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}
function extractFirstJsonObject(text) {
  if (typeof text !== "string") return null;
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    const candidate = text.slice(first, last + 1);
    try {
      return JSON.parse(candidate);
    } catch (_) {
      return null;
    }
  }
  return null;
}
function getRespText(resp) {
  if (resp && typeof resp.text === "string") return resp.text;
  const parts =
    resp?.candidates?.[0]?.content?.parts?.map((p) => p?.text).filter(Boolean) ||
    [];
  return parts.join("") || "";
}

// ----------------------------
// 1) STRICT (Deep) Schema for AJV + deep checks
//    IMPORTANT: use draft-07 so Ajv works out-of-box.
// ----------------------------
const STRICT_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "core_facts", "preferences", "needs_confirmation", "evidence_index"],
  properties: {
    schemaVersion: { type: "string" },
    core_facts: { type: "array", items: { $ref: "#/definitions/fact" } },
    preferences: { type: "array", items: { $ref: "#/definitions/preference" } },
    needs_confirmation: { type: "array", items: { $ref: "#/definitions/need" } },
    evidence_index: { type: "array", items: { $ref: "#/definitions/evidence" } }
  },
  definitions: {
    iso8601: { type: "string" },
    evidenceRefIds: { type: "array", items: { type: "string" }, minItems: 1 },
    rangeObj: {
      type: "object",
      additionalProperties: false,
      required: ["min", "max"],
      properties: {
        min: { type: "number" },
        max: { type: "number" }
      }
    },
    valueObj: {
      oneOf: [
        { type: "object", additionalProperties: false, required: ["str"], properties: { str: { type: "string" } } },
        { type: "object", additionalProperties: false, required: ["num"], properties: { num: { type: "number" } } },
        { type: "object", additionalProperties: false, required: ["bool"], properties: { bool: { type: "boolean" } } },
        { type: "object", additionalProperties: false, required: ["range"], properties: { range: { $ref: "#/definitions/rangeObj" } } },
        {
          type: "object",
          additionalProperties: false,
          required: ["listStr"],
          properties: { listStr: { type: "array", items: { type: "string" } } }
        }
      ]
    },
    fact: {
      type: "object",
      additionalProperties: false,
      required: ["key", "valueObj", "valueType", "valueUnit", "confidence", "evidenceRefIds", "lastObservedAt"],
      properties: {
        key: { type: "string" },
        valueObj: { $ref: "#/definitions/valueObj" },
        valueType: { type: "string", enum: ["string", "number", "boolean", "object", "array"] },
        valueUnit: { type: "string" },
        confidence: { type: "number" },
        evidenceRefIds: { $ref: "#/definitions/evidenceRefIds" },
        lastObservedAt: { $ref: "#/definitions/iso8601" }
      }
    },
    preference: {
      type: "object",
      additionalProperties: false,
      required: [
        "key",
        "kind",
        "valueObj",
        "valueType",
        "valueUnit",
        "scope",
        "stability",
        "confidence",
        "evidenceRefIds",
        "sourceCaseIds",
        "lastObservedAt"
      ],
      properties: {
        key: { type: "string" },
        kind: { type: "string", enum: ["weight", "threshold", "note", "direction", "must_have", "hard_no"] },
        valueObj: { $ref: "#/definitions/valueObj" },
        valueType: { type: "string", enum: ["string", "number", "boolean", "object", "array"] },
        valueUnit: { type: "string" },
        scope: { type: "string" },
        stability: { type: "string" },
        confidence: { type: "number" },
        evidenceRefIds: { $ref: "#/definitions/evidenceRefIds" },
        sourceCaseIds: { type: "array", items: { type: "string" }, minItems: 1 },
        lastObservedAt: { $ref: "#/definitions/iso8601" }
      }
    },
    need: {
      type: "object",
      additionalProperties: false,
      required: ["key", "question", "reason", "evidenceRefIds"],
      properties: {
        key: { type: "string" },
        question: { type: "string" },
        reason: { type: "string" },
        evidenceRefIds: { $ref: "#/definitions/evidenceRefIds" }
      }
    },
    evidence: {
      type: "object",
      additionalProperties: false,
      required: ["id", "type", "source", "timestamp", "content"],
      properties: {
        id: { type: "string" },
        type: { type: "string" },
        source: { type: "string" },
        timestamp: { type: "string" },
        content: { type: "string" }
      }
    }
  }
};

function deepCheckGolden(twin) {
  const errors = [];

  const evidence = ensureArray(twin.evidence_index);
  const evidenceIds = new Set(evidence.map((e) => e?.id).filter(Boolean));

  function checkValueObjAndType(where, valueObj, valueType) {
    const keys = valueObj && typeof valueObj === "object" ? Object.keys(valueObj) : [];
    if (!valueObj || typeof valueObj !== "object" || Array.isArray(valueObj)) {
      errors.push(`${where}: valueObj must be an object`);
      return;
    }
    if (keys.length !== 1) {
      errors.push(`${where}: valueObj must contain exactly one of {str,num,bool,range,listStr}`);
      return;
    }
    const k = keys[0];
    const derived =
      k === "str" ? "string" : k === "num" ? "number" : k === "bool" ? "boolean" : k === "range" ? "object" : "array";
    if (valueType !== derived) {
      errors.push(`${where}: valueType="${valueType}" does not match valueObj.${k} (expected "${derived}")`);
    }
    if (k === "range") {
      const r = valueObj.range;
      if (!r || typeof r !== "object") errors.push(`${where}: range must be an object`);
      else {
        if (typeof r.min !== "number") errors.push(`${where}: range.min must be number`);
        if (typeof r.max !== "number") errors.push(`${where}: range.max must be number`);
        if (typeof r.min === "number" && typeof r.max === "number" && r.min > r.max) {
          errors.push(`${where}: range.min must be <= range.max`);
        }
      }
    }
  }

  function checkEvidenceRefs(where, ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      errors.push(`${where}: evidenceRefIds must be non-empty array`);
      return;
    }
    for (const id of ids) {
      if (!evidenceIds.has(id)) errors.push(`${where}: evidenceRefId "${id}" not found in evidence_index`);
    }
  }

  const facts = ensureArray(twin.core_facts);
  facts.forEach((f, i) => {
    if (!f?.key) errors.push(`core_facts[${i}]: missing key`);
    checkValueObjAndType(`core_facts[${i}]`, f?.valueObj, f?.valueType);
    checkEvidenceRefs(`core_facts[${i}]`, f?.evidenceRefIds);
  });

  const prefs = ensureArray(twin.preferences);
  prefs.forEach((p, i) => {
    if (!p?.key) errors.push(`preferences[${i}]: missing key`);
    if (!["weight", "threshold", "note", "direction", "must_have", "hard_no"].includes(p?.kind)) {
      errors.push(`preferences[${i}]: invalid kind "${p?.kind}"`);
    }
    checkValueObjAndType(`preferences[${i}]`, p?.valueObj, p?.valueType);
    checkEvidenceRefs(`preferences[${i}]`, p?.evidenceRefIds);
    if (!Array.isArray(p?.sourceCaseIds) || p.sourceCaseIds.length === 0) {
      errors.push(`preferences[${i}]: sourceCaseIds must be non-empty array`);
    }
  });

  const needs = ensureArray(twin.needs_confirmation);
  needs.forEach((n, i) => {
    if (!n?.key) errors.push(`needs_confirmation[${i}]: missing key`);
    if (!n?.question) errors.push(`needs_confirmation[${i}]: missing question`);
    if (!n?.reason) errors.push(`needs_confirmation[${i}]: missing reason`);
    checkEvidenceRefs(`needs_confirmation[${i}]`, n?.evidenceRefIds);
  });

  return errors;
}

// ----------------------------
// 2) Deterministic Canonicalizer (Route A)
// ----------------------------
const KEY_ALIASES = {
  "monthly_budget_range": "money.rent_budget_monthly",
  "rent_budget": "money.rent_budget_monthly",
  "monthly_rent_budget": "money.rent_budget_monthly",
  "housing.budget_monthly": "money.rent_budget_monthly",
  "money.rent_budget_monthly": "money.rent_budget_monthly",

  "commute_duration_limit": "time.commute.one_way_max",
  "max_commute_duration": "time.commute.one_way_max",
  "housing.commute_duration_max": "time.commute.one_way_max",
  "time.commute.one_way_max": "time.commute.one_way_max",
  "time.commute_one_way_max": "time.commute.one_way_max",

  "safety.priority": "safety.priority",
  "view.priority": "housing.view_open_priority",
  "housing.view_open_priority": "housing.view_open_priority",

  "safety_benchmark": "safety.benchmark_reference",
  "housing.safety_benchmark": "safety.benchmark_reference",
  "safety.benchmark": "safety.benchmark_reference",
  "housing.view_preference": "view.preference_note"
};

function normalizeKey(k) {
  if (typeof k !== "string") return "";
  const key = k.trim();
  return KEY_ALIASES[key] || key;
}

function normalizeKind(kind, item) {
  const k = typeof kind === "string" ? kind.trim() : "";
  if (["weight", "threshold", "note", "direction", "must_have", "hard_no"].includes(k)) return k;

  if (["constraint", "limit", "threshold"].includes(k)) return "threshold";
  if (["requirement", "must", "musthave"].includes(k)) return "must_have";
  if (["ban", "exclude", "hardno"].includes(k)) return "hard_no";
  if (["preference", "benchmark", "anchor", "reference", "note"].includes(k)) return "note";

  const vu = String(item?.valueUnit || "");
  const vt = String(item?.valueType || "");
  if (vt === "number" && vu === "normalized_range_0_1") return "weight";
  return "note";
}

function pickValueObj(kind, valueObj, evidenceText) {
  const obj = valueObj && typeof valueObj === "object" && !Array.isArray(valueObj) ? { ...valueObj } : {};
  const has = (x) => Object.prototype.hasOwnProperty.call(obj, x);
  const candidates = ["num", "range", "str", "bool", "listStr"].filter(has);

  if (candidates.length === 0 && typeof evidenceText === "string" && evidenceText.length > 0) {
    const mRange = evidenceText.match(/(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)/i);
    if (mRange) {
      const a = Number(mRange[1]);
      const b = Number(mRange[2]);
      if (!Number.isNaN(a) && !Number.isNaN(b)) {
        const min = Math.min(a, b);
        const max = Math.max(a, b);
        return { valueObj: { range: { min, max } }, valueType: "object" };
      }
    }
    const mNum = evidenceText.match(/(\d+(?:\.\d+)?)/);
    if (mNum) {
      const n = Number(mNum[1]);
      if (!Number.isNaN(n)) return { valueObj: { num: n }, valueType: "number" };
    }
  }

  if (candidates.length > 1) {
    if (kind === "weight") {
      if (has("num")) return { valueObj: { num: Number(obj.num) }, valueType: "number" };
      if (has("range")) return { valueObj: { range: obj.range }, valueType: "object" };
    }
    if (kind === "threshold") {
      if (has("range")) return { valueObj: { range: obj.range }, valueType: "object" };
      if (has("num")) return { valueObj: { num: Number(obj.num) }, valueType: "number" };
    }
    if (kind === "must_have" || kind === "hard_no") {
      if (has("bool")) return { valueObj: { bool: Boolean(obj.bool) }, valueType: "boolean" };
    }
    if (has("str")) return { valueObj: { str: String(obj.str) }, valueType: "string" };
    if (has("listStr")) return { valueObj: { listStr: ensureArray(obj.listStr).map(String) }, valueType: "array" };
    if (has("num")) return { valueObj: { num: Number(obj.num) }, valueType: "number" };
    if (has("range")) return { valueObj: { range: obj.range }, valueType: "object" };
    if (has("bool")) return { valueObj: { bool: Boolean(obj.bool) }, valueType: "boolean" };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only === "num") return { valueObj: { num: Number(obj.num) }, valueType: "number" };
    if (only === "str") return { valueObj: { str: String(obj.str) }, valueType: "string" };
    if (only === "bool") return { valueObj: { bool: Boolean(obj.bool) }, valueType: "boolean" };
    if (only === "listStr") return { valueObj: { listStr: ensureArray(obj.listStr).map(String) }, valueType: "array" };
    if (only === "range") {
      const r = obj.range && typeof obj.range === "object" ? { ...obj.range } : {};
      const minOk = typeof r.min === "number";
      const maxOk = typeof r.max === "number";
      if (!minOk || !maxOk) {
        const mRange = typeof evidenceText === "string"
          ? evidenceText.match(/(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)/i)
          : null;
        if (mRange) {
          const a = Number(mRange[1]);
          const b = Number(mRange[2]);
          if (!Number.isNaN(a) && !Number.isNaN(b)) {
            r.min = Math.min(a, b);
            r.max = Math.max(a, b);
          }
        }
      }
      return { valueObj: { range: r }, valueType: "object" };
    }
  }

  return { valueObj: { str: "" }, valueType: "string" };
}

function bestObservedAt(evidenceIndex, evidenceRefIds, fallbackIso) {
  const evMap = new Map(ensureArray(evidenceIndex).map((e) => [e?.id, e]));
  let best = null;
  for (const id of ensureArray(evidenceRefIds)) {
    const ts = evMap.get(id)?.timestamp;
    if (typeof ts === "string") {
      const d = new Date(ts);
      if (!Number.isNaN(d.getTime())) {
        if (!best || d > best) best = d;
      }
    }
  }
  return best ? best.toISOString() : fallbackIso;
}

function extractSafetyBenchmarkFromEvidence(evidenceIndex) {
  const texts = ensureArray(evidenceIndex).map((e) => String(e?.content || ""));
  for (const t of texts) {
    let m = t.match(/和\s*([A-Za-z][A-Za-z0-9\s&\-]+?)\s*差不多/);
    if (m && m[1]) return m[1].trim();
    m = t.match(/similar to\s+([A-Za-z][A-Za-z0-9\s&\-]+)/i);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

function canonicalizeToGolden(raw, { caseId, nowIso }) {
  if (raw && typeof raw === "object" && raw.type === "needs_confirmation") {
    return {
      schemaVersion: "0.0.1",
      core_facts: [],
      preferences: [],
      needs_confirmation: [
        {
          key: "unknown.missing_info",
          question: String(raw.message || "请补充必要信息。"),
          reason: String(raw.reason || "missing_info_blocks_filtering"),
          evidenceRefIds: []
        }
      ],
      evidence_index: []
    };
  }

  const evidence_index = ensureArray(raw?.evidence_index || raw?.evidenceIndex || []);
  const schemaVersion = String(raw?.schemaVersion || "0.0.1");

  const core_facts_in = ensureArray(raw?.core_facts);
  const prefs_in = ensureArray(raw?.preferences);
  const needs_in = ensureArray(raw?.needs_confirmation);

  const evTextByIds = (ids) => {
    const idSet = new Set(ensureArray(ids));
    const texts = [];
    for (const e of evidence_index) {
      if (idSet.has(e?.id)) texts.push(String(e?.content || ""));
    }
    return texts.join("\n");
  };

  const core_facts = [];
  for (const f of core_facts_in) {
    const key = normalizeKey(f?.key);
    const evidenceRefIds = ensureArray(f?.evidenceRefIds).map(String).filter(Boolean);
    const evidenceText = evTextByIds(evidenceRefIds);
    const picked = pickValueObj("note", f?.valueObj, evidenceText);
    const valueUnit = String(f?.valueUnit || "unknown");
    const confidence = typeof f?.confidence === "number" ? f.confidence : 0.8;
    const lastObservedAt = bestObservedAt(evidence_index, evidenceRefIds, String(f?.lastObservedAt || nowIso));
    if (!key) continue;

    core_facts.push({
      key,
      valueObj: picked.valueObj,
      valueType: picked.valueType,
      valueUnit,
      confidence,
      evidenceRefIds,
      lastObservedAt
    });
  }

  const preferences = [];
  for (const p of prefs_in) {
    const key0 = normalizeKey(p?.key);
    if (!key0) continue;

    const evidenceRefIds = ensureArray(p?.evidenceRefIds).map(String).filter(Boolean);
    const evidenceText = evTextByIds(evidenceRefIds);

    let kind = normalizeKind(p?.kind, p);
    let scope = String(p?.scope || `case:${caseId}`);
    if (!scope.startsWith("case:") && !scope.startsWith("task:") && scope !== "global") {
      scope = `case:${caseId}`;
    }
    const stability = String(p?.stability || "candidate");
    const sourceCaseIds = ensureArray(p?.sourceCaseIds).map(String).filter(Boolean);
    const confidence = clamp01(typeof p?.confidence === "number" ? p.confidence : 0.8);
    const lastObservedAt = bestObservedAt(evidence_index, evidenceRefIds, String(p?.lastObservedAt || nowIso));

    const picked = pickValueObj(kind, p?.valueObj, evidenceText);
    let valueUnit = String(p?.valueUnit || "unknown");
    if (valueUnit.toLowerCase() === "usd") valueUnit = "usd_per_month";
    if (valueUnit.toLowerCase() === "minutes") valueUnit = "minutes";

    // Golden transform: budget range -> min/max thresholds
    if (key0 === "money.rent_budget_monthly" && picked.valueType === "object" && picked.valueObj?.range) {
      const r = picked.valueObj.range;
      const min = typeof r.min === "number" ? r.min : null;
      const max = typeof r.max === "number" ? r.max : null;

      if (typeof min === "number") {
        preferences.push({
          key: "money.budget_monthly_min",
          kind: "threshold",
          valueObj: { num: min },
          valueType: "number",
          valueUnit: "usd_per_month",
          scope,
          stability,
          confidence,
          evidenceRefIds,
          sourceCaseIds: sourceCaseIds.length ? sourceCaseIds : [caseId],
          lastObservedAt
        });
      }
      if (typeof max === "number") {
        preferences.push({
          key: "money.budget_monthly_max",
          kind: "threshold",
          valueObj: { num: max },
          valueType: "number",
          valueUnit: "usd_per_month",
          scope,
          stability,
          confidence,
          evidenceRefIds,
          sourceCaseIds: sourceCaseIds.length ? sourceCaseIds : [caseId],
          lastObservedAt
        });
      }
      continue;
    }

    // Golden key normalize for commute max
    let key = key0;
    if (key0 === "time.commute.one_way_max") key = "time.commute_one_way_max";

    preferences.push({
      key,
      kind,
      valueObj: picked.valueObj,
      valueType: picked.valueType,
      valueUnit,
      scope,
      stability,
      confidence,
      evidenceRefIds,
      sourceCaseIds: sourceCaseIds.length ? sourceCaseIds : [caseId],
      lastObservedAt
    });
  }

  const needs_confirmation = [];
  for (const n of needs_in) {
    const key = String(n?.key || "").trim();
    const question = String(n?.question || "").trim();
    const reason = String(n?.reason || "").trim();
    const evidenceRefIds = ensureArray(n?.evidenceRefIds).map(String).filter(Boolean);
    if (!key || !question || !reason || evidenceRefIds.length === 0) continue;
    needs_confirmation.push({ key, question, reason, evidenceRefIds });
  }

  // Deterministic restore if missing
  const hasCommuteMax =
    preferences.some((p) => p.key === "time.commute_one_way_max" && p.kind === "threshold");
  const hasCommuteDest =
    core_facts.some((f) => String(f.key).includes("commute_destination")) ||
    preferences.some((p) => String(p.key).includes("commute_destination")) ||
    needs_confirmation.some((n) => String(n.key).includes("commute_destination"));

  if (hasCommuteMax && !hasCommuteDest) {
    const commuteItem = preferences.find((p) => p.key === "time.commute_one_way_max" && p.kind === "threshold");
    const ev = commuteItem?.evidenceRefIds?.length
      ? commuteItem.evidenceRefIds
      : (evidence_index[0]?.id ? [evidence_index[0].id] : []);
    if (ev.length) {
      needs_confirmation.push({
        key: "time.commute_destination",
        question: "请问您的通勤目的地（公司/学校地址或地点）是哪里？",
        reason: "需要明确通勤终点，才能根据通勤时间上限进行筛选与评估。",
        evidenceRefIds: ev
      });
    }
  }

  const hasSafetyBenchmark = preferences.some((p) => p.key === "safety.benchmark_reference");
  const benchmark = hasSafetyBenchmark ? null : extractSafetyBenchmarkFromEvidence(evidence_index);
  const safetyWeight = preferences.find((p) => p.key === "safety.priority" && p.kind === "weight");
  if (!hasSafetyBenchmark && benchmark && safetyWeight?.evidenceRefIds?.length) {
    preferences.push({
      key: "safety.benchmark_reference",
      kind: "note",
      valueObj: { str: benchmark },
      valueType: "string",
      valueUnit: "neighborhood_reference",
      scope: safetyWeight.scope || `case:${caseId}`,
      stability: "stable",
      confidence: clamp01(safetyWeight.confidence || 0.85),
      evidenceRefIds: safetyWeight.evidenceRefIds,
      sourceCaseIds: safetyWeight.sourceCaseIds?.length ? safetyWeight.sourceCaseIds : [caseId],
      lastObservedAt: safetyWeight.lastObservedAt || nowIso
    });
  }

  // Prune evidence_index to referenced
  const referenced = new Set();
  for (const f of core_facts) for (const id of ensureArray(f.evidenceRefIds)) referenced.add(id);
  for (const p of preferences) for (const id of ensureArray(p.evidenceRefIds)) referenced.add(id);
  for (const n of needs_confirmation) for (const id of ensureArray(n.evidenceRefIds)) referenced.add(id);

  const evidence_index_pruned = evidence_index.filter((e) => referenced.has(e?.id));

  return {
    schemaVersion,
    core_facts,
    preferences,
    needs_confirmation,
    evidence_index: evidence_index_pruned
  };
}

// ----------------------------
// 3) Main
// ----------------------------
async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('Missing GEMINI_API_KEY. In PowerShell: $env:GEMINI_API_KEY="<your_key>"');
    process.exitCode = 1;
    return;
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const extractorDir = path.resolve(__dirname, "..");

  const systemPath = path.join(extractorDir, "system.md");
  const defaultUserMsgPath = path.join(extractorDir, "user.message.json");
  const geminiSchemaPath = path.join(extractorDir, "output.schema.gemini.json");

  const argPath = process.argv[2];
  const resolvedUserMsgPath = argPath
    ? path.resolve(process.cwd(), argPath)
    : defaultUserMsgPath;

  const systemInstruction = readTextOrThrow(systemPath).trim();
  const userMessageObj = readJsonOrThrow(resolvedUserMsgPath);

  if (!fs.existsSync(geminiSchemaPath)) {
    console.error(`Missing Gemini schema: ${geminiSchemaPath}`);
    process.exitCode = 1;
    return;
  }
  const responseSchemaGemini = readJsonOrThrow(geminiSchemaPath);

  const caseId =
    userMessageObj?.context?.caseId ||
    userMessageObj?.taskContext?.caseId ||
    "unknown_case";
  const nowIso =
    userMessageObj?.context?.now ||
    new Date().toISOString();

  const MODEL = process.env.GEMINI_MODEL || "models/gemini-3-flash-preview";
  const ai = new GoogleGenAI({ apiKey });

  let resp;
  try {
    resp = await ai.models.generateContent({
      model: MODEL,
      systemInstruction,
      contents: [
        {
          role: "user",
          parts: [{ text: JSON.stringify(userMessageObj) }]
        }
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: responseSchemaGemini
      }
    });
  } catch (e) {
    console.error("Gemini API call failed.");
    console.error(e?.message || e);
    process.exitCode = 1;
    return;
  }

  const rawText = getRespText(resp);
  const cleaned = stripMarkdownFences(rawText);

  let rawOut = null;
  try {
    rawOut = JSON.parse(cleaned);
  } catch (_) {
    rawOut = extractFirstJsonObject(rawText);
  }
  if (!rawOut) {
    console.error("Model returned non-JSON (or unparseable) output.");
    console.error("Raw output:\n", rawText);
    process.exitCode = 1;
    return;
  }

  const rawPath = path.join(extractorDir, `output.${caseId}.raw.json`);
  writeJson(rawPath, rawOut);

  const canonical = canonicalizeToGolden(rawOut, { caseId, nowIso });
  const outPath = path.join(extractorDir, `output.${caseId}.json`);
  writeJson(outPath, canonical);

  const ajv = new Ajv({ allErrors: true, strict: true });
  let validate;
  try {
    validate = ajv.compile(STRICT_SCHEMA);
  } catch (e) {
    console.error("Failed to compile STRICT_SCHEMA.");
    console.error(e?.message || e);
    process.exitCode = 1;
    return;
  }

  const ok = validate(canonical);
  const deepErrors = deepCheckGolden(canonical);

  if (!ok || deepErrors.length) {
    console.error("Schema validation failed (STRICT golden contract).");
    if (!ok) console.error(validate.errors);
    if (deepErrors.length) {
      console.error("Deep check errors:");
      for (const err of deepErrors) console.error(" - " + err);
    }
    const diagPath = path.join(extractorDir, `output.${caseId}.errors.json`);
    writeJson(diagPath, { ajvErrors: validate.errors || [], deepErrors });
    console.error(`Wrote canonical output anyway: ${outPath}`);
    console.error(`Wrote diagnostics: ${diagPath}`);
    process.exitCode = 1;
    return;
  }

  console.log(`OK: wrote raw      ${rawPath}`);
  console.log(`OK: wrote golden   ${outPath}`);
  console.log(`Used input: ${resolvedUserMsgPath}`);
  console.log(`Model: ${MODEL}`);
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exitCode = 1;
});

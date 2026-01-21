#!/usr/bin/env node
/**
 * map_input_twin_to_world_message.mjs
 *
 * Deterministic, spec-driven mapper:
 *   input_twin (extractor output) + mapping spec + user.message template
 *     -> worldgraph-compiler-ready user.message JSON
 *
 * Key guarantees for strict mode:
 * - Outputs compiler user_twin schema: {catalogId, userValues, constraints, triggers, unknown}
 * - Does NOT include extra top-level fields unless --debug true
 * - Sanitizes placeholder/invalid URLs (e.g., REPLACE_WITH_*)
 * - Ensures user evidenceRefIds resolve by merging input_twin.evidence_index into evidence_pack.evidence
 * - Optionally precomputes formula metrics per entity and writes them into the primary evidence facts
 */

import fs from "node:fs";
import path from "node:path";

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    die(`Failed to read/parse JSON: ${p}\n${e?.message ?? e}`);
  }
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

function parseArgs(argv) {
  const out = { debug: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val == null || val.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = val;
      i++;
    }
  }
  if (out.debug === "true") out.debug = true;
  if (out.debug === "false") out.debug = false;
  return out;
}

function getByPath(obj, dottedPath) {
  if (!dottedPath) return undefined;
  const parts = dottedPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

function canonicalKey(k) {
  if (typeof k !== "string") return k;
  // Normalize a few historical drifts:
  // - time.commute_destination_address -> time.commute.destination_address
  if (k === "time.commute_destination_address") return "time.commute.destination_address";
  // - commute_destination -> time.commute.destination_address (as a fallback)
  if (k === "commute_destination") return "time.commute.destination_address";
  return k;
}

function buildKeyAliases(spec) {
  const aliases = new Map();
  // spec may optionally provide aliases; keep backward compatible
  const fromSpec = spec?.defaults?.keyAliases;
  if (fromSpec && typeof fromSpec === "object") {
    for (const [a, b] of Object.entries(fromSpec)) {
      aliases.set(a, b);
      // do not auto reverse; user may intend one-way
    }
  }
  // harden common drift for your project
  aliases.set("monthly_budget", "budget_monthly");
  aliases.set("budget_monthly", "monthly_budget");
  return aliases;
}

function findSectionItem(inputTwin, section, key, keyAliases) {
  const sec = inputTwin?.[section];
  if (Array.isArray(sec)) {
    let it = sec.find(x => x?.key === key);
    if (!it && keyAliases?.has(key)) it = sec.find(x => x?.key === keyAliases.get(key));
    return it;
  }
  if (sec && typeof sec === "object") {
    // support object map
    if (sec[key] != null) return sec[key];
    if (keyAliases?.has(key) && sec[keyAliases.get(key)] != null) return sec[keyAliases.get(key)];
  }
  return undefined;
}

function inferValueTypeFromValueObj(valueObj) {
  if (valueObj == null) return "unknown";
  if (typeof valueObj === "number") return "number";
  if (typeof valueObj === "string") return "string";
  if (typeof valueObj === "boolean") return "boolean";
  if (typeof valueObj === "object") {
    if ("num" in valueObj) return "number";
    if ("str" in valueObj) return "string";
    if ("bool" in valueObj) return "boolean";
    if ("range" in valueObj) return "range";
    return "object";
  }
  return "unknown";
}

function runtimeMetricFromMapping(inputItem, mappingTo) {
  const toKey = canonicalKey(mappingTo.key);
  const extracted = getByPath(inputItem, mappingTo.valueFrom);
  const valueField = mappingTo.valueField ?? (typeof extracted === "number" ? "num" : "str");

  // runtime schema uses valueObj with a typed field
  const valueObj = {};
  valueObj[valueField] = extracted;

  return {
    key: toKey,
    kind: mappingTo.kind ?? "note",
    valueObj,
    valueType: mappingTo.valueType ?? inferValueTypeFromValueObj(valueObj),
    valueUnit: mappingTo.valueUnit ?? inputItem?.valueUnit ?? "unknown",
    weight: mappingTo.weight ?? 1,
    confidence: typeof inputItem?.confidence === "number" ? inputItem.confidence : 1,
    evidenceRefIds: Array.isArray(inputItem?.evidenceRefIds) ? inputItem.evidenceRefIds : [],
    lastObservedAt: inputItem?.lastObservedAt ?? null,
    sourceCaseIds: Array.isArray(inputItem?.sourceCaseIds) ? inputItem.sourceCaseIds : []
  };
}

function buildRuntimeUserTwin(inputTwin, spec) {
  const keyAliases = buildKeyAliases(spec);
  const defaults = spec?.defaults ?? {};
  const metrics = [];

  for (const m of (spec?.mappings ?? [])) {
    const from = m?.from;
    const to = m?.to;
    if (!from?.section || !from?.key || !to?.key) continue;

    const src = findSectionItem(inputTwin, from.section, from.key, keyAliases);
    if (!src) continue;

    const rm = runtimeMetricFromMapping(src, to);
    // apply default weight if not explicitly set
    rm.weight = typeof rm.weight === "number" ? rm.weight : (defaults.metricWeight ?? 1);
    metrics.push(rm);
  }

  // needs_confirmation -> runtime needs_confirmation (with canonical keys)
  const needs_confirmation = [];
  const keyMap = spec?.needs_confirmation?.keyMap ?? {};
  const ncSrc = inputTwin?.needs_confirmation;
  if (Array.isArray(ncSrc)) {
    for (const nc of ncSrc) {
      const rawKey = nc?.key;
      const mappedKey = canonicalKey(keyMap[rawKey] ?? rawKey);
      needs_confirmation.push({
        key: mappedKey,
        question: nc?.question ?? "",
        reason: nc?.reason ?? "",
        evidenceRefIds: Array.isArray(nc?.evidenceRefIds) ? nc.evidenceRefIds : []
      });
    }
  }

  const evidence_index = Array.isArray(inputTwin?.evidence_index) ? inputTwin.evidence_index : [];

  return {
    schemaVersion: "runtime_user_twin.v1",
    metrics,
    constraints: [], // populated later after conversion (compiler schema)
    triggers: [],
    needs_confirmation,
    evidence_index
  };
}

function runtimeToCompilerUserTwin(runtimeTwin, catalogId) {
  const userValues = {};

  for (const m of (runtimeTwin?.metrics ?? [])) {
    const key = canonicalKey(m.key);

    // Extract scalar value from runtime valueObj
    let value = undefined;
    if (m?.valueObj && typeof m.valueObj === "object") {
      if ("num" in m.valueObj) value = m.valueObj.num;
      else if ("str" in m.valueObj) value = m.valueObj.str;
      else if ("bool" in m.valueObj) value = m.valueObj.bool;
      else {
        // pick first field
        const first = Object.keys(m.valueObj)[0];
        value = m.valueObj[first];
      }
    } else {
      value = m?.valueObj;
    }

    userValues[key] = {
      value,
      unit: m?.valueUnit ?? "unknown",
      confidence: typeof m?.confidence === "number" ? m.confidence : 1,
      evidenceRefIds: Array.isArray(m?.evidenceRefIds) ? m.evidenceRefIds : []
    };
  }

  const unknown = (runtimeTwin?.needs_confirmation ?? []).map(nc => ({
    key: canonicalKey(nc.key),
    reason: (nc.reason || nc.question || "missing required user input"),
    evidenceRefIds: Array.isArray(nc?.evidenceRefIds) ? nc.evidenceRefIds : []
  }));

  // Derive minimal hard constraints + triggers when possible
  const constraints = [];
  const triggers = [];

  if (userValues["money.budget_monthly_max"]?.value != null) {
    constraints.push({
      id: "c_budget",
      metric: "money.total_monthly_cost",
      op: "<=",
      valueFrom: "money.budget_monthly_max",
      hard: true
    });
    triggers.push({
      id: "t_cost_over_budget",
      metric: "money.total_monthly_cost",
      op: ">",
      valueFrom: "money.budget_monthly_max",
      effect: { type: "risk_event", meterDelta: { stress: 2, money: -2 } }
    });
  }
  if (userValues["time.commute_one_way_max"]?.value != null) {
    constraints.push({
      id: "c_commute",
      metric: "time.commute_one_way",
      op: "<=",
      valueFrom: "time.commute_one_way_max",
      hard: true
    });
  }

  return {
    catalogId,
    userValues,
    constraints,
    triggers,
    unknown
  };
}

function sanitizeEvidenceUrls(evidencePack) {
  if (!evidencePack || !Array.isArray(evidencePack.evidence)) return;
  for (const ev of evidencePack.evidence) {
    if (!ev?.sourceMeta) continue;
    const u = ev.sourceMeta.url;
    if (typeof u !== "string") {
      ev.sourceMeta.url = "";
      continue;
    }
    if (u.includes("REPLACE_WITH") || u.includes("REPLACE%5FWITH")) {
      ev.sourceMeta.url = "";
    }
  }
}

function mergeUserEvidenceIndexIntoEvidencePack(evidencePack, evidenceIndex) {
  if (!Array.isArray(evidenceIndex) || evidenceIndex.length === 0) return;
  evidencePack.evidence ||= [];
  const existing = new Set(evidencePack.evidence.map(e => e?.id).filter(Boolean));

  for (const ue of evidenceIndex) {
    if (!ue?.id || existing.has(ue.id)) continue;
    evidencePack.evidence.push({
      id: ue.id,
      entityId: "user_profile",
      entityType: "user_profile",
      priority: 0,
      sourceMeta: { title: ue.source ?? "user_input", url: "" },
      facts: {},
      summary: ue.content ?? "",
      viewMode: "cached_excerpts"
    });
    existing.add(ue.id);
  }
}

function ensureMetricCatalogKeys(metricCatalog, keysToEnsure) {
  if (!metricCatalog) return;
  metricCatalog.metrics ||= {};
  for (const key of keysToEnsure) {
    if (!key || metricCatalog.metrics[key]) continue;

    // Minimal, conservative metric definitions for user-provided keys / unknowns.
    // Avoid inventing semantics beyond type/unit labels.
    let kind = "string";
    let unit = "unitless";
    if (key.startsWith("money.")) {
      kind = "number";
      // Heuristic units: default to monthly; treat one_time fees as USD (one-time).
      unit = key.includes("one_time") ? "usd" : "usd_per_month";
    }
    else if (key.startsWith("time.")) { kind = "number"; unit = "minutes"; }
    else if (key.startsWith("location.")) { kind = "string"; unit = "benchmark"; }
    else if (key.startsWith("unit.")) { kind = "string"; unit = "descriptive"; }

    metricCatalog.metrics[key] = {
      label: key,
      kind,
      tokenType: "user_input",
      unit
    };
  }
}


function fixCommuteDestinationMetric(metricCatalog) {
  if (!metricCatalog?.metrics) return;
  const key = "time.commute.destination_address";
  const def = metricCatalog.metrics[key];
  if (!def) return;
  // destination_address is a string input (address), not a duration.
  def.kind = "string";
  def.tokenType = "user_input";
  // Use a conservative unit to avoid enum rejections in strict validators.
  def.unit = "unitless";
  if (!def.label) def.label = key;
}

/**
 * Formula evaluation (safe-ish, limited)
 * Supports:
 * - numbers, + - * / parentheses
 * - Math.abs via "abs(...)"
 * - Variables referenced as $metric.key (dots allowed), or bare metric.key (legacy)
 */
function evaluateFormula(formula, context) {
  if (typeof formula !== "string" || !formula.trim()) return null;
  let expr = formula;

  // normalize abs(
  expr = expr.replace(/\babs\s*\(/g, "Math.abs(");

  // Replace $var occurrences
  const varRe = /\$([A-Za-z0-9_.]+)/g;
  const vars = new Set();
  expr = expr.replace(varRe, (_, v) => {
    vars.add(v);
    return `__ctx__["${v}"]`;
  });

  // Also replace bare identifiers that look like metric keys (legacy formulas)
  // e.g., "money.rent + money.pet_rent_monthly"
  // We'll conservatively replace patterns like <word>.<word>(.<word>)* when present in context
  expr = expr.replace(/\b([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\b/g, (m, v) => {
    if (Object.prototype.hasOwnProperty.call(context, v)) return `__ctx__["${v}"]`;
    return m;
  });

  // Build ctx with numeric coercion
  const __ctx__ = {};
  for (const [k, v] of Object.entries(context)) {
    if (typeof v === "number") __ctx__[k] = v;
    else if (typeof v === "string") {
      const n = Number(v);
      __ctx__[k] = Number.isFinite(n) ? n : NaN;
    } else if (typeof v === "boolean") __ctx__[k] = v ? 1 : 0;
    else __ctx__[k] = NaN;
  }

  // Basic guard: expression should only contain allowed tokens after replacement
  // (numbers/operators/parentheses/Math/ctx access)
  const allowed = /^[0-9A-Za-z_\s\.\+\-\*\/\(\)\[\]'"=:,]*$/;
  if (!allowed.test(expr)) return null;

  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function("__ctx__", `return (${expr});`);
    const val = fn(__ctx__);
    return Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
}

function precomputeFormulaMetricsPerEntity(metricCatalog, evidencePack, compilerUserTwin) {
  if (!metricCatalog?.metrics || !evidencePack?.evidence) return;

  // Find formula metrics
  const formulaMetrics = Object.entries(metricCatalog.metrics)
    .filter(([, def]) => typeof def?.formula === "string" && def.formula.trim().length > 0)
    .map(([k, def]) => ({ key: k, formula: def.formula }));

  if (formulaMetrics.length === 0) return;

  // Group evidence by entityId
  const byEntity = new Map();
  for (const ev of evidencePack.evidence) {
    const eid = ev?.entityId;
    if (!eid || !ev) continue;
    if (!byEntity.has(eid)) byEntity.set(eid, []);
    byEntity.get(eid).push(ev);
  }

  // UserValues into context
  const uv = compilerUserTwin?.userValues ?? {};
  const userCtx = {};
  for (const [k, v] of Object.entries(uv)) userCtx[k] = v?.value;

  for (const [entityId, evs] of byEntity.entries()) {
    // Merge facts across evidence entries
    const mergedFacts = {};
    for (const ev of evs) {
      if (ev?.facts && typeof ev.facts === "object") {
        for (const [k, v] of Object.entries(ev.facts)) mergedFacts[k] = v;
      }
    }

    // Build eval context = mergedFacts + userCtx (userCtx wins for user keys)
    const ctx = { ...mergedFacts, ...userCtx };

    // Evaluate formula metrics; iterative pass to allow dependencies (e.g., overall_fit depends on total_cost)
    let changed = true;
    for (let pass = 0; pass < 3 && changed; pass++) {
      changed = false;
      for (const fm of formulaMetrics) {
        if (mergedFacts[fm.key] != null) continue; // don't overwrite existing
        const v = evaluateFormula(fm.formula, { ...mergedFacts, ...userCtx });
        if (v != null) {
          mergedFacts[fm.key] = v;
          changed = true;
        }
      }
    }

    // Write computed values into the "primary" evidence entry (lowest priority, then first)
    const primary = evs
      .slice()
      .sort((a, b) => (a?.priority ?? 0) - (b?.priority ?? 0))[0];

    primary.facts ||= {};
    for (const fm of formulaMetrics) {
      if (mergedFacts[fm.key] != null && primary.facts[fm.key] == null) {
        primary.facts[fm.key] = mergedFacts[fm.key];
      }
    }
  }
}

function main() {
  const args = parseArgs(process.argv);
  const inputPath = args.input;
  const templatePath = args.template;
  const specPath = args.spec;
  const outPath = args.out;

  if (!inputPath) die("Missing --input <input_twin.json>");
  if (!templatePath) die("Missing --template <user.message.json>");
  if (!specPath) die("Missing --spec <mapping.spec.json>");
  if (!outPath) die("Missing --out <output.json>");

  const inputTwin = readJson(inputPath);
  const template = readJson(templatePath);
  const spec = readJson(specPath);

  // Start from template (keeps decision_context/metric_catalog/metric_bundles)
  const metricCatalog = template.metric_catalog ?? { id: "catalog_unknown", metrics: {} };
  const evidencePack = template.evidence_pack ?? { evidence: [] };

  // Build runtime twin from extractor output + spec, then convert to compiler twin
  const runtimeUserTwin = buildRuntimeUserTwin(inputTwin, spec);
  const compilerUserTwin = runtimeToCompilerUserTwin(runtimeUserTwin, metricCatalog.id);

  // Ensure metric_catalog includes keys used in userValues + unknown
  const keysToEnsure = [
    ...Object.keys(compilerUserTwin.userValues ?? {}),
    ...((compilerUserTwin.unknown ?? []).map(u => u.key))
  ];
  ensureMetricCatalogKeys(metricCatalog, keysToEnsure);

  // Merge user evidence index so evidenceRefIds resolve
  mergeUserEvidenceIndexIntoEvidencePack(evidencePack, inputTwin?.evidence_index);

  // Sanitize placeholder URLs
  sanitizeEvidenceUrls(evidencePack);

  // Precompute formula metrics (optional but helpful when compiler doesn't evaluate formulas)
  precomputeFormulaMetricsPerEntity(metricCatalog, evidencePack, compilerUserTwin);


// Strict-mode safety: ensure every evidence.facts key exists in metric_catalog.metrics.
const factKeys = [];
for (const ev of (evidencePack.evidence || [])) {
  if (ev?.facts && typeof ev.facts === "object") {
    for (const k of Object.keys(ev.facts)) factKeys.push(k);
  }
}
ensureMetricCatalogKeys(metricCatalog, factKeys);

// Fix known semantic mismatch (address is not a duration).
fixCommuteDestinationMetric(metricCatalog);

  // Compose final message
  const mappedMessage = {
    metric_catalog: metricCatalog,
    user_twin: compilerUserTwin,
    decision_context: template.decision_context,
    evidence_pack: evidencePack,
    metric_bundles: template.metric_bundles
  };

  if (args.debug) {
    mappedMessage.__debug = {
      input_twin: inputTwin,
      runtime_user_twin: runtimeUserTwin,
      mapping_meta: {
        specVersion: spec.schemaVersion ?? "unknown",
        mappedAt: new Date().toISOString()
      }
    };
  }

  // Ensure output directory exists
  const outDir = path.dirname(outPath);
  if (outDir && outDir !== "." && !fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  writeJson(outPath, mappedMessage);
  console.log(`Wrote mapped user message: ${outPath}`);
}

main();

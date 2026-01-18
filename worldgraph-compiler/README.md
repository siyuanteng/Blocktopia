# WorldGraph Compiler Prompts (System + User Message)

This folder contains the **System Instruction** and a **User Message (Input Payload)** used to generate a deterministic **WorldGraph JSON snapshot** for visualization and downstream simulation.

## 1) What this is

**WorldGraph Compiler** is a prompt contract that converts three user-provided inputs into a structured JSON graph:

- `user_twin`: user-specific metrics/constraints/triggers (the "state lens")
- `decision_context`: tasks + candidate options (the decision frame)
- `evidence_pack`: facts/attributes about each candidate (the option data)

**Output:** a single JSON object with fixed top-level keys:
- `world`, `taskAreas`, `blocks`, `edges`, `evidence`

The output is intended to be **renderable** (2.5D isometric grid map) and **deterministic**, acting as the “state snapshot” that a Simulator can use later.

## 2) Why it exists (Product intent)

- Provide a **clear, inspectable representation** of a decision space: options, computed metrics, constraint checks, and uncertainty.
- Ensure the model **does not invent missing facts**; missing data becomes explicit Unknown (`null`) with traceable gap evidence IDs.
- Serve as a stable interface between:
  1) Data acquisition/extraction layer (e.g., link parsing, scraping, summarization)
  2) Visualization layer (tiles + tokens)
  3) Downstream simulation layer (events/timelines) — not part of this Compiler

## 3) Files in this folder

- `system.md`  
  The **System Instruction** describing the compiler rules, resolution logic, and output schema.

- `payload.example.json`  
  Example **user message input payload** containing `user_twin`, `decision_context`, and `evidence_pack`.  
  Notes:
  - Must be **strict JSON** (no comments).
  - Acts as a test case for deterministic compilation.

(Optional but recommended)
- `payload.latest.json`  
  The most recent payload you are actively using.
- `CHANGELOG.md`  
  Human-readable summary of prompt changes by version.

## 4) How to use (workflow)

### Step A — Prepare input data
Provide a JSON payload with:
- `user_twin.metrics`: metric definitions (kind/unit/meterKey/formula)
- `user_twin.constraints`: hard/soft limits to be checked per option
- `user_twin.triggers`: conditions that annotate tokens with narrative seeds (meterDelta)
- `decision_context.tasks[]`: a task area with `candidateEntityIds` and `requiredTokenKeys`
- `evidence_pack.evidence[]`: evidence items with `entityId`, `facts`, optional `priority`

### Step B — Run compilation (LLM call)
Send:
- `system.md` as System Instruction
- `payload.example.json` as User Message

Expected response:
- One JSON object only (no markdown), containing the WorldGraph snapshot.

### Step C — Render & inspect
- Render `taskAreas` and `blocks` as tiles on an isometric grid.
- Inspect `tokens` for each option:
  - values derived from evidence and formulas
  - constraint checks (`checks`)
  - explicit unknowns (`value: null`) when data is missing
  - evidence traceability (`evidenceRefs`)

## 5) Key behaviors guaranteed by the System Instruction

### Determinism
- Candidate ordering and evidence selection use strict sorting rules (priority then evidence.id).
- IDs are sanitized and stable across runs.

### No guessing
- If any variable required for formula evaluation is missing, the result is Unknown (`null`).
- Unknown tokens include gap evidence IDs when available.

### Evidence traceability
- Every computed/used value must cite the evidence items used via `evidenceRefs`.
- Output `evidence[]` includes only referenced items + primary matches.

### Constraint visibility
- Every option outputs `checks[]` showing pass/fail/unknown per constraint.
- Tokens surface `violations[]` scoped to the relevant metric.

## 6) What this Compiler does NOT do

- It does **not** scrape links or extract facts from webpages. (That belongs to the data acquisition/extraction layer.)
- It does **not** simulate time or future evolution. (That belongs to a separate Simulator with timeline/state-machine schema.)

## 7) Supported use cases (examples)

- Choosing among rental units / job offers / products with incomplete data
- Comparing options with:
  - computed monthly cost (from rent + fees)
  - commute time, safety score, policy constraints
  - “overall fit” composite score derived from metrics
- Producing a structured “snapshot” that a UI can render as tiles + badges + warnings

## 8) Versioning conventions

Recommended:
- Tag commits as `v1`, `v2`, etc.
- Commit messages should state what changed and why:
  - `v2: refine variable resolution recursion + cycle handling`
  - `v3: add checks ordering + ops support`

If using Git:
- `system.md` and `payload.example.json` should be committed together for reproducibility.

## 9) Quick troubleshooting

- If model returns Markdown or extra text: ensure the system says “Strict JSON. NO COMMENTS.”
- If a metric returns unexpectedly `null`: verify all variables referenced in formulas exist in evidence facts or are resolvable metrics.
- If evidenceRefs are missing: ensure the derivation rules require including all referenced evidence item IDs.

---

Maintainer: <Siyuanteng>  
Last updated: <1/18/2026>

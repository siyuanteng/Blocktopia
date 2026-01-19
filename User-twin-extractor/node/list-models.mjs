import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("Missing GEMINI_API_KEY");

const ai = new GoogleGenAI({ apiKey });

const res = await ai.models.list();

function getModelsArray(r) {
  if (!r) return null;
  if (Array.isArray(r)) return r;
  if (Array.isArray(r.models)) return r.models;
  if (r.data && Array.isArray(r.data.models)) return r.data.models;
  if (r.result && Array.isArray(r.result.models)) return r.result.models;

  // ✅ 你的 SDK 返回在这里
  if (Array.isArray(r.pageInternal)) return r.pageInternal;

  return null;
}

const models = getModelsArray(res);

if (!models) {
  console.log("Raw response:");
  console.log(JSON.stringify(res, null, 2));
  throw new Error("Could not locate an array of models in the response.");
}

console.log("Found models:", models.length);

for (const m of models) {
  const name = m.name ?? "";
  const display = m.displayName ?? "";
  const actions = m.supportedActions ?? [];
  if (actions.includes("generateContent")) {
    console.log(`${name} | ${display} | actions=${actions.join(",")}`);
  }
}

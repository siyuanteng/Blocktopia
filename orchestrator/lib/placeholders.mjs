export function replacePlaceholders(value, map) {
  if (typeof value === "string") {
    let out = value;
    for (const [k, v] of Object.entries(map)) out = out.split(k).join(v);
    return out;
  }
  if (Array.isArray(value)) return value.map(v => replacePlaceholders(v, map));
  if (value && typeof value === "object") {
    const obj = {};
    for (const [k, v] of Object.entries(value)) obj[k] = replacePlaceholders(v, map);
    return obj;
  }
  return value;
}

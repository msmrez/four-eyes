// One JSON value, one string: key order never matters, and every nested value counts. Used to compare policies
// and to sign assessments. (JSON.stringify with a list of keys silently drops nested keys that are not in the
// list, so it must not be used for this.)
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export type FieldType = "string" | "text" | "number" | "boolean" | "date" | "string[]";
export interface FieldDef { name: string; type: FieldType; required?: boolean }

const FIELD_TYPES: FieldType[] = ["string", "text", "number", "boolean", "date", "string[]"];

export function checkFieldDefs(fields: unknown): string[] {
  if (!Array.isArray(fields) || fields.length === 0) return ["fields must be a non-empty array"];
  const errors: string[] = [];
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    if (typeof f?.name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(f.name))
      errors.push(`fields[${i}].name is invalid`);
    else if (seen.has(f.name)) errors.push(`duplicate field ${f.name}`);
    else seen.add(f.name);
    if (!FIELD_TYPES.includes(f?.type)) errors.push(`fields[${i}].type must be one of ${FIELD_TYPES.join(", ")}`);
  });
  return errors;
}

// Checks an entry's data against its content type. Unknown keys are rejected
// so a typo in a field name fails loudly instead of being stored silently.
export function checkEntryData(defs: FieldDef[], data: unknown): string[] {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return ["data must be an object"];
  const errors: string[] = [];
  const obj = data as Record<string, unknown>;
  const known = new Set(defs.map((d) => d.name));
  for (const key of Object.keys(obj)) if (!known.has(key)) errors.push(`unknown field ${key}`);
  for (const def of defs) {
    const v = obj[def.name];
    if (v === undefined || v === null) {
      if (def.required) errors.push(`${def.name} is required`);
      continue;
    }
    const ok =
      def.type === "string" ? typeof v === "string" && v.length <= 300 :
      def.type === "text" ? typeof v === "string" :
      def.type === "number" ? typeof v === "number" && Number.isFinite(v) :
      def.type === "boolean" ? typeof v === "boolean" :
      def.type === "date" ? typeof v === "string" && !Number.isNaN(Date.parse(v)) :
      Array.isArray(v) && v.every((x) => typeof x === "string");
    if (!ok) errors.push(`${def.name} must be ${def.type}${def.type === "string" ? " (max 300 chars)" : ""}`);
  }
  return errors;
}

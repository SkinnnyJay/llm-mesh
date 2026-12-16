import { readFile } from "node:fs/promises";
import { type SignedGrant, SignedGrantSchema } from "@mesh/protocol";

export async function readNodeGrant(grantPath: string): Promise<SignedGrant> {
  let raw: string;
  try {
    raw = await readFile(grantPath, "utf8");
  } catch {
    throw new Error(`--grant: cannot read ${grantPath}`);
  }
  let parsed: ReturnType<typeof SignedGrantSchema.safeParse>;
  try {
    parsed = SignedGrantSchema.safeParse(JSON.parse(raw));
  } catch {
    throw new Error(`--grant: ${grantPath} is not valid JSON`);
  }
  if (!parsed.success) {
    throw new Error(`--grant: ${grantPath} is not a valid grant`);
  }
  return parsed.data;
}

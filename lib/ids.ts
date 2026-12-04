import { randomBytes } from "node:crypto";

export function newId(prefix: "cap" | "run" | "cab" | "mem"): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

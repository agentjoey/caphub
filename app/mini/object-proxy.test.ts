import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// AJ-1723: the Mini App has no Cloudflare Access session, so any image it loads from the
// Access-only /api/objects proxy is a 401. Every image-rendering component used under app/mini
// must be pointed at the mini proxy explicitly.
const IMAGE_COMPONENTS = ["CardSummary", "CapturePreview", "CollapsedCapturePreview"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

describe("Mini App image proxy", () => {
  const files = sources(join(__dirname));

  it("never references the Access-only /api/objects proxy", () => {
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/["'`]\/api\/objects/);
  });

  it("passes objectBase=/api/mini/objects to every image component it renders", () => {
    let uses = 0;
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      for (const name of IMAGE_COMPONENTS) {
        for (const match of src.matchAll(new RegExp(`<${name}\\b[^>]*?/>`, "gs"))) {
          uses += 1;
          expect(match[0], `${file}: ${name}`).toContain('objectBase="/api/mini/objects"');
        }
      }
    }
    expect(uses).toBeGreaterThanOrEqual(2);
  });
});

import { vi } from "vitest";

// Each history starts with an empty disk. Keep the real state codec, lock
// acquisition and rename sequence, but make file operations deterministic.
export const files = new Map<string, string>();
function read(path: string) {
  const text = files.get(path);
  if (text === undefined) throw new RangeError("Missing fixture file");
  return text;
}
vi.mock("node:fs", () => ({
  existsSync: (path: string) => files.has(path),
  readFileSync: read,
  mkdirSync: () => {},
  openSync: (path: string, mode: string) => {
    if (mode !== "wx") throw new RangeError("Unexpected open mode");
    if (files.has(path))
      throw Object.assign(new RangeError("Already exists"), { code: "EEXIST" });
    files.set(path, "");
    return 10;
  },
  closeSync: () => {},
  writeFileSync: (path: string, text: string) => files.set(path, text),
  renameSync: (from: string, to: string) => {
    files.set(to, read(from));
    files.delete(from);
  },
  unlinkSync: (path: string) => files.delete(path),
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string) => read(path),
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => "/fixture",
}));
vi.mock("../../src/cli/token-context.ts", () => ({
  resolveReadIdentityContext: async () => ({
    ok: true,
    value: {
      config: { defaults: { expiresThresholdDays: 14 } },
      token: "fixture",
    },
  }),
  resolveTokenForAccount: async () => ({
    ok: false,
    error: "No provider in this history",
  }),
}));

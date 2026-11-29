import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { format } from "node:util";
import { createServer, clearDolCache, resetEnvWarnings } from "../server.js";

// The planted phone is in the fictional 555-01xx range; it is built from parts so a phone-shape leak scanner does not flag this file itself.
const PERSONAL = [
  "Plantedname Zzyxq", ["+1", "555", "010", "4477"].join(" "), "planted.zzyxq@example.invalid",
  "4477 Plantedname Ave", "PLANTED-BODY-7c1e",
];
const SECRET = "sk-PLANTED-0000-not-a-real-key";
const TEXT = PERSONAL.join(" | ");
const KNOBS = ["DOL_HTTP_ATTEMPTS", "DOL_CACHE_TTL_MS", "DOL_CACHE_MAX"];
const TOOLS: Record<string, Record<string, unknown>> = {
  employer_violations: { employer: TEXT },
  back_wages_summary: { employer: TEXT },
  case_detail: { case_id: TEXT },
  violations_by_state: { state: "NY" },
  top_cases: {},
  flagged_employers: {},
};

let client: Client;
let server: ReturnType<typeof createServer>;
let fetchMock: ReturnType<typeof vi.fn>;
let captured: string[];

function assertPrivate() {
  const output = captured.join("").toLowerCase();
  for (const value of [...PERSONAL, SECRET]) expect(output).not.toContain(value.toLowerCase());
  // Also catches phones reformatted with spaces, parentheses, dashes or dots.
  expect(output.replace(/[^a-z0-9]/g, "")).not.toContain("15550104477");
}

beforeEach(async () => {
  captured = [];
  // Vitest replaces console's streams; capture those calls explicitly too.
  for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      captured.push(format(...args) + "\n");
    });
  }
  // Capture the actual destinations, including console.* and direct writes.
  // InMemoryTransport keeps MCP responses separate from diagnostic stdout.
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    });
  }
  vi.stubEnv("DOL_API_KEY", SECRET);
  vi.stubEnv("DOL_HTTP_ATTEMPTS", "1");
  vi.stubEnv("DOL_CACHE_TTL_MS", "0");
  vi.stubEnv("DOL_CACHE_MAX", "300");
  clearDolCache();
  resetEnvWarnings();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  server = createServer();
  client = new Client({ name: "log-privacy-test", version: "1.0.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
});

afterEach(async () => {
  await client.close();
  await server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearDolCache();
  resetEnvWarnings();
});

describe("ALL-5 log privacy", () => {
  for (const [name, args] of Object.entries(TOOLS)) {
    for (const failure of [false, true]) {
      it(`${name}: ${failure ? "upstream failure" : "success"} keeps input, upstream personal data and key out of logs`, async () => {
        fetchMock.mockResolvedValue({
          ok: !failure, status: failure ? 400 : 200,
          text: async () => failure ? `${TEXT} ${SECRET}` : JSON.stringify([{
            case_id: TEXT, trade_nm: TEXT, legal_name: TEXT,
            street_addr_1_txt: TEXT, bw_atp_amt: 10,
          }]),
        });
        const result = await client.callTool({ name, arguments: args });
        expect(Boolean(result.isError)).toBe(failure);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect((fetchMock.mock.calls[0][0] as URL).searchParams.get("X-API-KEY")).toBe(SECRET);
        if ("employer" in args || "case_id" in args) {
          expect((fetchMock.mock.calls[0][0] as URL).searchParams.get("filter_object")).toContain(TEXT);
        }
        assertPrivate();
      });
    }
  }

  it("refused string arguments on every tool keep planted input out of logs", async () => {
    // Discover string fields so newly added arguments cannot silently escape this probe.
    const listed = await client.listTools();
    expect(listed.tools.map(t => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const tool of listed.tools) {
      const fields = tool.inputSchema.properties as Record<string, { type?: string }>;
      for (const [field, schema] of Object.entries(fields)) {
        if (schema.type !== "string") continue;
        fetchMock.mockClear();
        // Unknown argument forces refusal even for otherwise unrestricted names/IDs.
        const result = await client.callTool({
          name: tool.name, arguments: { ...TOOLS[tool.name], [field]: TEXT, undeclared: TEXT },
        });
        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        assertPrivate();
        // Without the unknown argument, the field's own validator (state, date, NAICS) sees the value.
        fetchMock.mockClear();
        fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => "[]" });
        await client.callTool({ name: tool.name, arguments: { ...TOOLS[tool.name], [field]: TEXT } });
        assertPrivate();
      }
    }
  });

  for (const knob of KNOBS) {
    it(`${knob}: bad-value warning drops personal data and tokens`, async () => {
      vi.stubEnv("DOL_CACHE_TTL_MS", "86400000");
      vi.stubEnv(knob, `${TEXT} | ${SECRET}`);
      fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => "[]" });
      const result = await client.callTool({ name: "employer_violations", arguments: { employer: TEXT } });
      expect(result.isError).toBeFalsy();
      expect(captured.join("")).toContain(knob);
      assertPrivate();
      expect(captured.map(line => JSON.parse(line))).toEqual([
        { event: "invalid_env", setting: knob, min: knob === "DOL_CACHE_TTL_MS" ? 0 : 1,
          fallback: knob === "DOL_HTTP_ATTEMPTS" ? 3 : knob === "DOL_CACHE_TTL_MS" ? 86400000 : 300 },
      ]);
    });
  }
});

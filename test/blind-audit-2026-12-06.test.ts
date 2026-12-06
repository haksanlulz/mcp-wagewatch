import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, clearDolCache, resetEnvWarnings } from "../server.js";

// Regression cases from a blind review of the server (2026-12-06). Each case
// reproduces one confirmed defect through the real MCP client/server pair with
// fetch stubbed, the same harness as server.test.ts.

let client: Client;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return { ok: init.ok ?? true, status: init.status ?? 200, text: async () => JSON.stringify(body) };
}
function textResponse(text: string, init: { ok?: boolean; status?: number } = {}) {
  return { ok: init.ok ?? true, status: init.status ?? 200, text: async () => text };
}
async function call(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}
function payload(result: any) {
  return JSON.parse(result.content[1].text);
}

const BASE = {
  case_id: 1,
  trade_nm: "Acme",
  legal_name: "Acme LLC",
  st_cd: "NY",
  case_violtn_cnt: 1,
  ee_violtd_cnt: 1,
  bw_atp_amt: 10,
  flsa_cmp_assd_amt: 0,
  findings_start_date: "2020-01-01T00:00:00",
  findings_end_date: "2020-06-01T00:00:00",
};

beforeEach(async () => {
  clearDolCache();
  resetEnvWarnings();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  process.env.DOL_API_KEY = "test-key";
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.DOL_API_KEY;
  delete process.env.DOL_HTTP_ATTEMPTS;
});

describe("case_detail statute breakdown", () => {
  // Live rows carry dbra_violtn_cnt (the published dictionary's
  // dbra_cl_violtn_cnt is not the served name), so the shared prefix holds.
  it("reads Davis-Bacon wages and employees under the live dbra_violtn_cnt column", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ ...BASE, dbra_violtn_cnt: 2, dbra_bw_atp_amt: 700, dbra_ee_atp_cnt: 3 }]));
    const body = payload(await call("case_detail", { case_id: "1" }));
    const dbra = body.statute_breakdown.find((s: any) => s.statute === "DBRA");
    expect(dbra).toMatchObject({ violations: 2, back_wages: 700, employees_affected: 3 });
  });

  it("reports the child-labor minor count as the FLSA_CL employees affected", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ ...BASE, flsa_cl_violtn_cnt: 2, flsa_cl_minor_cnt: 3, flsa_cl_cmp_assd_amt: 100 }]));
    const body = payload(await call("case_detail", { case_id: "1" }));
    const cl = body.statute_breakdown.find((s: any) => s.statute === "FLSA_CL");
    expect(cl).toMatchObject({ violations: 2, employees_affected: 3, civil_penalty: 100 });
  });
});

describe("case_detail FLSA subcategories", () => {
  it("adds minimum-wage, overtime and 15(a)(3) back wages to the FLSA row", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{
      ...BASE, flsa_violtn_cnt: 1, flsa_bw_atp_amt: 30, flsa_mw_bw_atp_amt: 10, flsa_ot_bw_atp_amt: 20, flsa_15a3_bw_atp_amt: 0,
    }]));
    const body = payload(await call("case_detail", { case_id: "1" }));
    const flsa = body.statute_breakdown.find((s: any) => s.statute === "FLSA");
    expect(flsa).toMatchObject({
      back_wages: 30,
      minimum_wage_back_wages: 10,
      overtime_back_wages: 20,
      retaliation_15a3_back_wages: 0,
    });
    // Only FLSA carries the subcategories.
    expect(body.statute_breakdown.every((s: any) => s.statute === "FLSA" || !("overtime_back_wages" in s))).toBe(true);
  });
});

describe("argument types", () => {
  it.each([
    ["employer_violations", { employer: { name: "Acme" } }],
    ["employer_violations", { employer: ["Acme"] }],
    ["top_cases", { state: ["NY"] }],
    ["back_wages_summary", { state: "NY", max_cases: "garbage" }],
    ["top_cases", { limit: "garbage" }],
    ["case_detail", { case_id: { id: 1 } }],
  ])("%s refuses %j before any request", async (tool, args) => {
    const res: any = await call(tool, args);
    expect(res.isError).toBe(true);
    expect(res.content[1].text).toMatch(/must be/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("response validation", () => {
  it("refuses an array whose entries are not records", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(["service unavailable"]));
    const res: any = await call("back_wages_summary", { state: "NY" });
    expect(res.isError).toBe(true);
    expect(res.content[1].text).toMatch(/unrecognized/);
  });
});

describe("source dates", () => {
  it("keeps an invalid findings date out of the date range and the data currency", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([
      { ...BASE, findings_end_date: "2024-02-30T00:00:00" },
      { ...BASE, case_id: 2, findings_start_date: "not-a-date", findings_end_date: "not-a-date" },
    ]));
    const body = payload(await call("back_wages_summary", { state: "NY" }));
    expect(body.latest_findings_end).toBe(null);
    expect(body.earliest_findings_start).toBe("2020-01-01T00:00:00");
    expect(body.data_currency.newest_findings_end_date).toBe(null);
  });

  it("does not publish an invalid list-row date as the answer's currency", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([BASE, { ...BASE, case_id: 2, findings_end_date: "not-a-date" }]));
    const body = payload(await call("top_cases", {}));
    expect(body.data_currency.newest_findings_end_date).toBe("2020-06-01T00:00:00");
  });
});

describe("cancellation", () => {
  it("issues no retry after the caller cancels a summary", async () => {
    process.env.DOL_HTTP_ATTEMPTS = "3";
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      await new Promise((r) => setTimeout(r, 50));
      return textResponse("boom", { ok: false, status: 500 });
    });
    await expect(
      client.callTool({ name: "back_wages_summary", arguments: { state: "NY", all_pages: true } }, undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 1200));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("secret redaction", () => {
  const KEY = "SECRET-abcdefghijklmnopqrstuvwxyz-0123456789";

  it("redacts the key before truncating an upstream error body", async () => {
    process.env.DOL_API_KEY = KEY;
    process.env.DOL_HTTP_ATTEMPTS = "1";
    fetchMock.mockResolvedValueOnce(textResponse("x".repeat(280) + KEY, { ok: false, status: 400 }));
    const res: any = await call("top_cases", {});
    expect(res.isError).toBe(true);
    expect(res.content[1].text).not.toContain(KEY.slice(0, 12));
  });

  it("redacts the key before truncating a non-JSON body", async () => {
    process.env.DOL_API_KEY = KEY;
    fetchMock.mockResolvedValueOnce(textResponse("y".repeat(280) + KEY));
    const res: any = await call("top_cases", {});
    expect(res.isError).toBe(true);
    expect(res.content[1].text).not.toContain(KEY.slice(0, 12));
  });

  it("returns no outbound request URL in an error", async () => {
    process.env.DOL_HTTP_ATTEMPTS = "1";
    fetchMock.mockImplementation((url: URL) => {
      throw new Error(`fetch failed at ${url.toString()}`);
    });
    const res: any = await call("top_cases", { state: "NY" });
    expect(res.isError).toBe(true);
    expect(res.content[1].text).not.toContain("apiprod.dol.gov");
    expect(res.content[1].text).not.toContain("filter_object");
  });
});

describe("numeric source values", () => {
  it.each(["1,2", "0x10", "1,23,4"])("reads the malformed amount %j as unknown, not a number", async (amount) => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ ...BASE, bw_atp_amt: amount }]));
    const body = payload(await call("top_cases", {}));
    expect(body.cases[0].back_wages).toBe(null);
  });

  it("still reads currency and grouped amounts", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ ...BASE, bw_atp_amt: "$1,234.50" }, { ...BASE, case_id: 2, bw_atp_amt: "-5" }]));
    const body = payload(await call("top_cases", {}));
    expect(body.cases.map((c: any) => c.back_wages)).toEqual([1234.5, -5]);
  });

  it("refuses an aggregate that overflows instead of publishing a null total", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ ...BASE, bw_atp_amt: 1e308, flsa_cmp_assd_amt: 1e308 }]));
    const res: any = await call("back_wages_summary", { state: "NY" });
    expect(res.isError).toBe(true);
    expect(res.content[1].text).toMatch(/overflow|too large/i);
  });
});

describe("early calendar bounds", () => {
  it("accepts a real four-digit year below 100 and shifts it correctly", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    const res: any = await call("top_cases", { found_before: "0099-01-01" });
    expect(res.isError).toBeFalsy();
    const filter = JSON.parse((fetchMock.mock.calls[0][0] as URL).searchParams.get("filter_object")!);
    expect(JSON.stringify(filter)).toContain('"0099-01-02T00:00:00"');
  });
});

describe("default summary duplicates", () => {
  it("does not sum a repeated case id twice", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([BASE, BASE]));
    const body = payload(await call("back_wages_summary", { state: "NY" }));
    expect(body.case_count).toBe(1);
    expect(body.total_back_wages).toBe(10);
    expect(body.retrieval.partial).toBe(true);
    expect(body.retrieval.issue).toMatch(/repeated/i);
  });
});

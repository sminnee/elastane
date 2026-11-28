import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { local } from "../src/index.js";

const sha256 = (body: string) => createHash("sha256").update(body).digest("hex");

// Records what reaches the app.
function app() {
  const seen: { method: string; body: string; extra: unknown }[] = [];
  const fetch = async (request: Request, extra?: unknown) => {
    seen.push({ method: request.method, body: await request.text(), extra });
    return new Response("ok");
  };
  return { seen, fetch: local(fetch) };
}

const url = "http://localhost/api/entries";

describe("local(fetch)", () => {
  for (const method of ["POST", "PUT"]) {
    it(`refuses a ${method} body with no x-amz-content-sha256`, async () => {
      const { seen, fetch } = app();
      const res = await fetch(new Request(url, { method, body: '{"a":1}' }));
      expect(res.status).toBe(403);
      expect(seen).toEqual([]);
    });

    it(`refuses a ${method} body with a wrong x-amz-content-sha256`, async () => {
      const { seen, fetch } = app();
      const headers = { "x-amz-content-sha256": sha256("something else") };
      const res = await fetch(new Request(url, { method, body: '{"a":1}', headers }));
      expect(res.status).toBe(403);
      expect(seen).toEqual([]);
    });

    it(`passes a ${method} body with the right x-amz-content-sha256 on unchanged`, async () => {
      const { seen, fetch } = app();
      const headers = { "x-amz-content-sha256": sha256('{"a":1}') };
      const res = await fetch(new Request(url, { method, body: '{"a":1}', headers }), "env");
      expect(res.status).toBe(200);
      expect(seen).toEqual([{ method, body: '{"a":1}', extra: "env" }]);
    });
  }

  it("passes other requests on unchanged", async () => {
    const { seen, fetch } = app();
    expect((await fetch(new Request(url))).status).toBe(200);
    expect((await fetch(new Request(url, { method: "DELETE" }))).status).toBe(200);
    expect((await fetch(new Request(url, { method: "PATCH", body: "x" }))).status).toBe(200);
    expect((await fetch(new Request(url, { method: "POST" }))).status).toBe(200);
    expect(seen.map((r) => r.method)).toEqual(["GET", "DELETE", "PATCH", "POST"]);
  });
});

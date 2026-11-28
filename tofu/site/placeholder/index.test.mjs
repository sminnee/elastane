import assert from "node:assert/strict";
import { test } from "node:test";
import { handler } from "./index.mjs";

test("every path answers 503 not deployed", async () => {
  for (const rawPath of ["/", "/api/entries", "/index.html"]) {
    const res = await handler({ version: "2.0", rawPath, requestContext: { http: { method: "GET", path: rawPath } } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body, "not deployed");
  }
});

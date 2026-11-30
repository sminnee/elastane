import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// CloudFront Functions have no exports: the runtime calls the top-level handler.
const code = readFileSync(new URL("./index.js", import.meta.url), "utf8");
const handler = vm.runInNewContext(`${code}\nhandler`);

test("each request passes through unchanged", () => {
  const request = { method: "GET", uri: "/posts/hello/", querystring: {}, headers: {}, cookies: {} };
  assert.equal(handler({ version: "1.0", request }), request);
});

import { createHash } from "node:crypto";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch } from "../src/client.js";

// What the global fetch received: the header and the bytes of the body.
async function send(input: RequestInfo | URL, init?: RequestInit) {
  let sent: Request | undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent = new Request(input, init);
    return new Response("ok");
  });
  const res = await fetch(input, init);
  expect(await res.text()).toBe("ok");
  const body = Buffer.from(await sent!.arrayBuffer());
  return { request: sent!, body, hash: sent!.headers.get("x-amz-content-sha256") };
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const url = "http://localhost/api/entries";

describe("elastane/client fetch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the request with the SHA-256 of a string body", async () => {
    const { request, body, hash } = await send(url, {
      method: "POST",
      body: '{"name":"Ann"}',
      headers: { "content-type": "application/json", "x-custom": "1" },
      credentials: "include",
    });
    expect({
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      credentials: request.credentials,
      body: body.toString(),
    }).toEqual({
      method: "POST",
      url,
      headers: { "content-type": "application/json", "x-custom": "1", "x-amz-content-sha256": hash },
      credentials: "include",
      body: '{"name":"Ann"}',
    });
    expect(hash).toBe(sha256('{"name":"Ann"}'));
  });

  it.each([
    ["bytes", () => new Uint8Array([0, 1, 2, 255]), Buffer.from([0, 1, 2, 255])],
    ["Blob", () => new Blob(["blob body"]), Buffer.from("blob body")],
    ["URLSearchParams", () => new URLSearchParams({ a: "1", b: "two" }), Buffer.from("a=1&b=two")],
  ] as const)("sends a %s body unchanged, with its SHA-256", async (_name, init, expected) => {
    const { body, hash } = await send(url, { method: "PUT", body: init() });
    expect(body).toEqual(expected);
    expect(hash).toBe(sha256(expected));
  });

  it("sends a FormData body with its boundary, and the SHA-256 of the bytes sent", async () => {
    const form = new FormData();
    form.append("name", "Ann");
    form.append("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
    const { request, body, hash } = await send(url, { method: "POST", body: form });
    expect(hash).toBe(sha256(body));
    const parsed = await new Request(url, { method: "POST", body, headers: request.headers }).formData();
    expect(parsed.get("name")).toBe("Ann");
    expect(await (parsed.get("file") as File).text()).toBe("hello");
  });

  it("sends the SHA-256 of the empty body when there is no body", async () => {
    const { request, hash } = await send(new Request(url));
    expect(request.method).toBe("GET");
    expect(hash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("bundles for the browser with no Node APIs", async () => {
    const result = await build({
      entryPoints: [new URL("../src/client.ts", import.meta.url).pathname],
      bundle: true,
      platform: "browser",
      write: false,
      logLevel: "silent",
    });
    expect(result.errors).toEqual([]);
    expect(result.outputFiles[0]!.text).not.toMatch(/node:|require\(/);
  });
});

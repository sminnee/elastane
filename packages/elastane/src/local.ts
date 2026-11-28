import { createHash } from "node:crypto";

const SIGNED_METHODS = new Set(["POST", "PUT"]);

/**
 * Wraps a fetch handler so that it behaves as the site does in AWS, for
 * `serve({ fetch: local(app.fetch) })` in dev. CloudFront signs a POST or
 * PUT to the function URL with the `x-amz-content-sha256` header that the
 * browser sends, so a body with a missing or wrong hash gets 403.
 */
export function local<A extends unknown[]>(
  fetch: (request: Request, ...args: A) => Response | Promise<Response>,
): (request: Request, ...args: A) => Promise<Response> {
  return async (request, ...args) => {
    if (SIGNED_METHODS.has(request.method) && request.body !== null) {
      const body = new Uint8Array(await request.clone().arrayBuffer());
      const expected = createHash("sha256").update(body).digest("hex");
      const actual = request.headers.get("x-amz-content-sha256")?.toLowerCase();
      if (body.length > 0 && actual !== expected) {
        return new Response(
          "Forbidden: x-amz-content-sha256 is missing or wrong. In AWS, CloudFront refuses this request. Send it with fetch from elastane/client.\n",
          { status: 403, headers: { "content-type": "text/plain" } },
        );
      }
    }
    return fetch(request, ...args);
  };
}

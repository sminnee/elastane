// Runs in the browser: no Node APIs.

/**
 * The global `fetch`, plus the header `x-amz-content-sha256`: the hex SHA-256
 * of the body. CloudFront needs it to sign a POST or PUT to the function URL.
 */
export async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  // The encoded bytes, so a FormData body keeps the boundary of its content-type.
  const body = await request.clone().arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", body);
  const headers = new Headers(request.headers);
  headers.set("x-amz-content-sha256", toHex(new Uint8Array(digest)));
  // A buffered body: a browser sends a stream body only with duplex "half".
  // The method decides, because Firefox has no Request.body.
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return globalThis.fetch(request, { headers, body: hasBody ? body : undefined });
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

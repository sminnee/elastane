// The function's code until the first `elastane deploy`.
export const handler = async () => ({
  statusCode: 503,
  headers: { "content-type": "text/plain" },
  body: "not deployed",
});

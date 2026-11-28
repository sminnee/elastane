// The DynamoDB JSON protocol, for the calls the transaction shim makes to
// dynalite. dynalite checks that a signature is present, not that it is valid.

export type Attributes = Record<string, unknown>;
export type Body = Record<string, unknown>;

export interface Reply {
  status: number;
  body: Body;
}

export type Call = (operation: string, body: Body) => Promise<Reply>;

export function caller(endpoint: string): Call {
  return async (operation, body) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${operation}`,
        "x-amz-date": "20000101T000000Z",
        authorization:
          "AWS4-HMAC-SHA256 Credential=local/20000101/us-east-1/dynamodb/aws4_request, SignedHeaders=host, Signature=local",
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Body };
  };
}

/** The error name of a reply, such as "ConditionalCheckFailedException". */
export function errorName(reply: Reply): string | undefined {
  if (reply.status < 400) return undefined;
  const type = String(reply.body.__type ?? "");
  return type.slice(type.lastIndexOf("#") + 1);
}

export function validationError(message: string): Reply {
  return { status: 400, body: { __type: "com.amazon.coral.validate#ValidationException", message } };
}

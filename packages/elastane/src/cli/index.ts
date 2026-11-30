#!/usr/bin/env node
import { parseArgs } from "node:util";
import { deploy } from "./deploy.js";

const USAGE = `usage: elastane deploy [--api <entry>] [--static <dir>] [--viewer-request <file.js>]

  --api <entry>               bundle the Lambda entry, which exports handler, and update SITE_FUNCTION_NAME
  --static <dir>              sync the directory to SITE_BUCKET
  --viewer-request <file.js>  update and publish the CloudFront Function SITE_VIEWER_REQUEST_FUNCTION
  Then invalidate SITE_DISTRIBUTION_ID.
`;

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command !== "deploy") {
    const help = command === undefined || command === "--help" || command === "-h";
    (help ? process.stdout : process.stderr).write(USAGE);
    process.exitCode = help ? 0 : 2;
    return;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      api: { type: "string" },
      static: { type: "string" },
      "viewer-request": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  await deploy({ api: values.api, static: values.static, viewerRequest: values["viewer-request"] });
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`elastane: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

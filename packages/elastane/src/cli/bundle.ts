import { build } from "esbuild";
import { zipSync } from "fflate";

/**
 * Bundles a Lambda entry and all its dependencies, the AWS SDK too, into a
 * zip that holds `index.mjs`. The runtime then calls `index.handler`.
 * `inputs` are the files in the bundle.
 */
export async function bundle(entry: string): Promise<{ zip: Uint8Array; inputs: string[] }> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    write: false,
    outfile: "index.mjs",
    legalComments: "none",
    // localDynamoDB() is for dev, and its LevelDB store is a native addon.
    external: ["dynalite", "classic-level"],
    // CommonJS dependencies call require(), which ESM does not have.
    banner: { js: "import { createRequire as __elastaneCreateRequire } from 'node:module'; const require = __elastaneCreateRequire(import.meta.url);" },
    logLevel: "warning",
    metafile: true,
  });
  const code = result.outputFiles.find((f) => f.path.endsWith("index.mjs"));
  if (!code) throw new Error(`esbuild wrote no index.mjs for ${entry}`);
  return { zip: zipSync({ "index.mjs": code.contents }, { level: 9 }), inputs: Object.keys(result.metafile.inputs) };
}

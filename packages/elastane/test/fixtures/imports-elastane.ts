// A Lambda entry that imports elastane, as one that uses local() would.
import { localDynamoDB } from "../../src/index.js";

export const handler = async () => typeof localDynamoDB;

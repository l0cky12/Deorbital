import { join, resolve } from "node:path";
import { openDb } from "../db/open.ts";
import { createSearch } from "./search.ts";

// Run with `npm run reindex`. Reads the same DEORBITAL_DATA_DIR as the server.
const dataDir = resolve(process.env.DEORBITAL_DATA_DIR ?? "data");
const db = openDb(join(dataDir, "app.db"));
console.log(`Deorbital: indexed ${createSearch(db).rebuild()} messages for search (data in ${dataDir})`);
db.close();

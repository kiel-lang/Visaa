/**
 * Check config/models.routing.json against the live AI Gateway catalog.
 * Exit 1 on any error. Run in CI and before every routing-table change.
 *
 *   npm run check:routing
 */
import { readFile } from "node:fs/promises";
import { checkRoutingTable, fetchCatalog } from "../lib/models/catalog";
import { RoutingTableSchema } from "../lib/models/schema";

const table = RoutingTableSchema.parse(
  JSON.parse(await readFile(new URL("../config/models.routing.json", import.meta.url), "utf8")),
);
const catalog = await fetchCatalog();
const issues = checkRoutingTable(table, catalog);

for (const i of issues) {
  console.log(`${i.severity === "error" ? "✗" : "!"} ${i.task}${i.model ? ` ${i.model}` : ""}: ${i.message}`);
}
const errors = issues.filter((i) => i.severity === "error").length;
console.log(`\n${Object.keys(table.tasks).length} tasks, ${catalog.length} catalog models, ${errors} errors, ${issues.length - errors} warnings`);
process.exit(errors ? 1 : 0);

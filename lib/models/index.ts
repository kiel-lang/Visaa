import rawTable from "@/config/models.routing.json";
import { RoutingTableSchema, type RoutingTable } from "./schema";

export * from "./schema";
export { resolveModel, type ResolvedModel } from "./router";
export { classifyChat, routeFromDecision, CHAT_ROUTABLE, type ChatRoute } from "./classify";

let cached: RoutingTable | undefined;

/** The routing table shipped with this release, parsed once. Throws if invalid. */
export function routingTable(): RoutingTable {
  cached ??= RoutingTableSchema.parse(rawTable);
  return cached;
}

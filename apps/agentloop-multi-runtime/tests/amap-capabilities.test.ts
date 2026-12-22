import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadMcpToolsFromConfigWithFactory, parseMcpServersConfig, planningCapabilitiesFromTools } from "@zhujun/agentloop";
import { resolveToolNamesForCapabilities } from "../../../packages/agentloop/dist/planning/step-execution-binding.js";

test("Amap declares independent business operations on one MCP connection", async () => {
  const file = new URL("../config/mcp-servers.example.json", import.meta.url);
  const server = parseMcpServersConfig(JSON.parse(await readFile(file, "utf8"))).servers.find(entry => entry.key === "amap-maps")!;
  // Discovery order need not match the declaration order.
  const operations = [
    ["maps_geo", "spatial_planning.geocode"],
    ["maps_distance", "spatial_planning.distance"],
    ["maps_direction_driving", "spatial_planning.route.driving"],
    ["maps_direction_walking", "spatial_planning.route.walking"],
    ["maps_direction_bicycling", "spatial_planning.route.bicycling"],
    ["maps_direction_transit_integrated", "spatial_planning.route.transit"],
    ["maps_regeocode", "spatial_planning.reverse_geocode"],
    ["maps_ip_location", "spatial_planning.ip_location"],
    ["maps_text_search", "spatial_planning.poi.search"],
    ["maps_around_search", "spatial_planning.poi.nearby"],
    ["maps_search_detail", "spatial_planning.poi.detail"],
    ["maps_schema_personal_map", "spatial_planning.itinerary_link"],
    ["maps_schema_navi", "spatial_planning.navigation_link"],
    ["maps_schema_take_taxi", "spatial_planning.taxi_link"],
    ["maps_weather", "weather.current"],
  ] as const;
  let connections = 0;
  const loaded = await loadMcpToolsFromConfigWithFactory({ servers: [server] }, {
    async create() {
      connections++;
      return {
        async request(method) {
          assert.equal(method, "tools/list");
          return { tools: operations.map(([name]) => ({
            name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true },
          })) };
        },
        async close() {},
      };
    },
  });
  try {
    assert.equal(connections, 1);
    assert.deepEqual(loaded.failedServers, []);
    const { tools } = loaded;
    assert.deepEqual(tools.map(tool => [tool.source?.toolName, tool.capabilities?.map(capability => capability.id)]),
      operations.map(([name, id]) => [name, [id]]));
    const names = new Set(tools.map(tool => tool.name));
    const bind = (ids: readonly string[], authorized = names) => resolveToolNamesForCapabilities(ids, authorized, tools, [server.key]);
    const name = (operation: string) => "mcp_amap_maps_" + operation;
    const catalog = planningCapabilitiesFromTools(tools);
    assert.deepEqual(catalog.filter(entry => entry.id !== "authorized_tool_use" && entry.sourceIds?.includes(server.key)).map(entry => entry.id),
      operations.map(([, id]) => id));
    const distance = "spatial_planning.distance";
    const geocode = "spatial_planning.geocode";
    const driving = "spatial_planning.route.driving";
    assert.deepEqual(bind([distance]), [name("maps_distance")]);
    assert.deepEqual(bind([driving]), [name("maps_direction_driving")]);
    assert.deepEqual(bind([driving, geocode, geocode]), [name("maps_geo"), name("maps_direction_driving")]);
    assert.deepEqual(bind([geocode, driving]), bind([driving, geocode]));
    assert.deepEqual(bind([driving, geocode], new Set([...names].filter(tool => tool !== name("maps_geo")))),
      [name("maps_direction_driving")]);
    assert.deepEqual(bind(["spatial_planning.route", "spatial_planning.navigation"]), []);
  } finally {
    assert.ok(loaded.close, "The MCP factory must provide a way to close the connection");
    await loaded.close();
  }
});

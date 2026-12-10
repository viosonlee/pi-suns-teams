import { BRIDGE_KEY, createRetirementBridge } from "./bridge.js";
// Public capability descriptors (plugins may declare descriptors without importing the host
// package). Keep this companion dependency-free so native import works from ~/.pi/agent.
const capability = (id, methods, version = 1) => Object.freeze({
 pluginId: "pi-web.host", id, version,
 parse(value) {
  if (value?.version !== version || methods.some(path => {
   const keys = path.split("."); let member = value;
   for (const key of keys) member = member?.[key];
   return typeof member !== "function";
  })) throw new Error(`Unsupported PI WEB ${id} capability v${version}`);
  return value;
 },
});
const PI_WEB_HOST_CATALOG_CAPABILITY = capability("catalog", ["projects.list", "workspaces.list", "sessions.list"]);
const PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY = capability("session-lifecycle", ["get", "archive", "delete", "close"], 2);
export default {
 apiVersion: 5,
 name: "Pi Teams child retirement",
 requires: [PI_WEB_HOST_CATALOG_CAPABILITY, PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY],
 activate({ lifetimeSignal }) {
  let bridge;
  return {
   start({ capabilities }) {
    if (globalThis[BRIDGE_KEY]) throw new Error("A retirement companion is already active");
    bridge = createRetirementBridge(capabilities.resolve(PI_WEB_HOST_CATALOG_CAPABILITY), capabilities.resolve(PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY), lifetimeSignal);
    globalThis[BRIDGE_KEY] = bridge;
   },
   dispose() { if (globalThis[BRIDGE_KEY] === bridge) delete globalThis[BRIDGE_KEY]; bridge = undefined; },
  };
 },
};

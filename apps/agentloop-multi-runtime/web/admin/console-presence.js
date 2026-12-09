import { badge } from "./console-ui.js";

export function clientPresenceMarkup(presence) {
  return [ ["web", "Web"], ["desktop", "Desktop"] ].map(([key, label]) => {
    const state = presence?.[key];
    return badge(`${label} ${typeof state?.online !== "boolean" ? "未知" : state.online ? "在线" : "离线"}`, state?.online === true ? "green" : "neutral");
  }).join(" ");
}

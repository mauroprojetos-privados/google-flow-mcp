import { FLOW_URL } from "./types.js";

export const FLOW_SECTIONS = {
  main: FLOW_URL,
  characters: `${FLOW_URL}/characters`,
  scenes: `${FLOW_URL}/scenes`,
  tools: `${FLOW_URL}/tools?tab=GALLERY`,
  gridArchitect: `${FLOW_URL}/tools/grid-architect`,
} as const;

export type FlowSection = keyof typeof FLOW_SECTIONS;

export function flowSectionUrl(section: FlowSection): string {
  return FLOW_SECTIONS[section];
}

export function canonicalFlowProjectUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const match = url.pathname.match(/^(.*\/tools\/flow\/project\/[^/]+)\/edit\/[^/]+\/?$/i);
    if (!match) return rawUrl;
    url.pathname = match[1]!;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return rawUrl;
  }
}


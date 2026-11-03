import { FLOW_URL } from "./types.js";

/**
 * Flow sections the MCP can open. Since Flow moved to flow.google.com, everything except the
 * home dashboard lives inside a project (`/project/<id>/...`), so sections are project-relative.
 * `scenes` has no route of its own: it is a filter opened from the project's sidebar.
 */
export const FLOW_SECTIONS = {
  main: { scope: "home" },
  project: { scope: "project", path: "" },
  characters: { scope: "project", path: "", sidebar: /characters$/i },
  newCharacter: { scope: "project", path: "/character" },
  scenes: { scope: "project", path: "", sidebar: /scenes$/i },
  tools: { scope: "project", path: "/tools" },
  createTool: { scope: "project", path: "/create-tool" },
  gridArchitect: { scope: "project", path: "/tools" },
} as const;

export type FlowSection = keyof typeof FLOW_SECTIONS;

/** True for the current Flow app and for the legacy labs.google URL that redirects to it. */
export function isFlowUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "flow.google.com") return true;
    return url.hostname === "labs.google" && /^\/fx(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/tools\/flow(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

const PROJECT_PATH = /^(.*?\/project\/[^/?#]+)(?:\/.*)?$/i;

/** The project id in a Flow project URL, or undefined outside a project. */
export function flowProjectId(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (!isFlowUrl(url.href)) return undefined;
    return url.pathname.match(/\/project\/([^/?#]+)/i)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The project workspace URL for any URL inside a project (asset editor, tools, character page),
 * keeping the legacy language prefix when present.
 */
export function canonicalFlowProjectUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (!isFlowUrl(url.href)) return rawUrl;
    const match = url.pathname.match(PROJECT_PATH);
    if (!match) return rawUrl;
    url.pathname = match[1]!;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return rawUrl;
  }
}

/** Absolute URL of a section. Project sections need the project's workspace URL. */
export function flowSectionUrl(section: FlowSection, projectUrl?: string): string {
  const definition = FLOW_SECTIONS[section];
  if (definition.scope === "home") return FLOW_URL;
  if (!projectUrl) throw new Error(`Flow section '${section}' requires an open project.`);
  return `${canonicalFlowProjectUrl(projectUrl)}${definition.path}`;
}

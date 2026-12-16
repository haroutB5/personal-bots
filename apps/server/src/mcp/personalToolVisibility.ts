/**
 * The registered T3 MCP tools a personal bot can see, by the same filter as
 * tools/list, tool_search and tool_call. tool_search's description is built
 * from it; PersonalToolRegistrations.test.ts checks it against the served tools.
 */
import type { Tool } from "effect/ai";

import type { McpPersonalBotScope } from "./McpInvocationContext.ts";
import { isToolListedForPersonalBot, TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { BotsToolkit } from "./toolkits/bots/tools.ts";
import { ConnectionsToolkit } from "./toolkits/connections/tools.ts";
import { DesktopImageToolkit, DesktopStandardToolkit } from "./toolkits/desktop/tools.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PersonalToolkit } from "./toolkits/personal/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

/**
 * Every toolkit `McpHttpServer.layer` registers apart from tool_search itself.
 * PersonalToolRegistrations.test.ts fails when this and the real registrations differ.
 */
export const REGISTERED_TOOLKITS: ReadonlyArray<{ readonly tools: Record<string, Tool.Any> }> = [
  PreviewStandardToolkit,
  PreviewSnapshotToolkit,
  OrchestratorToolkit,
  ThreadToolkit,
  WorkflowToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  FeedbackToolkit,
  EnvironmentToolkit,
  ThemeToolkit,
  HomeWidgetToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  IssuesToolkit,
  DeviceStandardToolkit,
  DeviceScreenshotToolkit,
  HtmlToolkit,
  MessageToolkit,
  BotsToolkit,
  PersonalToolkit,
  ConnectionsToolkit,
  DesktopStandardToolkit,
  DesktopImageToolkit,
];

export const registeredToolNames = (): ReadonlyArray<string> => [
  ...new Set(REGISTERED_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools))),
];

export interface PersonalToolVisibility {
  readonly bot: McpPersonalBotScope;
  readonly hasDevice: boolean;
  readonly hasPreview: boolean;
  /** A Claude bot (the "background-wait" capability). */
  readonly hasBackgroundWait: boolean;
}

/** The widest bot: a Claude lead in a group, with browser and device tools on. */
export const WIDEST_PERSONAL_VISIBILITY: PersonalToolVisibility = {
  bot: { isLead: true, isGroup: true },
  hasDevice: true,
  hasPreview: true,
  hasBackgroundWait: true,
};

/** The registered tools `tools/list` shows this bot, tool_search and tool_call included. */
export const personalVisibleToolNames = (
  visibility: PersonalToolVisibility,
): ReadonlyArray<string> => [
  ...registeredToolNames().filter((name) =>
    isToolListedForPersonalBot(name, visibility.bot, {
      hasDevice: visibility.hasDevice,
      hasPreview: visibility.hasPreview,
      hasBackgroundWait: visibility.hasBackgroundWait,
    }),
  ),
  TOOL_SEARCH,
  TOOL_CALL,
];

/** Families named as one glob; a family no visible tool matches is left out. */
const FAMILIES: ReadonlyArray<{ readonly glob: string; readonly purpose: string }> = [
  { glob: "preview_*", purpose: "browser" },
  { glob: "computer_*", purpose: "desktop" },
  { glob: "device_*", purpose: "emulators" },
  { glob: "*routine*", purpose: "schedules" },
  { glob: "*memory*", purpose: "memory" },
  { glob: "search_*", purpose: "web/Google/shopping" },
  { glob: "*connection*", purpose: "connected accounts" },
  { glob: "create_app*", purpose: "apps" },
  { glob: "html_*", purpose: "charts and visuals" },
  { glob: "*_bot*", purpose: "bots and their chats" },
  { glob: "*_task*", purpose: "delegated tasks" },
];

const globPattern = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9_]*")}$`);

/** Whether `glob` (a tool name, or a name with `*` wildcards) matches `name`. */
export const toolGlobMatches = (glob: string, name: string): boolean =>
  globPattern(glob).test(name);

/**
 * The search hint: each family that has a visible tool, then every other
 * visible tool by name, from the widest personal bot's list.
 */
export const toolSearchHint = (
  visible: ReadonlyArray<string> = personalVisibleToolNames(WIDEST_PERSONAL_VISIBILITY),
): string => {
  const searchable = visible.filter((name) => name !== TOOL_SEARCH && name !== TOOL_CALL);
  const families = FAMILIES.filter(({ glob }) =>
    searchable.some((name) => toolGlobMatches(glob, name)),
  );
  const loose = searchable.filter(
    (name) => !families.some(({ glob }) => toolGlobMatches(glob, name)),
  );
  return [...families.map(({ glob, purpose }) => `${glob} ${purpose}`), ...loose].join(", ");
};

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { MessageResolver } from "../../i18n/messages";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { buildHomeProjectScopes } from "../home/homeThreadList";

export function useNewTaskProjectScopes(
  projects: ReadonlyArray<EnvironmentProject>,
  messages: MessageResolver,
) {
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  return buildHomeProjectScopes(
    { projects, environmentId: null, projectGroupingMode: sidebarProjectGroupingMode },
    messages,
  );
}

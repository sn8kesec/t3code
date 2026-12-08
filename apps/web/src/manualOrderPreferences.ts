import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import { DEFAULT_SIDEBAR_PROJECT_SORT_ORDER } from "@t3tools/contracts/settings";
import { getClientSettings, persistClientSettingsPatch } from "./hooks/useSettings";
import { moveManualOrder } from "./manualOrder";
import { useUiStateStore } from "./uiStateStore";

export function saveProjectOrder(
  current: readonly string[],
  dragged: readonly string[],
  target: readonly string[],
) {
  const state = useUiStateStore.getState();
  const sort = getClientSettings().sidebarProjectSortOrder;
  state.reorderProjects(current, dragged, target);
  if (sort !== "manual") {
    useUiStateStore.setState({ previousProjectSort: sort });
    void persistClientSettingsPatch({ sidebarProjectSortOrder: "manual" });
  }
}

export function revealCreatedProject(project: Parameters<typeof getProjectOrderKey>[0]) {
  const key = getProjectOrderKey(project);
  const { sidebarProjectSortOrder } = getClientSettings();
  useUiStateStore.setState(({ projectOrder, sidebarProjectScopeKeys }) => ({
    projectOrder:
      sidebarProjectSortOrder === "manual"
        ? [key, ...projectOrder.filter((candidate) => candidate !== key)]
        : projectOrder,
    sidebarProjectScopeKeys:
      sidebarProjectScopeKeys.length > 0 && !sidebarProjectScopeKeys.includes(key)
        ? [key, ...sidebarProjectScopeKeys]
        : sidebarProjectScopeKeys,
  }));
}

export function resetProjectOrder() {
  const { previousProjectSort } = useUiStateStore.getState();
  useUiStateStore.setState({ projectOrder: [], previousProjectSort: null });
  void persistClientSettingsPatch({
    sidebarProjectSortOrder: previousProjectSort ?? DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  });
}

export function saveFolderThreadOrder(
  group: string,
  current: readonly string[],
  active: string,
  target: string,
) {
  const order = moveManualOrder(current, active, target);
  if (!order) return;
  useUiStateStore.setState((state) => ({
    folderThreadOrders: { ...state.folderThreadOrders, [group]: order },
  }));
}

export function resetFolderThreadOrder(group: string) {
  useUiStateStore.setState((state) => {
    const { [group]: _reset, ...folderThreadOrders } = state.folderThreadOrders;
    return { folderThreadOrders };
  });
}

export function saveThreadDetailsOrder(current: readonly string[], active: string, target: string) {
  const order = moveManualOrder(current, active, target);
  if (order) useUiStateStore.setState({ threadDetailsOrder: order });
}

export function resetThreadDetailsOrder() {
  useUiStateStore.setState({ threadDetailsOrder: [] });
}

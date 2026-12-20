import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import type { WorkspaceClient } from "../../client.js";

const LazyRoutineDialog = lazy(() =>
  import("./Routines.js").then((m) => ({ default: m.RoutineDialog })),
);

export type RoutineOpenTarget = { id: string } | { projectId: string };

export type RoutineNavigation = {
  openApp: () => void;
  openInWorkspace: (id: string) => void;
  selectedWorkspaceId: string | null;
  clearSelectedWorkspaceId: () => void;
  detail: (id: string) => void;
  create: (projectId: string) => void;
  discuss: (text: string) => void;
  openDocument: (id: string) => void;
  change: number;
  refresh: () => void;
};

const NavigationContext = createContext<RoutineNavigation | null>(null);

export const useRoutines = () => useContext(NavigationContext);

export function RoutineProvider({
  client,
  openApp,
  onDiscuss,
  onOpenDocument,
  children,
}: {
  client: WorkspaceClient;
  openApp: () => void;
  onDiscuss?: (text: string) => void;
  onOpenDocument?: (id: string) => void;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<{
    target: RoutineOpenTarget;
    identity: string;
  }>();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    null,
  );
  const [change, invalidate] = useState(0);
  const identity =
    client.boot!.csrfToken + ":" + client.conversationSearchGeneration;
  const refresh = useCallback(() => invalidate((v) => v + 1), []);
  const open = useCallback(
    (target: RoutineOpenTarget) => setOpened({ target, identity }),
    [identity],
  );
  const openInWorkspace = useCallback(
    (id: string) => {
      setSelectedWorkspaceId(id);
      setOpened(undefined);
      openApp();
    },
    [openApp],
  );
  const clearSelectedWorkspaceId = useCallback(
    () => setSelectedWorkspaceId(null),
    [],
  );
  const discuss = useCallback(
    (text: string) => {
      onDiscuss?.(text);
    },
    [onDiscuss],
  );
  const openDocument = useCallback(
    (id: string) => {
      onOpenDocument?.(id);
    },
    [onOpenDocument],
  );
  return (
    <NavigationContext.Provider
      value={{
        openApp,
        openInWorkspace,
        selectedWorkspaceId,
        clearSelectedWorkspaceId,
        detail: (id) => open({ id }),
        create: (projectId) => open({ projectId }),
        discuss,
        openDocument,
        change,
        refresh,
      }}
    >
      {children}
      {opened?.identity === identity && (
        <Suspense fallback={null}>
          <LazyRoutineDialog
            key={
              ("id" in opened.target ? opened.target.id : "new") + ":" + identity
            }
            client={client}
            target={opened.target}
            close={() => setOpened(undefined)}
          />
        </Suspense>
      )}
    </NavigationContext.Provider>
  );
}

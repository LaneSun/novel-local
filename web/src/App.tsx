// Root SPA router & shell: mounts Masthead, RebuildBanner, GlobalDropzone,
// and ImportPreviewModal outside /read/* while keeping preferences & SSE alive.

import {
  Navigate,
  Route,
  Router,
  type RouteSectionProps,
  useLocation,
} from "@solidjs/router";
import { Show, onCleanup, onMount } from "solid-js";
import { GlobalDropzone } from "./components/import/GlobalDropzone.tsx";
import { ImportPreviewModal } from "./components/import/ImportPreviewModal.tsx";
import { Masthead } from "./components/layout/Masthead.tsx";
import { RebuildBanner } from "./components/layout/RebuildBanner.tsx";
import { BookDetailPage } from "./routes/BookDetailPage.tsx";
import { LibraryPage } from "./routes/LibraryPage.tsx";
import { ReaderPage } from "./routes/ReaderPage.tsx";
import { SettingsPage } from "./routes/SettingsPage.tsx";
import { SyncCenterPage } from "./routes/SyncCenterPage.tsx";
import { usePrefs } from "./stores/prefs.ts";
import { useSyncStore } from "./stores/sync.ts";

function AppShell(props: RouteSectionProps) {
  const location = useLocation();
  const prefsStore = usePrefs();
  const syncStore = useSyncStore();

  const isReaderRoute = () => {
    const path = location.pathname || "";
    return path === "/read" || path.startsWith("/read/");
  };

  onMount(() => {
    void prefsStore.hydrateFromServer();
    syncStore.connect();
  });

  onCleanup(() => {
    syncStore.disconnect();
  });

  return (
    <div class="min-h-dvh bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <Show when={!isReaderRoute()}>
        <Masthead />
        <RebuildBanner />
        <GlobalDropzone />
      </Show>

      {props.children}

      <ImportPreviewModal />
    </div>
  );
}

export function App() {
  return (
    <Router root={AppShell}>
      <Route path="/" component={LibraryPage} />
      <Route path="/books/:bookKey" component={BookDetailPage} />
      <Route path="/read/:bookKey" component={ReaderPage} />
      <Route path="/sync" component={SyncCenterPage} />
      <Route path="/settings" component={SettingsPage} />
      <Route path="*" component={() => <Navigate href="/" />} />
    </Router>
  );
}

export default App;

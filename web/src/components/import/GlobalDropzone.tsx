// Window-level drag & drop anywhere outside the reader (/read/*).
// Drops .epub / .txt files into the shared library import modal.

import { Upload } from "lucide-solid";
import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { useLibraryStore } from "../../stores/library.ts";

export interface GlobalDropzoneProps {
  disabled?: boolean;
}

function onReaderRoute(): boolean {
  try {
    if (typeof location === "undefined") return false;
    const path = location.pathname || "";
    return path === "/read" || path.startsWith("/read/");
  } catch {
    return false;
  }
}

function hasFilePayload(event: DragEvent): boolean {
  const dt = event.dataTransfer;
  if (!dt) return false;
  const types = Array.from(dt.types ?? []);
  if (types.includes("Files")) return true;
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === "file") return true;
    }
  }
  return false;
}

function isAcceptedFile(file: File): boolean {
  return /\.(epub|txt)$/i.test(file.name ?? "");
}

export function GlobalDropzone(props: GlobalDropzoneProps) {
  const library = useLibraryStore();
  const [dragging, setDragging] = createSignal(false);
  let dragDepth = 0;

  const isBlocked = () =>
    props.disabled === true || onReaderRoute() || library.importModalOpen();

  const resetDrag = () => {
    dragDepth = 0;
    setDragging(false);
  };

  const onDragEnter = (event: DragEvent) => {
    if (!hasFilePayload(event)) return;
    if (isBlocked()) {
      resetDrag();
      return;
    }
    event.preventDefault();
    dragDepth++;
    setDragging(true);
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasFilePayload(event)) return;
    if (isBlocked()) {
      resetDrag();
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!dragging()) setDragging(true);
  };

  const onDragLeave = (event: DragEvent) => {
    if (!dragging()) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || event.relatedTarget === null) {
      resetDrag();
    }
  };

  const onDrop = (event: DragEvent) => {
    if (isBlocked()) {
      resetDrag();
      return;
    }
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) {
      resetDrag();
      return;
    }
    event.preventDefault();
    resetDrag();
    const accepted = files.find(isAcceptedFile);
    if (accepted) {
      library.openImportModal(accepted);
    }
  };

  onMount(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
  });

  onCleanup(() => {
    if (typeof window === "undefined") return;
    window.removeEventListener("dragenter", onDragEnter);
    window.removeEventListener("dragover", onDragOver);
    window.removeEventListener("dragleave", onDragLeave);
    window.removeEventListener("drop", onDrop);
    window.removeEventListener("dragend", resetDrag);
    window.removeEventListener("blur", resetDrag);
    resetDrag();
  });

  return (
    <Show when={dragging() && !isBlocked()}>
      <Portal>
        <div class="pointer-events-none fixed inset-0 z-[80] flex flex-col items-center justify-center gap-4 bg-[var(--bg-canvas)] px-6 text-center">
          <div
            class="h-px w-12 bg-[var(--ink-primary)]"
            aria-hidden="true"
          />
          <div class="text-[10px] uppercase tracking-[0.24em] text-[var(--ink-muted)]">
            Import
          </div>
          <Upload
            size={20}
            strokeWidth={1.5}
            class="shrink-0 text-[var(--ink-secondary)]"
            aria-hidden="true"
          />
          <div class="editorial-title text-[22px] font-medium text-[var(--ink-primary)] sm:text-[28px]">
            松开以导入 EPUB 或 TXT 书籍
          </div>
          <div class="text-[12px] text-[var(--ink-muted)]">
            文件将先在本地预览，确认后再写入书库
          </div>
        </div>
      </Portal>
    </Show>
  );
}

export default GlobalDropzone;

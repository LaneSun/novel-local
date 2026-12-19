// Inline multi-tag selector for a book's local folders. Toggling a chip calls
// onSave(folderIds) immediately; "+ 新建标签" creates a folder on the fly and
// auto-selects it.

import { Plus } from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  on,
  onMount,
  createSignal,
} from "solid-js";
import { useLibraryStore } from "../../stores/library.ts";

export interface FolderTagEditorProps {
  bookKey?: string;
  selected?: string[];
  selectedFolderIds?: string[];
  folderIds?: string[];
  folders?: string[];
  onSave: (folderIds: string[]) => void | Promise<void>;
  disabled?: boolean;
  class?: string;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

export function FolderTagEditor(props: FolderTagEditorProps) {
  const library = useLibraryStore();

  const incomingIds = () =>
    props.selected ?? props.selectedFolderIds ?? props.folderIds ??
      props.folders ?? [];

  const [selectedIds, setSelectedIds] = createSignal<string[]>([
    ...incomingIds(),
  ]);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const [newTitle, setNewTitle] = createSignal("");
  const [creating, setCreating] = createSignal(false);

  let saveSeq = 0;
  let inputRef: HTMLInputElement | undefined;

  onMount(() => {
    if (library.folders().length === 0) {
      void library.refreshFolders().catch(() => {});
    }
  });

  createEffect(
    on(
      () => incomingIds().join("\u0000"),
      () => {
        setSelectedIds([...incomingIds()]);
      },
    ),
  );

  createEffect(() => {
    if (adding() && inputRef) {
      inputRef.focus();
    }
  });

  async function persist(next: string[]): Promise<void> {
    const previous = selectedIds();
    setSelectedIds(next);
    setSaving(true);
    setError(null);
    const seq = ++saveSeq;
    try {
      await props.onSave(next);
    } catch (err) {
      if (seq !== saveSeq) return;
      setSelectedIds(previous);
      setError(errorMessage(err));
    } finally {
      if (seq === saveSeq) setSaving(false);
    }
  }

  function toggleFolder(folderId: string): void {
    if (props.disabled || saving() || creating()) return;
    const current = selectedIds();
    const next = current.includes(folderId)
      ? current.filter((id) => id !== folderId)
      : [...current, folderId];
    void persist(next);
  }

  async function submitNewFolder(event: Event): Promise<void> {
    event.preventDefault();
    if (creating() || saving() || props.disabled) return;
    const title = newTitle().trim();
    if (!title) {
      setError("请输入标签名称");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const folder = await library.createFolder(title);
      setNewTitle("");
      setAdding(false);
      const current = selectedIds();
      const next = current.includes(folder.id)
        ? current
        : [...current, folder.id];
      setCreating(false);
      await persist(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div class={`flex flex-col gap-2 ${props.class ?? ""}`}>
      <div class="flex flex-wrap items-center gap-1.5">
        <For each={library.folders()}>
          {(folder) => {
            const active = () => selectedIds().includes(folder.id);
            return (
              <button
                type="button"
                onClick={() => toggleFolder(folder.id)}
                disabled={props.disabled || saving() || creating()}
                aria-pressed={active()}
                class={`inline-flex items-center gap-1 px-2.5 py-1 text-[12px] transition-colors disabled:opacity-60 ${
                  active()
                    ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                    : "bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span>{folder.title}</span>
                <span
                  class={`tabular-nums text-[10px] ${
                    active() ? "opacity-70" : "text-[var(--ink-muted)]"
                  }`}
                >
                  {folder.count ?? 0}
                </span>
              </button>
            );
          }}
        </For>

        <Show when={library.folders().length === 0}>
          <span class="text-[12px] text-[var(--ink-muted)]">暂无标签</span>
        </Show>

        <Show when={!props.disabled}>
          <Show
            when={adding()}
            fallback={
              <button
                type="button"
                onClick={() => {
                  setAdding(true);
                  setError(null);
                }}
                disabled={saving() || creating()}
                class="inline-flex items-center gap-1 px-2 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-60"
              >
                <Plus
                  size={12}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>新建标签</span>
              </button>
            }
          >
            <form
              onSubmit={submitNewFolder}
              class="inline-flex items-center gap-1"
            >
              <input
                ref={inputRef}
                type="text"
                value={newTitle()}
                onInput={(event) => setNewTitle(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setAdding(false);
                    setNewTitle("");
                    setError(null);
                  }
                }}
                placeholder="新标签名称"
                maxLength={40}
                disabled={creating()}
                class="w-28 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
                aria-label="新标签名称"
              />
              <button
                type="submit"
                disabled={creating() || !newTitle().trim()}
                class="px-2 py-1 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-surface)] disabled:opacity-40"
              >
                {creating() ? "创建中…" : "添加"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAdding(false);
                  setNewTitle("");
                  setError(null);
                }}
                class="px-1.5 py-1 text-[12px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
              >
                取消
              </button>
            </form>
          </Show>
        </Show>
      </div>

      <Show when={saving()}>
        <span class="text-[11px] text-[var(--ink-muted)]">保存中…</span>
      </Show>
      <Show when={error()}>
        <span class="text-[11px]" style={{ "color": "var(--ink-sakura)" }}>
          {error()}
        </span>
      </Show>
    </div>
  );
}

export default FolderTagEditor;

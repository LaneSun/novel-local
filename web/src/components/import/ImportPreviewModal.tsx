// Two-step local import workflow:
//   Step 1 — pick or drop an EPUB / TXT file.
//   Step 2 — editable metadata + live TXT re-preview (encoding / split preset /
//            custom regex) via POST /api/import/preview with zero re-upload,
//            then commit to the library and navigate to the imported book.

import { A, useNavigate } from "@solidjs/router";
import { X } from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { Portal } from "solid-js/web";
import type {
  BookSummaryDto,
  ImportCommitRequest,
  ImportPreviewResponse,
} from "@shared/api.ts";
import type {
  BookLanguage,
  TxtSplitPreset,
} from "@shared/models.ts";
import { api, ApiClientError } from "../../lib/api_client.ts";
import { bindHotkeys } from "../../lib/hotkeys.ts";
import { useLibraryStore } from "../../stores/library.ts";

export interface ImportPreviewModalProps {
  open?: boolean;
  initialFile?: File | null;
  onClose?: () => void;
  onImported?: (book: BookSummaryDto) => void;
}

const SPLIT_PRESET_OPTIONS: { value: TxtSplitPreset; label: string }[] = [
  { value: "auto", label: "自动识别" },
  { value: "zh-standard", label: "中文标准章节" },
  { value: "jp-standard", label: "日文标准章节" },
  { value: "en-standard", label: "英文标准章节" },
  { value: "chunk-only", label: "仅按字数分块" },
  { value: "custom", label: "自定义正则" },
];

const LANGUAGE_OPTIONS: { value: BookLanguage; label: string }[] = [
  { value: "zh", label: "中文 (zh)" },
  { value: "ja", label: "日本語 (ja)" },
  { value: "en", label: "English (en)" },
  { value: "other", label: "其他 (other)" },
];

const INPUT_CLASS =
  "w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[13px] text-[var(--ink-primary)] outline-none transition-colors placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)] disabled:opacity-60";

function errorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

function isAcceptedFile(file: File): boolean {
  return /\.(epub|txt)$/i.test(file.name ?? "");
}

function isTxtSplitPreset(value: string): value is TxtSplitPreset {
  return value === "auto" || value === "zh-standard" ||
    value === "jp-standard" || value === "en-standard" ||
    value === "chunk-only" || value === "custom";
}

function parseCommaList(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of input.split(/[,，、]/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

type TxtPreview = NonNullable<ImportPreviewResponse["txt"]>;
type EpubPreview = NonNullable<ImportPreviewResponse["epub"]>;

function encodingOptions(txt: TxtPreview): string[] {
  const base = Array.isArray(txt.encodingCandidates)
    ? [...txt.encodingCandidates]
    : [];
  if (
    txt.effectiveEncoding &&
    !base.includes(txt.effectiveEncoding)
  ) {
    base.unshift(txt.effectiveEncoding);
  }
  return base;
}

function encodingLabel(encoding: string, detected: string): string {
  const upper = encoding.toUpperCase();
  return encoding === detected ? `${upper}（检测）` : upper;
}

function extraWarnings(preview: ImportPreviewResponse): string[] {
  return (preview.warnings ?? []).filter(
    (warning) => !/重复书籍|duplicate/i.test(warning),
  );
}

export function ImportPreviewModal(props: ImportPreviewModalProps) {
  const store = useLibraryStore();
  const navigate = useNavigate();

  const isOpen = () => props.open ?? store.importModalOpen();
  const incomingFile = () => props.initialFile ?? store.pendingImportFile();

  const [preview, setPreview] = createSignal<ImportPreviewResponse | null>(
    null,
  );
  const [uploading, setUploading] = createSignal(false);
  const [uploadingName, setUploadingName] = createSignal("");
  const [repreviewing, setRepreviewing] = createSignal(false);
  const [committing, setCommitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [dragOver, setDragOver] = createSignal(false);

  const [title, setTitle] = createSignal("");
  const [authorsInput, setAuthorsInput] = createSignal("");
  const [introduction, setIntroduction] = createSignal("");
  const [language, setLanguage] = createSignal<BookLanguage>("zh");
  const [selectedFolders, setSelectedFolders] = createSignal<string[]>([]);
  const [tagsInput, setTagsInput] = createSignal("");

  const [encodingOverride, setEncodingOverride] = createSignal<string | null>(
    null,
  );
  const [splitPreset, setSplitPreset] = createSignal<TxtSplitPreset>("auto");
  const [customRegex, setCustomRegex] = createSignal("");

  let sessionSeq = 0;
  let repreviewSeq = 0;
  let handledFile: File | null = null;
  let regexTimer: ReturnType<typeof setTimeout> | null = null;
  let fileInputRef: HTMLInputElement | undefined;
  let foldersRequested = false;

  const txtPreview = (): TxtPreview | null => {
    const current = preview();
    return current && current.format === "txt" && current.txt
      ? current.txt
      : null;
  };

  const epubPreview = (): EpubPreview | null => {
    const current = preview();
    return current && current.format === "epub" && current.epub
      ? current.epub
      : null;
  };

  function clearRegexTimer(): void {
    if (regexTimer !== null) {
      clearTimeout(regexTimer);
      regexTimer = null;
    }
  }

  function resetAll(): void {
    sessionSeq++;
    repreviewSeq++;
    clearRegexTimer();
    handledFile = null;
    setPreview(null);
    setUploading(false);
    setUploadingName("");
    setRepreviewing(false);
    setCommitting(false);
    setError(null);
    setDragOver(false);
    setTitle("");
    setAuthorsInput("");
    setIntroduction("");
    setLanguage("zh");
    setSelectedFolders([]);
    setTagsInput("");
    setEncodingOverride(null);
    setSplitPreset("auto");
    setCustomRegex("");
  }

  function close(force = false): void {
    if (committing() && !force) return;
    if (props.onClose) props.onClose();
    if (props.open === undefined || store.importModalOpen()) {
      store.closeImportModal();
    }
    resetAll();
  }

  function applyInitialPreview(res: ImportPreviewResponse): void {
    setPreview(res);
    setTitle(res.suggestedTitle ?? "");
    setAuthorsInput((res.suggestedAuthors ?? []).join(", "));
    setIntroduction(res.epub?.description ?? "");
    setLanguage(res.suggestedLanguage ?? "zh");
    setSelectedFolders([]);
    setTagsInput("");
    if (res.format === "txt" && res.txt) {
      setEncodingOverride(res.txt.effectiveEncoding || null);
      setSplitPreset(
        isTxtSplitPreset(res.txt.splitPreset) ? res.txt.splitPreset : "auto",
      );
      setCustomRegex(res.txt.customRegex ?? "");
    } else {
      setEncodingOverride(null);
      setSplitPreset("auto");
      setCustomRegex("");
    }
  }

  async function startPreview(file: File): Promise<void> {
    if (!isAcceptedFile(file)) {
      setError("仅支持 .epub 或 .txt 文件");
      return;
    }
    const seq = ++sessionSeq;
    repreviewSeq++;
    clearRegexTimer();
    setUploading(true);
    setUploadingName(file.name ?? "");
    setRepreviewing(false);
    setError(null);
    setDragOver(false);
    setPreview(null);
    try {
      const res = await api.previewImportFile(file);
      if (seq !== sessionSeq) return;
      applyInitialPreview(res);
    } catch (err) {
      if (seq !== sessionSeq) return;
      setError(errorMessage(err));
    } finally {
      if (seq === sessionSeq) setUploading(false);
    }
  }

  async function repreview(overrides?: {
    encodingOverride?: string | null;
    splitPreset?: TxtSplitPreset;
    customRegex?: string | null;
  }): Promise<void> {
    const current = preview();
    if (!current || current.format !== "txt") return;
    const nextEncoding = overrides?.encodingOverride !== undefined
      ? overrides.encodingOverride
      : encodingOverride();
    const nextPreset = overrides?.splitPreset !== undefined
      ? overrides.splitPreset
      : splitPreset();
    const rawRegex = overrides?.customRegex !== undefined
      ? overrides.customRegex
      : customRegex();
    const nextRegex = nextPreset === "custom"
      ? (rawRegex ?? "").trim() || null
      : null;
    if (nextPreset === "custom" && !nextRegex) {
      // Wait for a pattern instead of sending a request that cannot succeed.
      return;
    }
    const seq = ++repreviewSeq;
    setRepreviewing(true);
    setError(null);
    try {
      const res = await api.repreviewImport({
        importToken: current.importToken,
        encodingOverride: nextEncoding,
        splitPreset: nextPreset,
        customRegex: nextRegex,
      });
      if (seq !== repreviewSeq) return;
      setPreview(res);
    } catch (err) {
      if (seq !== repreviewSeq) return;
      setError(errorMessage(err));
    } finally {
      if (seq === repreviewSeq) setRepreviewing(false);
    }
  }

  function handleEncodingChange(value: string): void {
    const next = value || null;
    setEncodingOverride(next);
    clearRegexTimer();
    void repreview({ encodingOverride: next });
  }

  function handleSplitPresetChange(value: string): void {
    if (!isTxtSplitPreset(value)) return;
    setSplitPreset(value);
    clearRegexTimer();
    if (value === "custom" && !customRegex().trim()) {
      return;
    }
    void repreview({ splitPreset: value, customRegex: customRegex() });
  }

  function scheduleRegexRepreview(value: string): void {
    setCustomRegex(value);
    clearRegexTimer();
    if (splitPreset() !== "custom") return;
    regexTimer = setTimeout(() => {
      regexTimer = null;
      if (splitPreset() === "custom" && customRegex().trim()) {
        void repreview({ splitPreset: "custom", customRegex: value });
      }
    }, 450);
  }

  function flushRegexRepreview(): void {
    clearRegexTimer();
    if (splitPreset() === "custom" && customRegex().trim()) {
      void repreview({ splitPreset: "custom", customRegex: customRegex() });
    }
  }

  function toggleFolder(folderId: string): void {
    setSelectedFolders((prev) =>
      prev.includes(folderId)
        ? prev.filter((id) => id !== folderId)
        : [...prev, folderId]
    );
  }

  function onFileInputChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = "";
    if (file) void startPreview(file);
  }

  function onZoneDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  }

  function onZoneDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
  }

  function onZoneDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void startPreview(file);
  }

  async function handleCommit(): Promise<void> {
    const current = preview();
    if (!current || committing() || uploading() || repreviewing()) return;
    const cleanTitle = title().trim();
    if (!cleanTitle) {
      setError("请输入书名");
      return;
    }
    if (
      current.format === "txt" && splitPreset() === "custom" &&
      !customRegex().trim()
    ) {
      setError("自定义分章需要填写正则表达式");
      return;
    }
    setCommitting(true);
    setError(null);
    try {
      const req: ImportCommitRequest = {
        importToken: current.importToken,
        title: cleanTitle,
        authors: parseCommaList(authorsInput()),
        introduction: introduction().trim(),
        language: language(),
        folders: [...selectedFolders()],
        tags: parseCommaList(tagsInput()),
      };
      if (current.format === "txt") {
        req.encodingOverride = encodingOverride();
        req.splitPreset = splitPreset();
        req.customRegex = splitPreset() === "custom"
          ? (customRegex().trim() || null)
          : null;
      }
      const created = await api.commitImport(req);
      props.onImported?.(created);
      void store.refresh();
      void store.refreshFolders().catch(() => {});
      close(true);
      navigate(`/books/${encodeURIComponent(created.bookKey)}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCommitting(false);
    }
  }

  // Reset when the modal is externally closed.
  createEffect(
    on(
      isOpen,
      (open) => {
        if (!open) resetAll();
      },
      { defer: true },
    ),
  );

  // Preview a newly supplied file (GlobalDropzone or store-handoff).
  createEffect(() => {
    const open = isOpen();
    const file = incomingFile();
    if (!open) return;
    if (file && file !== handledFile) {
      handledFile = file;
      void startPreview(file);
    }
  });

  // Ensure folder list is available for the multi-toggle (at most once per open).
  createEffect(() => {
    if (!isOpen()) {
      foldersRequested = false;
      return;
    }
    if (foldersRequested) return;
    foldersRequested = true;
    if (store.folders().length === 0) {
      void store.refreshFolders().catch(() => {});
    }
  });

  // Body scroll lock while open.
  createEffect(() => {
    if (!isOpen()) return;
    if (typeof document === "undefined") return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    onCleanup(() => {
      document.body.style.overflow = previous;
    });
  });

  const unbindHotkeys = bindHotkeys(
    {
      escape: () => {
        if (isOpen() && !committing()) close();
      },
    },
    { ignoreEditable: false },
  );
  onCleanup(unbindHotkeys);

  return (
    <Show when={isOpen()}>
      <Portal>
        <div
          class="fixed inset-0 z-[60] flex items-stretch justify-center sm:items-center sm:p-6"
          role="presentation"
        >
          <div
            class="absolute inset-0 bg-black/30"
            onClick={() => close()}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="导入书籍"
            class="relative z-10 flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)] sm:h-auto sm:max-h-[90dvh] sm:max-w-[820px] sm:border sm:border-[var(--border-hairline)]"
          >
            <header class="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-4 sm:px-6">
              <div class="flex min-w-0 items-baseline gap-3">
                <h2 class="editorial-title shrink-0 text-[17px] font-medium">
                  导入书籍
                </h2>
                <Show when={preview()}>
                  {(pv) => (
                    <span class="hidden truncate text-[12px] text-[var(--ink-muted)] sm:inline">
                      {pv().originalFilename}
                    </span>
                  )}
                </Show>
              </div>
              <div class="flex shrink-0 items-center gap-1">
                <Show when={preview()}>
                  <button
                    type="button"
                    onClick={() => resetAll()}
                    disabled={committing() || uploading()}
                    class="px-2 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                  >
                    重新选择
                  </button>
                </Show>
                <button
                  type="button"
                  onClick={() => close()}
                  disabled={committing()}
                  class="inline-flex h-8 w-8 items-center justify-center text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                  aria-label="关闭"
                  title="关闭 (Esc)"
                >
                  <X
                    size={16}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </div>
            </header>

            <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <Show
                when={preview()}
                fallback={
                  <div class="p-4 sm:p-6">
                    <Show when={error()}>
                      <div
                        class="mb-4 bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
                        style={{
                          "border-left": "2px solid var(--ink-sakura)",
                          "color": "var(--ink-sakura)",
                        }}
                        role="alert"
                      >
                        {error()}
                      </div>
                    </Show>

                    <Show when={uploading()}>
                      <div class="flex flex-col items-center justify-center gap-3 bg-[var(--bg-surface)] px-4 py-14 text-center sm:py-20">
                        <div class="h-[2px] w-48 overflow-hidden bg-[var(--border-hairline)]">
                          <div class="hairline-indeterminate h-full w-1/3 bg-[var(--ink-primary)]" />
                        </div>
                        <div class="text-[13px] text-[var(--ink-secondary)]">
                          正在解析文件并生成预览…
                        </div>
                        <div class="text-[11px] text-[var(--ink-muted)]">
                          {uploadingName()}
                        </div>
                      </div>
                    </Show>

                    <Show when={!uploading()}>
                      <div
                        class={`flex flex-col items-center justify-center gap-4 border px-4 py-14 text-center transition-colors sm:py-20 ${
                          dragOver()
                            ? "border-solid border-[var(--ink-primary)] bg-[var(--bg-subtle)]"
                            : "border-dashed border-[var(--border-hairline)] bg-[var(--bg-surface)]"
                        }`}
                        onDragOver={onZoneDragOver}
                        onDragLeave={onZoneDragLeave}
                        onDrop={onZoneDrop}
                      >
                        <div class="text-[10px] uppercase tracking-[0.24em] text-[var(--ink-muted)]">
                          Import · Local Library
                        </div>
                        <div class="editorial-title text-[20px] font-medium text-[var(--ink-primary)] sm:text-[24px]">
                          拖放 EPUB 或 TXT 文件到此处
                        </div>
                        <div class="text-[12px] text-[var(--ink-muted)]">
                          或点击下方按钮选择文件
                        </div>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".epub,.txt"
                          class="hidden"
                          onChange={onFileInputChange}
                        />
                        <button
                          type="button"
                          onClick={() => fileInputRef?.click()}
                          class="bg-[var(--ink-primary)] px-4 py-2 text-[13px] font-medium text-[var(--bg-canvas)] transition-opacity hover:opacity-90"
                        >
                          选择 EPUB / TXT 文件
                        </button>
                        <div class="text-[11px] text-[var(--ink-muted)]">
                          文件仅在本机解析，预览确认后写入书库
                        </div>
                      </div>
                    </Show>
                  </div>
                }
              >
                {(pv) => (
                  <div class="flex flex-col gap-5 p-4 sm:p-6">
                    <Show when={error()}>
                      <div
                        class="bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
                        style={{
                          "border-left": "2px solid var(--ink-sakura)",
                          "color": "var(--ink-sakura)",
                        }}
                        role="alert"
                      >
                        {error()}
                      </div>
                    </Show>

                    <Show when={pv().duplicateBookKey}>
                      {(duplicateKey) => (
                        <div
                          class="bg-[var(--bg-surface)] px-3.5 py-3 text-[12px]"
                          style={{
                            "border-left": "2px solid var(--ink-sakura)",
                          }}
                        >
                          <div
                            class="font-medium"
                            style={{ "color": "var(--ink-sakura)" }}
                          >
                            检测到重复书籍（SHA-256 相同）
                          </div>
                          <div class="mt-1 text-[var(--ink-secondary)]">
                            书库中已存在同一文件：
                            <A
                              href={`/books/${
                                encodeURIComponent(duplicateKey())
                              }`}
                              onClick={() => close()}
                              class="underline decoration-[var(--border-hairline)] underline-offset-2 hover:text-[var(--ink-primary)]"
                            >
                              查看已有书籍
                            </A>
                          </div>
                          <div class="mt-1 text-[var(--ink-muted)]">
                            仍可继续导入，将作为独立副本保存。
                          </div>
                        </div>
                      )}
                    </Show>

                    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[12px] text-[var(--ink-muted)]">
                      <div class="flex min-w-0 items-center gap-2">
                        <span class="bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10px] uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
                          {pv().format === "epub" ? "EPUB" : "TXT"}
                        </span>
                        <span class="truncate text-[var(--ink-secondary)]">
                          {pv().originalFilename}
                        </span>
                      </div>
                      <div class="flex items-center gap-3 tabular-nums">
                        <span>{formatBytes(pv().fileSize)}</span>
                        <span
                          class="font-mono-editorial text-[10px]"
                          title={pv().sha256}
                        >
                          SHA-256 {pv().sha256.slice(0, 10)}…
                        </span>
                      </div>
                    </div>

                    <Show when={extraWarnings(pv()).length > 0}>
                      <ul class="flex flex-col gap-1 bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
                        <For each={extraWarnings(pv())}>
                          {(warning) => <li>· {warning}</li>}
                        </For>
                      </ul>
                    </Show>

                    {/* TXT live re-preview controls */}
                    <Show when={txtPreview()}>
                      {(txt) => (
                        <section class="flex flex-col gap-3">
                          <div class="grid gap-3 sm:grid-cols-2">
                            <label class="flex flex-col gap-1.5">
                              <span class="text-[12px] text-[var(--ink-secondary)]">
                                文本编码
                              </span>
                              <select
                                value={encodingOverride() ??
                                  txt().effectiveEncoding}
                                onChange={(event) =>
                                  handleEncodingChange(
                                    event.currentTarget.value,
                                  )}
                                disabled={repreviewing() || committing()}
                                class={INPUT_CLASS}
                              >
                                <For each={encodingOptions(txt())}>
                                  {(encoding) => (
                                    <option value={encoding}>
                                      {encodingLabel(
                                        encoding,
                                        txt().detectedEncoding,
                                      )}
                                    </option>
                                  )}
                                </For>
                              </select>
                            </label>
                            <label class="flex flex-col gap-1.5">
                              <span class="text-[12px] text-[var(--ink-secondary)]">
                                分章方式
                              </span>
                              <select
                                value={splitPreset()}
                                onChange={(event) =>
                                  handleSplitPresetChange(
                                    event.currentTarget.value,
                                  )}
                                disabled={repreviewing() || committing()}
                                class={INPUT_CLASS}
                              >
                                <For each={SPLIT_PRESET_OPTIONS}>
                                  {(option) => (
                                    <option value={option.value}>
                                      {option.label}
                                    </option>
                                  )}
                                </For>
                              </select>
                            </label>
                          </div>

                          <Show when={splitPreset() === "custom"}>
                            <label class="flex flex-col gap-1.5">
                              <span class="text-[12px] text-[var(--ink-secondary)]">
                                自定义分章正则
                              </span>
                              <input
                                type="text"
                                value={customRegex()}
                                onInput={(event) =>
                                  scheduleRegexRepreview(
                                    event.currentTarget.value,
                                  )}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    flushRegexRepreview();
                                  }
                                }}
                                placeholder="例如：^第[0-9一二三四五六七八九十百千]+[章回节].*$"
                                disabled={repreviewing() || committing()}
                                class={`${INPUT_CLASS} font-mono-editorial`}
                                aria-label="自定义分章正则"
                              />
                              <Show when={!customRegex().trim()}>
                                <span class="text-[11px] text-[var(--ink-muted)]">
                                  输入正则表达式后自动更新目录预览
                                </span>
                              </Show>
                            </label>
                          </Show>

                          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-[var(--ink-muted)]">
                            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                              <span>检测编码：{txt().detectedEncoding}</span>
                              <span>当前编码：{txt().effectiveEncoding}</span>
                              <span class="text-[var(--ink-secondary)]">
                                共 {txt().chapterCount} 章
                              </span>
                              <Show when={repreviewing()}>
                                <span class="animate-pulse text-[var(--ink-secondary)]">
                                  更新预览中…
                                </span>
                              </Show>
                            </div>
                            <Show when={txt().sampleToc.length > 0}>
                              <span>
                                目录预览（前 {txt().sampleToc.length} 节）
                              </span>
                            </Show>
                          </div>

                          <div class="grid gap-3 md:grid-cols-[1.05fr_0.95fr]">
                            <div
                              class={`bg-[var(--bg-surface)] p-3 transition-opacity ${
                                repreviewing() ? "opacity-60" : ""
                              }`}
                            >
                              <div class="mb-2 text-[10px] uppercase tracking-[0.16em] text-[var(--ink-muted)]">
                                正文节选 · 600 字
                              </div>
                              <pre class="max-h-[200px] overflow-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--ink-primary)]" style={{ "font-family": "var(--font-serif)" }}>
                                {txt().snippet}
                              </pre>
                            </div>

                            <div
                              class={`flex flex-col bg-[var(--bg-surface)] transition-opacity ${
                                repreviewing() ? "opacity-60" : ""
                              }`}
                            >
                              <div class="px-3 pb-2 pt-3 text-[10px] uppercase tracking-[0.16em] text-[var(--ink-muted)]">
                                章节预览
                              </div>
                              <div class="max-h-[200px] min-h-0 flex-1 overflow-y-auto px-3 pb-2">
                                <Show
                                  when={txt().sampleToc.length > 0}
                                  fallback={
                                    <div class="py-3 text-[12px] text-[var(--ink-muted)]">
                                      暂无目录条目
                                    </div>
                                  }
                                >
                                  <ol>
                                    <For each={txt().sampleToc}>
                                      {(item) => (
                                        <li class="flex items-baseline gap-2 border-b border-[var(--border-hairline)] py-1.5 text-[12px] last:border-b-0">
                                          <span class="w-7 shrink-0 tabular-nums text-[10px] text-[var(--ink-muted)]">
                                            {String(item.index + 1).padStart(
                                              2,
                                              "0",
                                            )}
                                          </span>
                                          <span class="min-w-0 flex-1 truncate text-[var(--ink-primary)]">
                                            {item.title}
                                          </span>
                                          <Show when={item.volumeTitle}>
                                            <span class="max-w-[40%] shrink-0 truncate text-[10px] text-[var(--ink-muted)]">
                                              {item.volumeTitle}
                                            </span>
                                          </Show>
                                        </li>
                                      )}
                                    </For>
                                  </ol>
                                </Show>
                              </div>
                            </div>
                          </div>
                        </section>
                      )}
                    </Show>

                    {/* EPUB metadata summary */}
                    <Show when={epubPreview()}>
                      {(epub) => (
                        <section class="flex flex-col gap-2 bg-[var(--bg-surface)] p-3.5 text-[12px]">
                          <div class="mb-1 text-[10px] uppercase tracking-[0.16em] text-[var(--ink-muted)]">
                            EPUB 信息
                          </div>
                          <div class="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
                            <div>
                              <span class="text-[var(--ink-muted)]">
                                Spine 节数：
                              </span>
                              <span class="tabular-nums text-[var(--ink-primary)]">
                                {epub().spineCount}
                              </span>
                            </div>
                            <div class="min-w-0">
                              <span class="text-[var(--ink-muted)]">
                                出版社：
                              </span>
                              <span class="text-[var(--ink-primary)]">
                                {epub().publisher || "—"}
                              </span>
                            </div>
                            <div class="min-w-0">
                              <span class="text-[var(--ink-muted)]">
                                封面：
                              </span>
                              <span class="text-[var(--ink-primary)]">
                                {pv().hasCover
                                  ? "已检测到封面"
                                  : "无封面（自动生成排版封面）"}
                              </span>
                            </div>
                          </div>
                          <Show when={epub().isVerticalRtl}>
                            <div
                              class="mt-1 text-[12px] text-[var(--ink-secondary)]"
                              style={{
                                "border-left": "2px solid var(--accent-brand)",
                                "padding-left": "10px",
                              }}
                            >
                              竖排右翻（Vertical RTL）作品：阅读器将自动适配竖排与翻页方向。
                            </div>
                          </Show>
                        </section>
                      )}
                    </Show>

                    {/* Shared editable metadata */}
                    <section class="flex flex-col gap-3.5">
                      <div class="grid gap-3 sm:grid-cols-2">
                        <label class="flex flex-col gap-1.5 sm:col-span-2">
                          <span class="text-[12px] text-[var(--ink-secondary)]">
                            书名
                          </span>
                          <input
                            type="text"
                            value={title()}
                            onInput={(event) =>
                              setTitle(event.currentTarget.value)}
                            disabled={committing()}
                            class={INPUT_CLASS}
                            placeholder="书名"
                          />
                        </label>
                        <label class="flex flex-col gap-1.5">
                          <span class="text-[12px] text-[var(--ink-secondary)]">
                            作者
                            <span class="text-[var(--ink-muted)]">
                              {" "}（逗号分隔）
                            </span>
                          </span>
                          <input
                            type="text"
                            value={authorsInput()}
                            onInput={(event) =>
                              setAuthorsInput(event.currentTarget.value)}
                            disabled={committing()}
                            class={INPUT_CLASS}
                            placeholder="作者1, 作者2"
                          />
                        </label>
                        <label class="flex flex-col gap-1.5">
                          <span class="text-[12px] text-[var(--ink-secondary)]">
                            语言
                          </span>
                          <select
                            value={language()}
                            onChange={(event) =>
                              setLanguage(
                                event.currentTarget.value as BookLanguage,
                              )}
                            disabled={committing()}
                            class={INPUT_CLASS}
                          >
                            <For each={LANGUAGE_OPTIONS}>
                              {(option) => (
                                <option value={option.value}>
                                  {option.label}
                                </option>
                              )}
                            </For>
                          </select>
                        </label>
                        <label class="flex flex-col gap-1.5 sm:col-span-2">
                          <span class="text-[12px] text-[var(--ink-secondary)]">
                            简介
                          </span>
                          <textarea
                            rows={3}
                            value={introduction()}
                            onInput={(event) =>
                              setIntroduction(event.currentTarget.value)}
                            disabled={committing()}
                            class={`${INPUT_CLASS} resize-y leading-relaxed`}
                            placeholder="可选：填写书籍简介"
                          />
                        </label>
                        <label class="flex flex-col gap-1.5 sm:col-span-2">
                          <span class="text-[12px] text-[var(--ink-secondary)]">
                            标签
                            <span class="text-[var(--ink-muted)]">
                              {" "}（逗号分隔）
                            </span>
                          </span>
                          <input
                            type="text"
                            value={tagsInput()}
                            onInput={(event) =>
                              setTagsInput(event.currentTarget.value)}
                            disabled={committing()}
                            class={INPUT_CLASS}
                            placeholder="奇幻, 悬疑, 轻小说"
                          />
                        </label>
                      </div>

                      <div class="flex flex-col gap-2">
                        <span class="text-[12px] text-[var(--ink-secondary)]">
                          本地标签夹
                        </span>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <For each={store.folders()}>
                            {(folder) => {
                              const active = () =>
                                selectedFolders().includes(folder.id);
                              return (
                                <button
                                  type="button"
                                  onClick={() => toggleFolder(folder.id)}
                                  disabled={committing()}
                                  aria-pressed={active()}
                                  class={`inline-flex items-center gap-1 px-2.5 py-1 text-[12px] transition-colors disabled:opacity-50 ${
                                    active()
                                      ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                                      : "bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                                  }`}
                                >
                                  <span>{folder.title}</span>
                                  <span
                                    class={`tabular-nums text-[10px] ${
                                      active()
                                        ? "opacity-70"
                                        : "text-[var(--ink-muted)]"
                                    }`}
                                  >
                                    {folder.count ?? 0}
                                  </span>
                                </button>
                              );
                            }}
                          </For>
                          <Show when={store.folders().length === 0}>
                            <span class="text-[12px] text-[var(--ink-muted)]">
                              暂无本地标签夹，可在书籍详情页创建
                            </span>
                          </Show>
                        </div>
                      </div>
                    </section>
                  </div>
                )}
              </Show>
            </div>

            <Show when={preview()}>
              {(pv) => (
                <footer class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] px-4 py-3 sm:px-6">
                  <div class="text-[11px] tabular-nums text-[var(--ink-muted)]">
                    {pv().format === "epub"
                      ? `EPUB · ${pv().epub?.spineCount ?? 0} 节`
                      : `TXT · ${pv().txt?.chapterCount ?? 0} 章`}
                    <span class="mx-2">·</span>
                    {formatBytes(pv().fileSize)}
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => close()}
                      disabled={committing()}
                      class="px-3 py-1.5 text-[13px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCommit()}
                      disabled={committing() || uploading() || repreviewing() ||
                        !title().trim()}
                      class="inline-flex items-center gap-2 bg-[var(--ink-primary)] px-4 py-2 text-[13px] font-medium text-[var(--bg-canvas)] transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                      {committing() ? "正在导入…" : "导入书库"}
                    </button>
                  </div>
                </footer>
              )}
            </Show>
          </div>
        </div>
      </Portal>
    </Show>
  );
}

export default ImportPreviewModal;

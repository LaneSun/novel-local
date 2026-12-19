// Keyboard shortcut binding for the reader and library UI.
// Supports canonical combo strings such as "mod+k", "shift+/", "escape", "j".

export type HotkeyHandler = (e: KeyboardEvent) => void;

export interface BindHotkeysOptions {
  /** Skip bindings while typing in inputs/textareas/contenteditable (default true). */
  ignoreEditable?: boolean;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  const anyTarget = target as unknown as {
    nodeType?: number;
    parentElement?: Element | null;
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };
  let element: Element | null = null;
  if (anyTarget.nodeType === 1) {
    element = target as unknown as Element;
  } else if (anyTarget.nodeType === 3) {
    element = anyTarget.parentElement ?? null;
  } else {
    return false;
  }
  if (!element) return false;

  const tag = (element.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;

  if ((element as HTMLElement).isContentEditable === true) return true;
  if (
    typeof element.getAttribute === "function" &&
    element.getAttribute("contenteditable") !== null
  ) {
    const attr = (element.getAttribute("contenteditable") ?? "").toLowerCase();
    if (attr !== "false") return true;
  }
  if (typeof element.closest === "function") {
    const ancestor = element.closest("[contenteditable]");
    if (ancestor) {
      const attr = (ancestor.getAttribute("contenteditable") ?? "")
        .toLowerCase();
      if (attr !== "false") return true;
    }
  }
  return false;
}

function normalizeKeyName(raw: string): string {
  const key = raw.toLowerCase();
  switch (key) {
    case "esc":
      return "escape";
    case " ":
    case "spacebar":
    case "space":
      return "space";
    case "return":
      return "enter";
    case "del":
      return "delete";
    case "up":
      return "arrowup";
    case "down":
      return "arrowdown";
    case "left":
      return "arrowleft";
    case "right":
      return "arrowright";
    default:
      return key;
  }
}

interface ParsedBinding {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

function parseBinding(binding: string): ParsedBinding | null {
  const trimmed = binding.trim();
  if (!trimmed) return null;
  const rawParts = trimmed === "+"
    ? ["+"]
    : trimmed.split("+").map((part) => part.trim()).filter(Boolean);
  if (rawParts.length === 0) return null;

  const parsed: ParsedBinding = {
    mod: false,
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
    key: "",
  };
  for (const rawPart of rawParts) {
    const part = rawPart.toLowerCase();
    if (part === "mod") parsed.mod = true;
    else if (part === "ctrl" || part === "control") parsed.ctrl = true;
    else if (part === "alt" || part === "option") parsed.alt = true;
    else if (part === "shift") parsed.shift = true;
    else if (
      part === "meta" || part === "cmd" || part === "command" ||
      part === "super" || part === "win"
    ) {
      parsed.meta = true;
    } else {
      parsed.key = normalizeKeyName(rawPart);
    }
  }
  if (!parsed.key) {
    const last = rawParts[rawParts.length - 1];
    parsed.key = normalizeKeyName(last);
  }
  return parsed.key ? parsed : null;
}

function canonicalCombo(parsed: ParsedBinding): string {
  const parts: string[] = [];
  if (parsed.mod) parts.push("mod");
  if (parsed.ctrl) parts.push("ctrl");
  if (parsed.alt) parts.push("alt");
  if (parsed.shift) parts.push("shift");
  if (parsed.meta) parts.push("meta");
  parts.push(parsed.key);
  return parts.join("+");
}

function isMacPlatform(): boolean {
  try {
    if (typeof navigator === "undefined") return false;
    const platform = navigator.platform ?? "";
    const ua = navigator.userAgent ?? "";
    return /mac|iphone|ipad|ipod/i.test(platform) || /Macintosh/i.test(ua);
  } catch {
    return false;
  }
}

function eventCombos(e: KeyboardEvent, mac: boolean): string[] {
  const key = normalizeKeyName(e.key || "");
  if (!key) return [];
  const combos: string[] = [];

  const directMods: string[] = [];
  if (e.ctrlKey) directMods.push("ctrl");
  if (e.altKey) directMods.push("alt");
  if (e.shiftKey) directMods.push("shift");
  if (e.metaKey) directMods.push("meta");
  combos.push([...directMods, key].join("+"));

  const primaryDown = mac ? e.metaKey : e.ctrlKey;
  const modMods: string[] = [];
  if (primaryDown) {
    modMods.push("mod");
    if (mac && e.ctrlKey) modMods.push("ctrl");
    if (e.altKey) modMods.push("alt");
    if (e.shiftKey) modMods.push("shift");
    if (!mac && e.metaKey) modMods.push("meta");
    combos.push([...modMods, key].join("+"));
  }

  // Shifted symbol keys (e.g. "?" arrives as shift+?) should still match "?".
  if (e.shiftKey && key.length === 1 && !/[a-z]/.test(key)) {
    const noShiftDirect = directMods.filter((m) => m !== "shift");
    const noShiftCombo = [...noShiftDirect, key].join("+");
    if (!combos.includes(noShiftCombo)) combos.push(noShiftCombo);
    if (primaryDown) {
      const noShiftMod = modMods.filter((m) => m !== "shift");
      const modNoShift = [...noShiftMod, key].join("+");
      if (!combos.includes(modNoShift)) combos.push(modNoShift);
    }
  }

  return combos;
}

export function bindHotkeys(
  bindings: Record<string, HotkeyHandler>,
  options?: BindHotkeysOptions,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ignoreEditable = options?.ignoreEditable !== false;
  const table = new Map<string, HotkeyHandler[]>();

  for (const [rawCombo, handler] of Object.entries(bindings)) {
    if (typeof handler !== "function") continue;
    const parsed = parseBinding(rawCombo);
    if (!parsed) continue;
    const combo = canonicalCombo(parsed);
    const list = table.get(combo);
    if (list) list.push(handler);
    else table.set(combo, [handler]);
  }

  if (table.size === 0) return () => {};

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.key === "Process") return;
    if (ignoreEditable && isEditableTarget(e.target)) return;
    const combos = eventCombos(e, isMacPlatform());
    if (combos.length === 0) return;
    const called = new Set<HotkeyHandler>();
    for (const combo of combos) {
      const handlers = table.get(combo);
      if (!handlers) continue;
      for (const handler of handlers) {
        if (called.has(handler)) continue;
        called.add(handler);
        handler(e);
      }
    }
  };

  window.addEventListener("keydown", onKeyDown);
  return () => {
    window.removeEventListener("keydown", onKeyDown);
  };
}

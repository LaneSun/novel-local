// Fullscreen helpers for the reader with vendor-prefixed WebKit fallbacks.
// Pure browser API wrappers so UI components stay declarative.

interface WebkitFullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitFullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

function fullscreenDocument(): WebkitFullscreenDocument | null {
  if (typeof document === "undefined") return null;
  return document as WebkitFullscreenDocument;
}

export function getFullscreenElement(): Element | null {
  const doc = fullscreenDocument();
  if (!doc) return null;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export function isFullscreenSupported(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.documentElement as WebkitFullscreenElement | null;
  if (!el) return false;
  return typeof el.requestFullscreen === "function" ||
    typeof el.webkitRequestFullscreen === "function";
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(display-mode: standalone)").matches) return true;
      if (window.matchMedia("(display-mode: fullscreen)").matches) return true;
    } catch {
      // Ignore matchMedia failures in unusual environments.
    }
  }
  return false;
}

export async function requestReaderFullscreen(
  el?: HTMLElement,
): Promise<boolean> {
  if (typeof document === "undefined") return false;
  const target = (el ?? document.documentElement) as WebkitFullscreenElement;
  if (!target) return false;
  try {
    if (typeof target.requestFullscreen === "function") {
      try {
        await Promise.resolve(
          target.requestFullscreen({ navigationUI: "hide" }),
        );
      } catch {
        await Promise.resolve(target.requestFullscreen());
      }
      return getFullscreenElement() !== null;
    }
    if (typeof target.webkitRequestFullscreen === "function") {
      await Promise.resolve(target.webkitRequestFullscreen());
      return getFullscreenElement() !== null;
    }
  } catch {
    return false;
  }
  return false;
}

export async function exitReaderFullscreen(): Promise<boolean> {
  const doc = fullscreenDocument();
  if (!doc) return false;
  if (getFullscreenElement() === null) return true;
  try {
    if (typeof doc.exitFullscreen === "function") {
      await Promise.resolve(doc.exitFullscreen());
    } else if (typeof doc.webkitExitFullscreen === "function") {
      await Promise.resolve(doc.webkitExitFullscreen());
    } else {
      return false;
    }
  } catch {
    return false;
  }
  return getFullscreenElement() === null;
}

export function subscribeFullscreenChange(
  cb: (active: boolean) => void,
): () => void {
  const doc = fullscreenDocument();
  if (!doc) return () => {};
  const handler = () => cb(getFullscreenElement() !== null);
  doc.addEventListener("fullscreenchange", handler);
  doc.addEventListener("webkitfullscreenchange", handler);
  return () => {
    doc.removeEventListener("fullscreenchange", handler);
    doc.removeEventListener("webkitfullscreenchange", handler);
  };
}

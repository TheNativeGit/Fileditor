import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";

// Configure Monaco to run 100% locally via bundled Vite Web Workers (offline & GDPR-clean, no CDN)
(self as any).MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === "json") {
      return new jsonWorker();
    }
    if (label === "html" || label === "xml") {
      return new htmlWorker();
    }
    return new editorWorker();
  }
};

loader.config({ monaco });

/**
 * Ensures Monaco Editor re-measures font metrics once bundled webfonts
 * (such as JetBrains Mono) finish loading, preventing word-wrap from
 * calculating line breaks using narrower fallback font metrics and clipping
 * text behind the scrollbar.
 */
if (typeof document !== "undefined" && "fonts" in document) {
  const remeasure = () => {
    try {
      monaco.editor.remeasureFonts();
    } catch {
      // Ignore if Monaco is not yet initialized
    }
  };

  // Eagerly kick off JetBrains Mono font loading so metrics are ready ASAP
  Promise.allSettled([
    document.fonts.load('400 13px "JetBrains Mono"'),
    document.fonts.load('500 13px "JetBrains Mono"'),
    document.fonts.load('700 13px "JetBrains Mono"')
  ]).then(remeasure);

  document.fonts.ready.then(remeasure);
  document.fonts.addEventListener?.("loadingdone", remeasure);
}

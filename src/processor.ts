import type {
  App,
  EmbedCache,
  HeadingCache,
  MarkdownView,
  TAbstractFile,
  TFile,
} from "obsidian";
import { filterSection, getFileData, isHeadingSectionEmbed, resolveEmbedData } from "./embedData";
import {
  findMatchingHeading,
  noteDisplayName,
  splitLinktext,
} from "./embedTargets";
import {
  headingLevelFromClasses,
  headingLevelFromTagName,
  headingLevelFromText,
  shiftHeadingLevel,
} from "./headingMath";
import { HeadingAtLine, nearestPrecedingHeadingLevel, parseHeadingLines } from "./headingSource";
import {
  FILENAME_HEADING_TARGET_LINE,
  OUTLINE_KEY_ATTRIBUTE,
  makeOutlineKey,
} from "./outlineKeys";

export const ORIGINAL_LEVEL_ATTRIBUTE = "data-aeih-original-level";
const SHIFT_ATTRIBUTE = "data-aeih-shift";
const FILENAME_HEADING_ATTRIBUTE = "data-aeih-filename-heading";
const FILENAME_HEADING_CLASS = "aeih-filename-heading";

/**
 * Better Export PDF renders a document title as `<h1 class="__title__">`
 * before the note body. It is not part of the note's heading hierarchy, so it
 * must not become the parent level of the first embed.
 */
const EXPORT_TITLE_CLASS = "__title__";

const HEADING_SELECTOR = "h1,h2,h3,h4,h5,h6";
const EMBED_SELECTOR = ".markdown-embed";
const EMBED_CONTENT_SELECTOR = ".markdown-embed-content";
const PREVIEW_ROOT_SELECTOR = ".markdown-preview-view";
const CM_ROOT_SELECTOR = ".cm-content";
const RENDERED_ROOT_SELECTOR = ".markdown-rendered";
const TRACKED_SELECTOR = `[${ORIGINAL_LEVEL_ATTRIBUTE}], [${SHIFT_ATTRIBUTE}]`;

export interface HeadingShiftSettings {
  enabled: boolean;
  livePreview: boolean;
  /** Add the embedded note's filename as a heading. Requires `enabled`. */
  filenameAsHeading: boolean;
}

interface CodeMirrorViewLike {
  posAtDOM(node: Node, offset?: number): number;
  state: {
    doc: {
      lineAt(position: number): { number: number; from?: number };
    };
  };
}

/**
 * The source-note context for one rendered heading scope.
 *
 * The root note's scope is untracked. Each embed creates a new scope with the
 * target note's metadata so rendered heading elements can be matched back to
 * their cache entries and given stable outline keys.
 */
interface HeadingScopeContext {
  isRoot: boolean;
  rootPath: string | null;
  sourcePath: string | null;
  embedPath: number[];
  headings: HeadingCache[] | null;
  cursor: { value: number };
  /**
   * Source heading positions for this scope. Reading View may virtualize the
   * heading above an embed out of the DOM, so this is used to compute the
   * embed's parent level from source instead of the visible DOM.
   */
  sourceHeadings?: HeadingAtLine[] | null;
  /** Resolvable note embeds in this scope, in source order. */
  noteEmbeds?: EmbedCache[] | null;
  /** Cursor for matching rendered nested embeds to their source entries. */
  embedCursor?: { value: number };
  /** Source line for top-level Reading View embeds, when the renderer exposes it. */
  embedLines?: Map<HTMLElement, number>;
}

interface SourceIndex {
  doc: CodeMirrorViewLike["state"]["doc"];
  path: string;
  headings: HeadingAtLine[];
  lines: Map<number, Array<{ col: number; index: number }>>;
}

interface LivePreviewEmbedInfo {
  level: number;
  /** Index in the note's metadata embed list, so keys match the outline. */
  index: number;
}

interface PreviewSectionLike {
  start?: { line?: number; col?: number; offset?: number } | null;
  level?: number;
  el?: HTMLElement | null;
}

interface PreviewRendererLike {
  sections?: PreviewSectionLike[];
}

function isElement(value: unknown): value is HTMLElement {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { nodeType?: number }).nodeType === 1
  );
}

function isMarkdownEmbed(element: HTMLElement): boolean {
  return element.classList.contains("markdown-embed");
}

/** The synthetic document title added by Better Export PDF, not a note heading. */
function isExportTitle(element: HTMLElement): boolean {
  return element.classList.contains(EXPORT_TITLE_CLASS);
}

/**
 * Narrow an abstract vault entry to a file. TFolder has no `extension`
 * property, so this is equivalent to `instanceof TFile` without needing the
 * Obsidian runtime class (which is unavailable in unit tests).
 */
function isFileEntry(file: TAbstractFile | null): file is TFile {
  return !!file && "extension" in file;
}

/**
 * Walk ancestors and return the outermost element with the requested class.
 * An embedded note may contain its own `.markdown-preview-view` element, so
 * always processing the outermost one keeps the parent note as the root.
 */
function outermostWithClass(element: HTMLElement, className: string): HTMLElement | null {
  let current: HTMLElement | null = element;
  let outermost: HTMLElement | null = null;

  while (current) {
    if (current.classList.contains(className)) {
      outermost = current;
    }
    current = current.parentElement;
  }

  return outermost;
}

/**
 * Find the top-level rendered note that contains `element`. This is the
 * coordinate system used to decide how much an embed must be shifted.
 */
export function findRenderRoot(element: HTMLElement): HTMLElement | null {
  const preview = outermostWithClass(element, "markdown-preview-view");
  if (preview && !preview.closest(EMBED_CONTENT_SELECTOR)) {
    return preview;
  }

  const codeMirrorRoot = element.closest<HTMLElement>(CM_ROOT_SELECTOR);
  if (codeMirrorRoot && !codeMirrorRoot.closest(EMBED_CONTENT_SELECTOR)) {
    return codeMirrorRoot;
  }

  const rendered = outermostWithClass(element, "markdown-rendered");
  if (rendered && !rendered.closest(EMBED_CONTENT_SELECTOR)) {
    return rendered;
  }

  return null;
}

/**
 * Find a detached print root that contains `element`, if any.
 *
 * Better Export PDF renders into `.print` outside every workspace leaf. It
 * reads heading anchors and builds PDF bookmarks synchronously right after
 * `MarkdownRenderer.postProcess` resolves, before the next animation frame.
 * Print roots therefore have to be processed immediately. This also covers
 * elements inside an embed, where `findRenderRoot()` deliberately returns null
 * so the parent note stays the coordinate system.
 */
export function findPrintRoot(element: HTMLElement): HTMLElement | null {
  if (!element.closest(".print") || element.closest(".workspace-leaf")) {
    return null;
  }

  return outermostWithClass(element, "markdown-preview-view");
}

function directEmbedContent(embed: HTMLElement): HTMLElement | null {
  for (const child of Array.from(embed.children)) {
    if (isElement(child) && child.classList.contains("markdown-embed-content")) {
      return child;
    }
  }

  return null;
}

/**
 * Applies the heading shift to the rendered DOM. It never writes to the vault,
 * so embedded notes are left untouched on disk.
 */
export class EmbedHeadingProcessor {
  private readonly observers = new Map<HTMLElement, MutationObserver>();
  private readonly pending = new Map<HTMLElement, { targets: Set<HTMLElement> | null }>();
  private readonly sources = new WeakMap<HTMLElement, SourceIndex>();
  /**
   * Source path for roots that are not inside a workspace leaf. Better Export
   * PDF renders a detached print root, so `findMarkdownView()` cannot find its
   * file; the post-processor context supplies the path instead.
   */
  private readonly sourcePaths = new Map<HTMLElement, string>();
  private destroyed = false;

  constructor(
    private readonly app: App,
    private readonly getSettings: () => HeadingShiftSettings,
  ) {}

  schedule(root: HTMLElement, sourcePath?: string, immediate = false, element?: HTMLElement): void {
    if (this.destroyed) {
      return;
    }

    if (!root.isConnected) {
      this.disconnectRoot(root);
      return;
    }

    if (sourcePath) {
      this.sourcePaths.set(root, sourcePath);
    }

    this.ensureObserver(root);

    // Exporters read the headings synchronously after post-processing.
    if (immediate) {
      this.pending.delete(root);
      this.flush(root);
      return;
    }

    const target = element && root.matches(CM_ROOT_SELECTOR)
      ? this.outerEmbed(root, element) : null;
    const batch = this.pending.get(root);
    if (batch) {
      if (!target) batch.targets = null;
      else batch.targets?.add(target);
      return;
    }

    // Wait for CodeMirror to finish mounting widgets before using posAtDOM.
    const next = { targets: target ? new Set([target]) : null };
    this.pending.set(root, next);
    queueMicrotask(() => {
      if (this.pending.get(root) !== next) return;
      this.pending.delete(root);
      this.flush(root, next.targets);
    });
  }

  private outerEmbed(root: HTMLElement, node: Node): HTMLElement | null {
    if (!isElement(node) || !root.contains(node)) return null;
    let outer: HTMLElement | null = null;
    for (let el: HTMLElement | null = node; el && el !== root; el = el.parentElement) {
      if (isMarkdownEmbed(el)) outer = el;
    }
    return outer;
  }

  // Structural changes outside a widget can affect sibling outline indices.
  // Only additions consisting of new widgets can safely use the fast path.
  private collectChanges(root: HTMLElement, records: MutationRecord[], targets: Set<HTMLElement>): boolean {
    for (const record of records) {
      if (!this.isRelevantMutation(record)) continue;
      const owner = this.outerEmbed(root, record.target);
      if (owner) {
        targets.add(owner);
        continue;
      }
      if (record.removedNodes.length || !record.addedNodes.length) return false;
      for (const node of Array.from(record.addedNodes)) {
        if (!isElement(node) || !root.contains(node)) return false;
        if (isMarkdownEmbed(node)) targets.add(node);
        else {
          const embeds = node.querySelectorAll<HTMLElement>(EMBED_SELECTOR);
          if (!embeds.length) return false;
          for (const embed of Array.from(embeds)) {
            targets.add(this.outerEmbed(root, embed) ?? embed);
          }
        }
      }
    }
    return true;
  }

  private flush(root: HTMLElement, targets: Set<HTMLElement> | null = null): void {
    try {
      const queued = this.observers.get(root)?.takeRecords() ?? [];
      if (!targets || !this.collectChanges(root, queued, targets) ||
          !this.refreshTargets(root, targets)) {
        this.refresh(root);
      }
      // The synchronous walk covers queued changes and generates its
      // own childList records when inserting or replacing headings.
      this.observers.get(root)?.takeRecords();
    } catch (error) {
      console.error("Seamless Note Embed: failed to update a note", error);
    }
  }

  refresh(root: HTMLElement, sourcePath?: string): void {
    if (this.destroyed) {
      return;
    }

    if (!root.isConnected) {
      this.disconnectRoot(root);
      return;
    }

    if (sourcePath) {
      this.sourcePaths.set(root, sourcePath);
    }

    this.sources.delete(root);
    const settings = this.getSettings();
    if (!settings.enabled) {
      this.restoreWithin(root);
      return;
    }

    if (root.classList.contains("cm-content")) {
      if (settings.livePreview) {
        this.processLivePreview(root);
      } else {
        this.restoreWithin(root);
      }
      return;
    }

    this.processReadingView(root);
  }

  refreshAll(): void {
    if (!this.getSettings().enabled) {
      this.restoreAll();
      return;
    }

    this.pruneDisconnectedRoots();
    const roots = new Set<HTMLElement>();

    for (const preview of Array.from(document.querySelectorAll<HTMLElement>(PREVIEW_ROOT_SELECTOR))) {
      const root = outermostWithClass(preview, "markdown-preview-view");
      if (root && !root.closest(EMBED_CONTENT_SELECTOR)) {
        roots.add(root);
      }
    }

    for (const root of Array.from(document.querySelectorAll<HTMLElement>(CM_ROOT_SELECTOR))) {
      if (!root.closest(EMBED_CONTENT_SELECTOR)) {
        roots.add(root);
      }
    }

    // Some views (for example canvas cards) render markdown without either of
    // the usual roots. They are still safe to process as long as they are not
    // the contents of another embed.
    for (const rendered of Array.from(document.querySelectorAll<HTMLElement>(RENDERED_ROOT_SELECTOR))) {
      if (
        rendered.closest(EMBED_CONTENT_SELECTOR) ||
        rendered.closest(PREVIEW_ROOT_SELECTOR) ||
        rendered.closest(CM_ROOT_SELECTOR)
      ) {
        continue;
      }

      const root = outermostWithClass(rendered, "markdown-rendered");
      if (root) {
        roots.add(root);
      }
    }

    // Include roots in popout windows and other documents that the main
    // document query above cannot see. Every scheduled root is observed, so
    // this is also a convenient registry of already-active notes.
    for (const root of this.observers.keys()) {
      if (root.isConnected) {
        roots.add(root);
      }
    }

    for (const root of roots) {
      this.schedule(root);
    }
  }

  /**
   * Refresh only the editor that currently has focus. `editor-change` fires
   * often, so avoid walking every open note on each keystroke.
   */
  refreshActiveEditor(): void {
    const leaf = this.app.workspace.getMostRecentLeaf?.();
    const view = leaf?.view;
    if (!view || view.getViewType() !== "markdown") {
      return;
    }

    const root = view.containerEl.querySelector<HTMLElement>(CM_ROOT_SELECTOR);
    if (root) {
      this.schedule(root);
    }
  }

  restoreAll(): void {
    for (const root of this.observers.keys()) {
      this.restoreWithin(root);
    }
    this.restoreWithin(document.body);
  }

  destroy(): void {
    this.destroyed = true;

    this.pending.clear();
    this.sourcePaths.clear();

    for (const observer of this.observers.values()) {
      observer.disconnect();
    }
    this.observers.clear();
  }

  private processReadingView(root: HTMLElement): void {
    const view = this.findMarkdownView(root);
    // A detached print root (Better Export PDF) has no MarkdownView. Use the
    // path supplied by the markdown post-processor so embeds can still be
    // resolved and filename headings can still be created.
    const rootFile = view?.file ?? this.findFileByPath(this.sourcePaths.get(root));
    const rootPath = rootFile?.path ?? null;
    const fileData = rootFile ? getFileData(this.app, rootFile) : null;

    this.processScope(root, 0, {
      isRoot: true,
      rootPath,
      sourcePath: rootPath,
      embedPath: [],
      headings: null,
      cursor: { value: 0 },
      sourceHeadings: this.getReadingViewSourceHeadings(view, rootFile),
      noteEmbeds: fileData
        ? this.getNoteEmbeds(fileData.path, fileData.embeds)
        : [],
      embedCursor: { value: 0 },
      embedLines: this.getReadingViewEmbedLines(root, view),
    });
  }

  /** Resolve a post-processor source path to a markdown file. */
  private findFileByPath(path: string | undefined): TFile | null {
    if (!path || !this.app.vault) {
      return null;
    }

    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      return isFileEntry(file) ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * Process one heading scope. `parentLevel` is the absolute heading level of
   * the embed's parent heading. Headings found in this scope are shifted by
   * that amount, and any embeds nested inside this scope inherit the last
   * shifted heading level seen.
   */
  private processScope(
    scope: ParentNode,
    parentLevel: number,
    context: HeadingScopeContext,
  ): void {
    let currentLevel = parentLevel;
    let embedIndex = 0;

    const visit = (node: HTMLElement): void => {
      if (node.hasAttribute(FILENAME_HEADING_ATTRIBUTE)) {
        // The filename heading is synthetic: it is not in the target note's
        // metadata and must not consume a source heading.
        return;
      }

      if (isMarkdownEmbed(node)) {
        const counted = this.processEmbed(
          node,
          currentLevel,
          parentLevel,
          context,
          embedIndex,
        );
        if (counted) {
          embedIndex += 1;
        }
        return;
      }

      const tagLevel = headingLevelFromTagName(node.tagName);
      if (tagLevel !== null) {
        if (isExportTitle(node)) {
          // Better Export PDF's document title is not part of the note's
          // heading hierarchy. Visit its children, but do not let it become
          // the parent level of the first embed.
          for (const child of Array.from(node.children)) {
            if (isElement(child)) {
              visit(child);
            }
          }
          return;
        }

        const storedLevel = this.readStoredLevel(node);
        const originalLevel = storedLevel ?? tagLevel;
        let container = node;

        if (context.isRoot) {
          // The parent note's own headings are never shifted. If this heading
          // was shifted previously (for example, an embed moved out from under
          // a heading), put it back now.
          if (storedLevel !== null) {
            container = this.restoreHeading(node);
          }
          currentLevel = originalLevel;
        } else {
          // Embedded headings are tracked even when the shift is zero, because
          // they still need an outline key.
          if (storedLevel === null) {
            node.setAttribute(ORIGINAL_LEVEL_ATTRIBUTE, String(originalLevel));
          }

          const effectiveLevel = shiftHeadingLevel(originalLevel, parentLevel);
          container = this.applyHeadingLevel(node, effectiveLevel, originalLevel);
          currentLevel = effectiveLevel;
          this.assignOutlineKey(container, originalLevel, context);
        }

        // An embed can be part of a heading's rendered content. Visiting the
        // heading's children keeps the DOM's embed indices aligned with the
        // metadata-based outline (which counts such embeds under the heading).
        for (const child of Array.from(container.children)) {
          if (isElement(child)) {
            visit(child);
          }
        }
        return;
      }

      for (const child of Array.from(node.children)) {
        if (isElement(child)) {
          visit(child);
        }
      }
    };

    for (const child of Array.from(scope.children)) {
      if (isElement(child)) {
        visit(child);
      }
    }
  }

  private processEmbed(
    embed: HTMLElement,
    parentLevel: number,
    scopeParentLevel: number,
    parentContext: HeadingScopeContext,
    embedIndex: number,
  ): boolean {
    let sourcePath = parentContext.sourcePath;
    let headings: HeadingCache[] | null = null;
    let noteEmbeds: EmbedCache[] = [];
    let counted = false;
    let hasRenderedSection = false;
    const src = embed.getAttribute("src");

    if (src && sourcePath && this.app.metadataCache) {
      try {
        const resolved = resolveEmbedData(this.app, src, sourcePath);
        if (resolved) {
          // Only note embeds occupy an index in the outline's embed path.
          // Media embeds are not `.markdown-embed` elements, and unresolved
          // links are skipped by the outline builder as well.
          counted = true;
          const section = filterSection(resolved.data, resolved.subpath);
          hasRenderedSection = isHeadingSectionEmbed(
            resolved.data,
            resolved.subpath,
          );
          sourcePath = resolved.data.path;
          headings = section ? section.headings : [];
          noteEmbeds = section
            ? this.getNoteEmbeds(sourcePath, section.embeds)
            : [];
        }
      } catch (error) {
        console.error(
          "Seamless Note Embed: failed to resolve an embedded note",
          error,
        );
      }
    }

    // Reading View virtualizes off-screen sections, so the heading above an
    // embed may not be in the DOM. Prefer the source position for note embeds;
    // the visible DOM remains the fallback for canvas cards and tests. Do not
    // consume a source embed slot for media or unresolved links.
    const sourceLine = counted
      ? this.resolveEmbedSourceLine(embed, parentContext, embedIndex)
      : null;
    let sourceParentLevel: number | null = null;
    if (sourceLine !== null && parentContext.sourceHeadings) {
      const nearest = nearestPrecedingHeadingLevel(
        parentContext.sourceHeadings,
        sourceLine,
      );
      // Level 0 means the embed is not under any heading. Only a nested note's
      // scope can give it a nonzero parent; do not clamp a true 0 up to 1.
      sourceParentLevel =
        nearest === 0 && scopeParentLevel === 0
          ? 0
          : shiftHeadingLevel(nearest, scopeParentLevel);
    }
    const effectiveParentLevel = sourceParentLevel ?? parentLevel;
    const filenameAsHeading =
      this.getSettings().filenameAsHeading &&
      counted &&
      hasRenderedSection &&
      !!sourcePath;
    // With a filename heading, both the synthetic heading and every heading in
    // the embedded note move one level deeper than the embed's parent heading.
    const headingParentLevel = filenameAsHeading
      ? shiftHeadingLevel(1, effectiveParentLevel)
      : effectiveParentLevel;
    embed.setAttribute(SHIFT_ATTRIBUTE, String(headingParentLevel));

    const content = directEmbedContent(embed) ?? embed;
    const context: HeadingScopeContext = {
      isRoot: false,
      rootPath: parentContext.rootPath,
      sourcePath,
      embedPath: [...parentContext.embedPath, embedIndex],
      headings,
      cursor: { value: 0 },
      sourceHeadings: headings
        ? headings.map((heading) => ({
            line: heading.position.start.line,
            level: heading.level,
          }))
        : null,
      noteEmbeds,
      embedCursor: { value: 0 },
    };

    this.syncFilenameHeading(
      embed,
      content,
      filenameAsHeading && sourcePath ? noteDisplayName(sourcePath) : null,
      headingParentLevel,
      context,
    );
    this.processScope(content, headingParentLevel, context);

    return counted;
  }

  /**
   * Create, update, or remove the synthetic heading that represents the
   * embedded note's filename without touching titles in nested embeds.
   */
  private syncFilenameHeading(
    embed: HTMLElement,
    content: HTMLElement,
    filename: string | null,
    level: number,
    context: HeadingScopeContext,
  ): void {
    const body = this.findEmbedBody(content);
    // Obsidian may attach the content, preview and sizer in separate
    // updates. Remove provisional titles only along this embed's own path.
    let node = body;
    while (node !== embed && node.parentElement) {
      node = node.parentElement;
      for (const child of Array.from(node.children)) {
        if (child.hasAttribute(FILENAME_HEADING_ATTRIBUTE)) {
          child.remove();
        }
      }
    }

    const existing = Array.from(body.children).filter(
      (child): child is HTMLElement =>
        isElement(child) && child.hasAttribute(FILENAME_HEADING_ATTRIBUTE),
    );

    if (!filename) {
      for (const heading of existing) {
        heading.remove();
      }
      return;
    }

    const [first, ...extras] = existing;
    for (const extra of extras) {
      extra.remove();
    }

    let heading: HTMLElement;
    if (first) {
      heading = this.replaceHeading(first, level);
      if (heading.textContent !== filename) {
        heading.textContent = filename;
      }
    } else {
      heading = this.createFilenameHeading(body, filename, level);
      this.insertFilenameHeading(body, heading);
    }

    heading.setAttribute(FILENAME_HEADING_ATTRIBUTE, "true");
    heading.setAttribute("data-heading", filename);
    heading.setAttribute("dir", "auto");
    heading.classList.add(FILENAME_HEADING_CLASS);
    this.assignFilenameOutlineKey(heading, context);
  }

  private createFilenameHeading(
    body: HTMLElement,
    filename: string,
    level: number,
  ): HTMLElement {
    const win = body.ownerDocument.win as Window & {
      createEl: (tag: string) => HTMLElement;
    };
    const heading = win.createEl(`h${level}`);
    heading.textContent = filename;
    return heading;
  }

  /**
   * Put the heading at the top of the embed body, after the preview pusher
   * spacer when one is present. Inserting inside the sizer keeps the heading
   * aligned with the embedded Markdown instead of the full scroll container.
   */
  private insertFilenameHeading(body: HTMLElement, heading: HTMLElement): void {
    const first = body.firstElementChild;
    const before =
      first && first.classList.contains("markdown-preview-pusher")
        ? first.nextSibling
        : body.firstChild;
    body.insertBefore(heading, before);
  }

  /** Prefer the rendered Markdown body inside an embed so heading CSS applies. */
  private findEmbedBody(content: HTMLElement): HTMLElement {
    const children = Array.from(content.children).filter(isElement);
    const base =
      children.find((child) =>
        child.classList.contains("markdown-preview-view"),
      ) ??
      children.find((child) => child.classList.contains("markdown-rendered")) ??
      content;
    const baseChildren = Array.from(base.children).filter(isElement);
    return (
      baseChildren.find((child) =>
        child.classList.contains("markdown-preview-sizer"),
      ) ?? base
    );
  }

  private assignFilenameOutlineKey(
    heading: HTMLElement,
    context: HeadingScopeContext,
  ): void {
    if (!context.rootPath || !context.sourcePath) {
      heading.removeAttribute(OUTLINE_KEY_ATTRIBUTE);
      return;
    }

    heading.setAttribute(
      OUTLINE_KEY_ATTRIBUTE,
      makeOutlineKey({
        rootPath: context.rootPath,
        embedPath: context.embedPath,
        targetPath: context.sourcePath,
        targetLine: FILENAME_HEADING_TARGET_LINE,
      }),
    );
  }

  /**
   * Read source heading positions from the Reading View renderer. Obsidian
   * keeps a section list for the whole note even when only part of it is in
   * the DOM, which is exactly what is needed for a virtualized parent heading.
   */
  private getReadingViewSourceHeadings(
    view: MarkdownView | null,
    file: TFile | null,
  ): HeadingAtLine[] | null {
    const renderer = this.getPreviewRenderer(view);
    const sections = renderer?.sections;
    if (Array.isArray(sections)) {
      const headings: HeadingAtLine[] = [];
      for (const section of sections) {
        const line = section.start?.line;
        const level = section.level;
        if (
          typeof line === "number" &&
          typeof level === "number" &&
          level >= 1 &&
          level <= 6
        ) {
          headings.push({ line, level });
        }
      }

      if (headings.length > 0) {
        return headings.sort((left, right) => left.line - right.line);
      }
    }

    if (!file) {
      return null;
    }

    const data = getFileData(this.app, file);
    return data
      ? data.headings.map((heading) => ({
          line: heading.position.start.line,
          level: heading.level,
        }))
      : null;
  }

  /**
   * Map each rendered top-level embed to its source line. The renderer keeps
   * section elements for virtualized content, so this works even when the
   * embed's parent heading is not currently mounted.
   */
  private getReadingViewEmbedLines(
    root: HTMLElement,
    view: MarkdownView | null,
  ): Map<HTMLElement, number> {
    const lines = new Map<HTMLElement, number>();
    const renderer = this.getPreviewRenderer(view);
    const sections = renderer?.sections;
    if (!Array.isArray(sections) || sections.length === 0) {
      return lines;
    }

    const sectionByElement = new Map<HTMLElement, PreviewSectionLike>();
    for (const section of sections) {
      if (section.el) {
        sectionByElement.set(section.el, section);
      }
    }

    for (const embed of Array.from(root.querySelectorAll<HTMLElement>(EMBED_SELECTOR))) {
      if (embed.closest(EMBED_CONTENT_SELECTOR)) {
        continue;
      }

      let current: HTMLElement | null = embed;
      while (current && current !== root) {
        const section = sectionByElement.get(current);
        const line = section?.start?.line;
        if (typeof line === "number") {
          lines.set(embed, line);
          break;
        }
        current = current.parentElement;
      }
    }

    return lines;
  }

  private getPreviewRenderer(view: MarkdownView | null): PreviewRendererLike | null {
    if (!view) {
      return null;
    }

    try {
      const previewMode = view.previewMode as unknown as
        | { renderer?: unknown }
        | undefined;
      const renderer = previewMode?.renderer;
      return typeof renderer === "object" && renderer !== null
        ? renderer
        : null;
    } catch {
      return null;
    }
  }

  /** Resolvable note embeds in source order, matching outline indices. */
  private getNoteEmbeds(
    sourcePath: string | null,
    embeds: readonly EmbedCache[],
  ): EmbedCache[] {
    if (!sourcePath) {
      return [];
    }

    const noteEmbeds: EmbedCache[] = [];
    for (const embed of embeds) {
      try {
        if (resolveEmbedData(this.app, embed.link, sourcePath)) {
          noteEmbeds.push(embed);
        }
      } catch {
        // A temporarily unresolved embed is not part of the rendered note
        // embed sequence.
      }
    }

    return noteEmbeds.sort(
      (left, right) =>
        left.position.start.line - right.position.start.line ||
        left.position.start.col - right.position.start.col,
    );
  }

  /**
   * Find the source line of a rendered embed. Top-level Reading View embeds
   * come from the renderer's section list. Nested embeds are matched against
   * their containing note's source embeds by link, with a cursor so duplicate
   * links keep their order when earlier embeds are virtualized away.
   */
  private resolveEmbedSourceLine(
    embed: HTMLElement,
    context: HeadingScopeContext,
    embedIndex: number,
  ): number | null {
    const explicit = context.embedLines?.get(embed);
    if (typeof explicit === "number") {
      return explicit;
    }

    const noteEmbeds = context.noteEmbeds;
    if (!noteEmbeds || noteEmbeds.length === 0) {
      return null;
    }

    const cursor = context.embedCursor ?? { value: 0 };
    const start = Math.max(0, cursor.value);
    const src = embed.getAttribute("src");

    if (src) {
      for (let index = start; index < noteEmbeds.length; index++) {
        if (this.embedLinkMatches(noteEmbeds[index].link, src, context.sourcePath)) {
          cursor.value = index + 1;
          return noteEmbeds[index].position.start.line;
        }
      }
    }

    const fallback =
      embedIndex >= 0 && embedIndex < noteEmbeds.length ? embedIndex : start;
    if (fallback >= 0 && fallback < noteEmbeds.length) {
      cursor.value = fallback + 1;
      return noteEmbeds[fallback].position.start.line;
    }

    return null;
  }

  private embedLinkMatches(
    cachedLink: string,
    renderedLink: string,
    sourcePath: string | null,
  ): boolean {
    if (cachedLink === renderedLink) {
      return true;
    }

    try {
      const cached = splitLinktext(cachedLink);
      const rendered = splitLinktext(renderedLink);
      if (cached.subpath !== rendered.subpath) {
        return false;
      }

      if (
        cached.path === rendered.path ||
        cached.path.replace(/\.md$/i, "") === rendered.path.replace(/\.md$/i, "")
      ) {
        return true;
      }

      if (!sourcePath || !this.app.metadataCache) {
        return false;
      }

      const cachedFile = this.app.metadataCache.getFirstLinkpathDest(
        cached.path,
        sourcePath,
      );
      const renderedFile = this.app.metadataCache.getFirstLinkpathDest(
        rendered.path,
        sourcePath,
      );
      return !!cachedFile && cachedFile === renderedFile;
    } catch {
      return false;
    }
  }

  private assignOutlineKey(
    heading: HTMLElement,
    originalLevel: number,
    context: HeadingScopeContext,
  ): void {
    if (
      context.isRoot ||
      !context.rootPath ||
      !context.sourcePath ||
      !context.headings ||
      context.headings.length === 0
    ) {
      heading.removeAttribute(OUTLINE_KEY_ATTRIBUTE);
      return;
    }

    const text = heading.getAttribute("data-heading") ?? heading.textContent ?? "";
    const match = findMatchingHeading(
      context.headings,
      context.cursor.value,
      text,
      originalLevel,
    );

    if (!match) {
      heading.removeAttribute(OUTLINE_KEY_ATTRIBUTE);
      return;
    }

    heading.setAttribute(
      OUTLINE_KEY_ATTRIBUTE,
      makeOutlineKey({
        rootPath: context.rootPath,
        embedPath: context.embedPath,
        targetPath: context.sourcePath,
        targetLine: match.heading.position.start.line,
      }),
    );
    context.cursor.value = match.index + 1;
  }

  private processLivePreview(root: HTMLElement): void {
    if (!root.querySelector(EMBED_SELECTOR)) {
      return;
    }

    const embedInfo = this.getLivePreviewEmbedInfo(root);
    const view = this.findMarkdownView(root);
    const rootPath = view?.file?.path ?? null;
    const context: HeadingScopeContext = {
      isRoot: true,
      rootPath,
      sourcePath: rootPath,
      embedPath: [],
      headings: null,
      cursor: { value: 0 },
    };

    let currentLevel = 0;
    let fallbackEmbedIndex = -1;

    const visit = (node: HTMLElement): void => {
      if (isMarkdownEmbed(node)) {
        const info = embedInfo.get(node);
        let index = info?.index;
        if (index === undefined) {
          index = fallbackEmbedIndex;
          fallbackEmbedIndex -= 1;
        }
        const level = info?.level ?? currentLevel;
        this.processEmbed(node, level, level, context, index);
        return;
      }

      let lineLevel = headingLevelFromClasses(Array.from(node.classList));
      if (
        lineLevel === null &&
        node.classList.contains("cm-line") &&
        !node.classList.contains("HyperMD-codeblock")
      ) {
        lineLevel = headingLevelFromText(node.textContent ?? "");
      }

      if (lineLevel !== null) {
        currentLevel = lineLevel;
      } else {
        const tagLevel = headingLevelFromTagName(node.tagName);
        if (tagLevel !== null && !isExportTitle(node)) {
          currentLevel = tagLevel;
        }
      }

      for (const child of Array.from(node.children)) {
        if (isElement(child)) {
          visit(child);
        }
      }
    };

    for (const child of Array.from(root.children)) {
      if (isElement(child)) {
        visit(child);
      }
    }
  }

  // CodeMirror documents are immutable. Reuse the heading and outline index
  // only for the same document and file between full workspace refreshes.
  private refreshTargets(root: HTMLElement, targets: Set<HTMLElement>): boolean {
    const source = this.sources.get(root);
    if (!source || !root.isConnected || !root.matches(CM_ROOT_SELECTOR)) return false;
    const settings = this.getSettings();
    if (!settings.enabled || !settings.livePreview) return false;
    const view = this.findMarkdownView(root);
    if (!view || view.file?.path !== source.path) return false;
    const cm = (view.editor as unknown as { cm?: CodeMirrorViewLike }).cm;
    if (!cm || cm.state.doc !== source.doc) return false;

    const updates = new Map<HTMLElement, LivePreviewEmbedInfo>();
    for (const embed of targets) {
      if (this.outerEmbed(root, embed) !== embed) return false;
      const info = this.positionOf(embed, cm, source);
      if (!info || info.index < 0) return false;
      updates.set(embed, info);
    }
    for (const [embed, { level, index }] of updates) {
      this.processEmbed(embed, level, level, {
        isRoot: true, rootPath: source.path, sourcePath: source.path,
        embedPath: [], headings: null, cursor: { value: 0 },
      }, index);
    }
    return true;
  }

  private positionOf(embed: HTMLElement, cm: CodeMirrorViewLike, source: SourceIndex): LivePreviewEmbedInfo | null {
    try {
      const offset = cm.posAtDOM(embed);
      const { number, from } = source.doc.lineAt(offset);
      const line = number - 1;
      const col = typeof from === "number" ? offset - from : null;
      let index = -1;
      let best = Infinity;
      for (const candidate of source.lines.get(line) ?? []) {
        const distance = col === null ? 0 : Math.abs(candidate.col - col);
        if (distance < best) {
          index = candidate.index;
          best = distance;
        }
      }
      return { level: nearestPrecedingHeadingLevel(source.headings, line), index };
    } catch {
      // A recycled widget may not have a DOM position yet.
      return null;
    }
  }

  private getLivePreviewEmbedInfo(root: HTMLElement): Map<HTMLElement, LivePreviewEmbedInfo> {
    const info = new Map<HTMLElement, LivePreviewEmbedInfo>();
    const view = this.findMarkdownView(root);
    if (!view) return info;
    const cm = (view.editor as unknown as { cm?: CodeMirrorViewLike }).cm;
    if (!cm) return info;
    let headings: HeadingAtLine[];
    try {
      headings = parseHeadingLines(view.editor.getValue().split(/\r?\n/));
    } catch {
      return info;
    }

    const file = view.file;
    const source: SourceIndex = {
      doc: cm.state.doc, path: file?.path ?? "", headings, lines: new Map(),
    };
    if (file && this.app.metadataCache) {
      try {
        const data = getFileData(this.app, file);
        if (data) {
          this.getNoteEmbeds(file.path, data.embeds).forEach((embed, index) => {
            const { line, col } = embed.position.start;
            const entries = source.lines.get(line) ?? [];
            entries.push({ col, index });
            source.lines.set(line, entries);
          });
          this.sources.set(root, source);
        }
      } catch {
        source.lines.clear();
      }
    }

    let fallbackIndex = -1;
    for (const embed of Array.from(root.querySelectorAll<HTMLElement>(EMBED_SELECTOR))) {
      if (embed.closest(EMBED_CONTENT_SELECTOR)) continue;
      const position = this.positionOf(embed, cm, source);
      if (!position) continue;
      if (position.index < 0) position.index = fallbackIndex--;
      info.set(embed, position);
    }
    return info;
  }

  private findMarkdownView(element: HTMLElement): MarkdownView | null {
    let match: MarkdownView | null = null;

    this.app.workspace.iterateAllLeaves((leaf) => {
      if (match) {
        return;
      }

      if (leaf.view.getViewType() === "markdown" && leaf.view.containerEl.contains(element)) {
        match = leaf.view as MarkdownView;
      }
    });

    return match;
  }

  private readStoredLevel(heading: HTMLElement): number | null {
    const stored = heading.getAttribute(ORIGINAL_LEVEL_ATTRIBUTE);
    if (stored === null) {
      return null;
    }

    const parsed = Number.parseInt(stored, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 6) {
      return parsed;
    }

    heading.removeAttribute(ORIGINAL_LEVEL_ATTRIBUTE);
    return null;
  }

  private applyHeadingLevel(
    heading: HTMLElement,
    level: number,
    originalLevel: number,
  ): HTMLElement {
    const replacement = this.replaceHeading(heading, level);
    replacement.setAttribute(SHIFT_ATTRIBUTE, String(level - originalLevel));
    return replacement;
  }

  /**
   * Changing an element's tag requires creating a new element. All attributes
   * and children (and therefore any event listeners attached to children) are
   * preserved.
   */
  private replaceHeading(heading: HTMLElement, level: number): HTMLElement {
    if (headingLevelFromTagName(heading.tagName) === level) {
      return heading;
    }

    const win = heading.ownerDocument.win as Window & {
      createEl: (tag: string) => HTMLElement;
    };
    const replacement = win.createEl(`h${level}`);

    for (const attribute of Array.from(heading.attributes)) {
      if (attribute.namespaceURI) {
        replacement.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
      } else {
        replacement.setAttribute(attribute.name, attribute.value);
      }
    }

    while (heading.firstChild) {
      replacement.appendChild(heading.firstChild);
    }

    heading.replaceWith(replacement);
    return replacement;
  }

  private restoreWithin(root: HTMLElement): void {
    const filenameSelector = `[${FILENAME_HEADING_ATTRIBUTE}]`;
    const filenameHeadings = Array.from(
      root.querySelectorAll<HTMLElement>(filenameSelector),
    );
    if (root.matches(filenameSelector)) {
      filenameHeadings.push(root);
    }
    for (const heading of filenameHeadings) {
      heading.remove();
    }

    const elements: HTMLElement[] = [];

    if (root.matches(TRACKED_SELECTOR)) {
      elements.push(root);
    }
    for (const element of Array.from(root.querySelectorAll<HTMLElement>(TRACKED_SELECTOR))) {
      elements.push(element);
    }

    for (const element of elements) {
      if (element.hasAttribute(ORIGINAL_LEVEL_ATTRIBUTE)) {
        this.restoreHeading(element);
      } else {
        element.removeAttribute(SHIFT_ATTRIBUTE);
        element.removeAttribute(OUTLINE_KEY_ATTRIBUTE);
      }
    }
  }

  private restoreHeading(heading: HTMLElement): HTMLElement {
    const stored = heading.getAttribute(ORIGINAL_LEVEL_ATTRIBUTE);
    const original = stored === null ? Number.NaN : Number.parseInt(stored, 10);

    const restored =
      Number.isInteger(original) && original >= 1 && original <= 6
        ? this.replaceHeading(heading, original)
        : heading;

    restored.removeAttribute(ORIGINAL_LEVEL_ATTRIBUTE);
    restored.removeAttribute(SHIFT_ATTRIBUTE);
    restored.removeAttribute(OUTLINE_KEY_ATTRIBUTE);
    return restored;
  }

  private ensureObserver(root: HTMLElement): void {
    if (this.observers.has(root)) {
      return;
    }

    const observer = new MutationObserver((records) => {
      if (!root.isConnected) {
        this.disconnectRoot(root);
        return;
      }

      const batch = this.pending.get(root);
      if (batch?.targets === null) return;
      if (root.matches(CM_ROOT_SELECTOR) && this.sources.has(root)) {
        const targets = batch?.targets ?? new Set<HTMLElement>();
        if (this.collectChanges(root, records, targets)) {
          // MutationObserver already runs after the synchronous DOM update.
          if (!batch && targets.size) this.flush(root, targets);
          return;
        }
      }
      if (records.some((record) => this.isRelevantMutation(record))) {
        this.schedule(root);
      }
    });

    observer.observe(root, { childList: true, subtree: true, attributeFilter: ["src"] });
    this.observers.set(root, observer);
  }

  private isRelevantMutation(record: MutationRecord): boolean {
    if (record.type === "attributes") {
      return isElement(record.target) && isMarkdownEmbed(record.target);
    }
    if (record.type !== "childList") {
      return false;
    }

    const containsRelevantElement = (node: Node): boolean => {
      if (!isElement(node)) {
        return false;
      }

      if (
        (node.matches(".markdown-preview-sizer, .markdown-preview-view, .markdown-rendered") &&
          node.closest(EMBED_CONTENT_SELECTOR)) ||
        node.matches(HEADING_SELECTOR) ||
        node.matches(EMBED_SELECTOR) ||
        node.matches(EMBED_CONTENT_SELECTOR)
      ) {
        return true;
      }

      return !!node.querySelector(
        `${HEADING_SELECTOR}, ${EMBED_SELECTOR}, ${EMBED_CONTENT_SELECTOR}`,
      );
    };

    // Removals matter too: deleting an embed changes the source indices of the
    // embeds after it, which are part of their outline keys.
    for (const node of Array.from(record.addedNodes)) {
      if (containsRelevantElement(node)) {
        return true;
      }
    }
    for (const node of Array.from(record.removedNodes)) {
      if (containsRelevantElement(node)) {
        return true;
      }
    }

    return false;
  }

  private disconnectRoot(root: HTMLElement): void {
    const observer = this.observers.get(root);
    if (observer) {
      observer.disconnect();
      this.observers.delete(root);
    }

    this.pending.delete(root);
    this.sourcePaths.delete(root);
    this.sources.delete(root);
  }

  private pruneDisconnectedRoots(): void {
    for (const root of this.observers.keys()) {
      if (!root.isConnected) {
        this.disconnectRoot(root);
      }
    }
  }
}

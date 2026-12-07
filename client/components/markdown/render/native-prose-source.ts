import { INCOMPLETE_IMAGE_PLACEHOLDER } from "remend";
import type { Token, Tokens } from "../../../vendor/marked";
import { decodeEntities, isPathLike, softBreaks } from "./text";
import { localImagePath, localPath } from "./local-path";
import { isInlineHtmlLineBreak, lexBlock } from "../lex";
import { hasInlineMath } from "../inline-math-token";
import { parseWebLink } from "../../../tools/web-link";
import { publicHost } from "../../../../shared/public-host";

export type ProseLink = { kind: "path" | "file" | "url"; target: string };
export interface NativeProseSource {
  markdown: string;
  links: ProseLink[];
  /** Sites (origins) of the web links, in order, whether or not their favicon was placed. */
  hosts: string[];
}

/**
 * The favicon to put in front of a host's link, or null for none. The native
 * view draws an image that never loads as an empty box, so the caller gives
 * only one known to load: the site's own, or Google's as a data URI.
 */
export type FaviconPolicy = (host: string) => string | null;

/**
 * The sites (origins) a block's web links point at, in order, without
 * building its source: what a block must watch for favicons. A block without
 * web links gets the same empty array every time.
 */
export function webLinkSites(tokens: readonly Token[] | undefined): readonly string[] {
  const sites: string[] = [];
  const seen = new Set<string>();
  const visit = (runs: readonly Token[] | undefined) => {
    for (const token of runs ?? []) {
      if (token.type === "link") {
        const origin = localPath(token.href) === null ? parseWebLink(token.href)?.origin : undefined;
        // Public sites only: drawing a link never requests this machine or the local network.
        const site = origin && publicHost(new URL(origin).hostname) ? origin : undefined;
        if (site && !seen.has(site)) { seen.add(site); sites.push(site); }
      }
      visit((token as Tokens.Generic).tokens);
      if (token.type === "list") for (const item of (token as Tokens.List).items) visit(item.tokens);
    }
  };
  visit(tokens);
  return sites.length ? sites : NO_SITES;
}
const NO_SITES: readonly string[] = [];

/** Visible text cannot introduce new Markdown syntax in the native parser. */
export function escapeProse(text: string): string {
  return text.replace(/[\\`*_[\]{}()<>#+.!|~&-]/g, "\\$&");
}

function code(text: string): string {
  const width = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1;
  const fence = "`".repeat(width);
  const pad = /^`|`$/.test(text) || (/^ .* $/.test(text) && text.trim() !== "") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Re-emit parsed runs, preserving our literal HTML, breaks, image labels and path actions. */
function proseWriter(favicon?: FaviconPolicy) {
  const links: ProseLink[] = [];
  const hosts: string[] = [];
  const seenHosts = new Set<string>();
  /**
   * The favicon in front of a web link, as the native view's inline image. It
   * sits OUTSIDE the link: an image inside a link makes UIKit's text drag
   * throw on a long press (`NSMutableRLEArray replaceObjectsInRange: Out of
   * bounds` from `_UITextStorageDraggableGeometry draggableObjectsForTextRange:`),
   * which quits the app. A word joiner goes first, because the native view
   * takes an image right after a line break (or at the very start) for a
   * full-width block image; a no-break space keeps the icon on the label's line.
   */
  const lead = (href: string): string => {
    const host = parseWebLink(href)?.origin;
    if (!host || !publicHost(new URL(host).hostname)) return "";
    if (!seenHosts.has(host)) { seenHosts.add(host); hosts.push(host); }
    const source = favicon?.(host);
    return source ? `\u2060![](${source})\u00a0` : "";
  };
  const link = (label: string, kind: ProseLink["kind"], target: string) => {
    const index = links.push({ kind, target }) - 1;
    return `[${label}](bc-prose://${index})`;
  };
  // Links are bold (the native link style has no weight): a label is wrapped
  // once, and `bold` drops the markers of a `strong` inside it.
  const walk = (runs: readonly Token[] = [], bold = false): string => runs.map((token): string => {
    switch (token.type) {
      case "text": return token.tokens ? walk(token.tokens, bold) : escapeProse(softBreaks(decodeEntities(token.text)));
      case "escape": return escapeProse(token.text);
      case "br": return "\n";
      // Encode this newline as text so consecutive breaks stay inside the inline run.
      case "html": return isInlineHtmlLineBreak(token) ? "&#10;" : escapeProse(token.raw);
      case "codespan": return isPathLike(token.text)
        ? link(code(token.text), "path", token.text) : code(token.text);
      case "strong": return bold ? walk(token.tokens, true) : `**${walk(token.tokens, true)}**`;
      case "em": return `_${walk(token.tokens, bold)}_`;
      case "del": return `~~${walk(token.tokens, bold)}~~`;
      case "link": {
        const path = localPath(token.href);
        const label = bold ? walk(token.tokens, true) : `**${walk(token.tokens, true)}**`;
        if (path !== null) return link(label, "file", path);
        return lead(token.href) + link(label, "url", token.href);
      }
      case "image": {
        const label = escapeProse(token.text || token.href);
        if (token.href === INCOMPLETE_IMAGE_PLACEHOLDER) return label;
        const path = localPath(token.href);
        return link(bold ? label : `**${label}**`, path === null ? "url" : "file", path ?? token.href);
      }
      default: return escapeProse((token as Tokens.Generic).raw ?? "");
    }
  }).join("");
  return { inline: walk, links, hosts };
}

export function nativeProseSource(tokens: readonly Token[], favicon?: FaviconPolicy): NativeProseSource {
  const writer = proseWriter(favicon);
  return { markdown: writer.inline(tokens), links: writer.links, hosts: writer.hosts };
}

/** Local images retain their existing preview UI. */
export function hasCodexInline(tokens: readonly Token[]): boolean {
  return tokens.some((token) => token.type === "codex" || ("tokens" in token && token.tokens && hasCodexInline(token.tokens)));
}

const SPACE_RE = /\s/u;
const PUNCT_RE = /[\p{P}\p{S}]/u;
const SPACE_OR_PUNCT_RE = /[\s\p{P}\p{S}]/u;

function firstCodePoint(text: string): string {
  if (!text) return "";
  const cp = text.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function trailingCodePoint(text: string): string {
  if (!text) return "";
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const high = text.charCodeAt(text.length - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(-2);
  }
  return text.charAt(text.length - 1);
}

function hasDelimiterConflict(
  before: string,
  innerFirst: string,
  innerLast: string,
  after: string,
  requirePunctOrSpaceAround: boolean,
): boolean {
  if (!innerFirst || !innerLast) return false;
  if (SPACE_RE.test(innerFirst) || SPACE_RE.test(innerLast)) return true;
  if (requirePunctOrSpaceAround) {
    return (before !== "" && !SPACE_OR_PUNCT_RE.test(before)) || (after !== "" && !SPACE_OR_PUNCT_RE.test(after));
  }
  return (
    (PUNCT_RE.test(innerFirst) && before !== "" && !SPACE_OR_PUNCT_RE.test(before)) ||
    (PUNCT_RE.test(innerLast) && after !== "" && !SPACE_OR_PUNCT_RE.test(after))
  );
}

function previewInlineToken(token: Token, bold: boolean): string {
  switch (token.type) {
    case "text":
      return token.tokens
        ? token.tokens.map((child) => previewInlineToken(child, bold)).join("")
        : escapeProse(softBreaks(decodeEntities(token.text)));
    case "escape":
      return escapeProse(token.text);
    case "br":
      return "\n";
    case "html":
      return isInlineHtmlLineBreak(token) ? "\n" : escapeProse(token.raw);
    case "codespan":
      return code(token.text);
    case "strong": {
      const inner = (token.tokens ?? []).map((child) => previewInlineToken(child, true)).join("");
      return bold ? inner : `**${inner}**`;
    }
    case "em":
      return `_${(token.tokens ?? []).map((child) => previewInlineToken(child, bold)).join("")}_`;
    case "del":
      return `~~${(token.tokens ?? []).map((child) => previewInlineToken(child, bold)).join("")}~~`;
    case "link": {
      const inner = (token.tokens ?? []).map((child) => previewInlineToken(child, true)).join("");
      return `[${bold ? inner : `**${inner}**`}](bc-prose://0)`;
    }
    case "image": {
      const label = escapeProse(token.text || token.href);
      if (token.href === INCOMPLETE_IMAGE_PLACEHOLDER) return label;
      return `[${bold ? label : `**${label}**`}](bc-prose://0)`;
    }
    default:
      return escapeProse((token as Tokens.Generic).raw ?? "");
  }
}

function hasInlineConflict(
  runs: readonly Token[] | undefined,
  bold: boolean,
  outerBefore: string,
  outerAfter: string,
): boolean {
  if (!runs || runs.length === 0) return false;
  const previews = runs.map((token) => previewInlineToken(token, bold));
  for (let index = 0; index < runs.length; index++) {
    const token = runs[index]!;
    let before = outerBefore;
    for (let prev = index - 1; prev >= 0; prev--) {
      const ch = trailingCodePoint(previews[prev]!);
      if (ch) { before = ch; break; }
    }
    let after = outerAfter;
    for (let next = index + 1; next < runs.length; next++) {
      const ch = firstCodePoint(previews[next]!);
      if (ch) { after = ch; break; }
    }
    switch (token.type) {
      case "paragraph":
        if (hasInlineConflict((token as Tokens.Paragraph).tokens, bold, "", "")) return true;
        break;
      case "list":
        for (const item of (token as Tokens.List).items) {
          if (hasInlineConflict(item.tokens, bold, "", "")) return true;
        }
        break;
      case "text":
        if (token.tokens && hasInlineConflict(token.tokens, bold, before, after)) return true;
        break;
      case "strong": {
        if (bold) {
          if (hasInlineConflict(token.tokens, true, before, after)) return true;
        } else {
          const inner = (token.tokens ?? []).map((child) => previewInlineToken(child, true)).join("");
          if (hasDelimiterConflict(before, firstCodePoint(inner), trailingCodePoint(inner), after, false)) return true;
          if (hasInlineConflict(token.tokens, true, "*", "*")) return true;
        }
        break;
      }
      case "em": {
        const inner = (token.tokens ?? []).map((child) => previewInlineToken(child, bold)).join("");
        if (hasDelimiterConflict(before, firstCodePoint(inner), trailingCodePoint(inner), after, true)) return true;
        if (hasInlineConflict(token.tokens, bold, "_", "_")) return true;
        break;
      }
      case "del": {
        const inner = (token.tokens ?? []).map((child) => previewInlineToken(child, bold)).join("");
        if (hasDelimiterConflict(before, firstCodePoint(inner), trailingCodePoint(inner), after, false)) return true;
        if (hasInlineConflict(token.tokens, bold, "~", "~")) return true;
        break;
      }
      case "link":
        if (hasInlineConflict(token.tokens, true, "*", "*")) return true;
        break;
    }
  }
  return false;
}

/** Whether re-serialized emphasis/strikethrough would break under strict CommonMark (md4c on iOS). */
export function hasNativeEmphasisConflict(tokens: readonly Token[] | undefined): boolean {
  return hasInlineConflict(tokens, false, "", "");
}

export function nativeParagraphs(tokens: readonly Token[]): boolean {
  return !hasCodexInline(tokens) && !hasNativeEmphasisConflict(tokens) && tokens.some((token) => token.type === "paragraph" || token.type === "text") && tokens.every((token) =>
    token.type === "space" || ((token.type === "paragraph" || token.type === "text") &&
      !hasInlineMath(token.tokens) &&
      !token.tokens?.some((run) => run.type === "image" && localImagePath(run.href) !== null)));
}

export function nativeList(token: Token): boolean {
  if (token.type !== "list") return false;
  const list = token as Tokens.List;
  // Keep custom nested markers, loose-item spacing, checkboxes and embedded blocks.
  return !list.loose && list.items.every((item) => !item.task &&
    item.tokens.some((child) => child.type === "paragraph" || child.type === "text") &&
    item.tokens.every((child) => child.type === "space" || nativeParagraphs([child])));
}

export function nativeBlockSource(tokens: readonly Token[], favicon?: FaviconPolicy): NativeProseSource {
  const writer = proseWriter(favicon);
  const blocks = (runs: readonly Token[]): string => runs.map((token): string => {
    if (token.type === "space") return "";
    if (token.type === "list") return (token as Tokens.List).items.map((item, index) => {
      const list = token as Tokens.List;
      const marker = list.ordered ? `${(typeof list.start === "number" ? list.start : 1) + index}. ` : "- ";
      const body = blocks(item.tokens).split("\n");
      return marker + body.map((line, row) => row === 0 ? line : " ".repeat(marker.length) + line).join("\n");
    }).join("\n");
    return writer.inline((token as Tokens.Paragraph).tokens ?? [token]);
  }).filter(Boolean).join("\n\n");
  return { markdown: blocks(tokens), links: writer.links, hosts: writer.hosts };
}

/** Batch up to eight paragraphs / 8 KiB; an oversized single paragraph stays intact. */
export function groupNativeParagraphs(blocks: readonly string[],
  classify: (raw: string) => boolean = (raw) => nativeParagraphs(lexBlock(raw, true)),
): string[] {
  const groups: string[] = [];
  let pending = "";
  let count = 0;
  const flush = () => { if (pending) groups.push(pending); pending = ""; count = 0; };
  for (const raw of blocks) {
    if (!classify(raw)) { flush(); groups.push(raw); continue; }
    if (count === 8 || pending.length + raw.length > 8192) flush();
    pending += raw;
    count += 1;
  }
  flush();
  return groups;
}

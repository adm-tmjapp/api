export const legalDocumentAudiences = ["passenger", "driver"] as const;
export const legalDocumentKinds = ["usage-policy", "terms"] as const;
export type LegalDocumentAudience = (typeof legalDocumentAudiences)[number];
export type LegalDocumentKind = (typeof legalDocumentKinds)[number];

const blockKinds = ["p", "h1", "h2", "ul", "ol"] as const;
const alignments = ["left", "center", "right", "justify"] as const;
const fonts = ["sans", "serif", "mono"] as const;

export interface LegalDocumentRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  font?: (typeof fonts)[number];
  size?: number;
  href?: string;
}

export interface LegalDocumentBlock {
  kind: (typeof blockKinds)[number];
  align?: (typeof alignments)[number];
  runs: LegalDocumentRun[];
}

export class LegalDocumentError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.includes(value as T);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(record: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function invalidContent(): never {
  throw new LegalDocumentError(400, "O documento contém um formato não permitido.");
}

function safeHref(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048 ||
      !/^https:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) {
    return invalidContent();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalidContent();
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
      url.href.length > 2048) {
    return invalidContent();
  }
  return url.href;
}

export function parseLegalDocumentPath(audience: unknown, kind: unknown) {
  // The shared privacy policy has exactly one identity for all applications.
  if (audience === "all" && kind === "privacy-policy") return "all:privacy-policy";
  if (!isOneOf(audience, legalDocumentAudiences) || !isOneOf(kind, legalDocumentKinds)) {
    throw new LegalDocumentError(404, "Documento não encontrado.");
  }
  return `${audience}:${kind}`;
}

export function parseLegalDocumentRevision(body: unknown, allowBlocks: boolean) {
  if (!record(body) || !hasOnly(body, allowBlocks ? ["expectedRevision", "blocks"] : ["expectedRevision"]) ||
      typeof body.expectedRevision !== "number" || !Number.isSafeInteger(body.expectedRevision) ||
      body.expectedRevision < (allowBlocks ? 0 : 1)) {
    throw new LegalDocumentError(400, "Informe a revisão do rascunho.");
  }
  return body.expectedRevision;
}

export function parseLegalDocumentBlocks(value: unknown): LegalDocumentBlock[] {
  if (!Array.isArray(value) || value.length > 500) return invalidContent();
  let runCount = 0;
  const blocks = value.map((block): LegalDocumentBlock => {
    if (!record(block) || !hasOnly(block, ["kind", "align", "runs"]) ||
        !isOneOf(block.kind, blockKinds) || !Array.isArray(block.runs)) {
      return invalidContent();
    }
    runCount += block.runs.length;
    if (runCount > 5000) return invalidContent();
    const runs = block.runs.map((run): LegalDocumentRun => {
      if (!record(run) || !hasOnly(run, ["text", "bold", "italic", "underline", "font", "size", "href"]) ||
          typeof run.text !== "string") return invalidContent();
      const result: LegalDocumentRun = { text: run.text };
      for (const mark of ["bold", "italic", "underline"] as const) {
        if (run[mark] !== undefined) {
          if (typeof run[mark] !== "boolean") return invalidContent();
          result[mark] = run[mark];
        }
      }
      if (run.font !== undefined) {
        if (!isOneOf(run.font, fonts)) return invalidContent();
        result.font = run.font;
      }
      if (run.size !== undefined) {
        if (typeof run.size !== "number" || !Number.isInteger(run.size) || run.size < 8 || run.size > 48) {
          return invalidContent();
        }
        result.size = run.size;
      }
      if (run.href !== undefined) result.href = safeHref(run.href);
      return result;
    });
    if (block.align !== undefined && !isOneOf(block.align, alignments)) return invalidContent();
    return { kind: block.kind, ...(block.align === undefined ? {} : { align: block.align }), runs };
  });
  if (Buffer.byteLength(JSON.stringify(blocks), "utf8") > 80 * 1024) {
    throw new LegalDocumentError(413, "O documento excede o limite de 80 KB de conteúdo formatado.");
  }
  return blocks;
}

export function hasPublishableLegalContent(blocks: LegalDocumentBlock[]) {
  return blocks.some((block) => block.runs.some((run) => /[^\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(run.text)));
}

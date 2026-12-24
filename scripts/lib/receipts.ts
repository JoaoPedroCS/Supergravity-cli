import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "../../src/git/git-command.js";
import { isRecord } from "../../src/util/guards.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import { createHeadlessRedactor, REDACTED } from "./headless-redaction.js";
import { takeUtf8Bytes } from "./session-driver-types.js";
import { compareUtf8Bytes, computeWorkingTreeHash, sha256Hex } from "./working-tree-hash.js";

export const RECEIPT_SCHEMA_VERSION = 1 as const;
export const RECEIPT_FENCE_TAG = "sgy-receipt v1";
export const MAX_RECEIPT_RESULT_BYTES = 4096;

export const RECEIPT_STATUSES = ["pass", "fail", "blocked", "skipped", "unsupported"] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export interface ReceiptVersions {
  readonly sgy: string;
  readonly node: string;
  readonly agy?: string;
}

export type ReceiptJsonPrimitive = string | number | boolean | null;
export type ReceiptResultValue =
  ReceiptJsonPrimitive | readonly ReceiptResultValue[] | { readonly [key: string]: ReceiptResultValue };

export interface ReceiptV1 {
  readonly schemaVersion: 1;
  readonly milestone: string;
  readonly scenarioId: string;
  readonly command: string;
  readonly platform: string;
  readonly versions: ReceiptVersions;
  readonly gitHead: string;
  readonly workingTreeHash: string;
  readonly status: ReceiptStatus;
  readonly exitCode: number | null;
  readonly outputSha256: string;
  readonly result: ReceiptResultValue;
}

export interface ParsedReceiptBlock {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly fenceInfo: string;
  readonly rawBody: string;
  readonly receipt?: ReceiptV1;
  readonly parseError?: string;
}

export interface ReceiptValidationFinding {
  readonly filePath: string;
  readonly line: number;
  readonly scenarioId?: string;
  readonly code:
    | "malformed_block"
    | "invalid_schema"
    | "duplicate_id"
    | "milestone_mismatch"
    | "leak_detected"
    | "output_digest_mismatch"
    | "stale_working_tree_hash";
  readonly message: string;
}

export interface ReceiptDiffValidationResult {
  readonly ok: boolean;
  readonly findings: readonly ReceiptValidationFinding[];
  readonly freshReceipts: readonly { filePath: string; receipt: ReceiptV1 }[];
  readonly historicalReceipts: readonly { filePath: string; receipt: ReceiptV1 }[];
  readonly staleAllowedReceipts: readonly { filePath: string; receipt: ReceiptV1 }[];
}

export interface ReviewFileDiffEntry {
  readonly relPath: string;
  readonly baseContent: string | null;
  readonly targetContent: string | null;
}

const HEX_40_RE = /^[0-9a-f]{40}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const MILESTONE_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SCENARIO_ID_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;

const FORBIDDEN_RESULT_KEY_RE =
  /^(?:raw[_-]?logs?|raw[_-]?outputs?|(?:user[_-]?)?prompts?|tokens?[_-]?raw|(?:access|refresh|session|auth|id|mcp|supergravity[_-]?mcp)[_-]?tokens?|secrets?|passw(?:or)?ds?|passphrases?|api[_-]?keys?|authorizations?|cookies?|credentials?|private[_-]?keys?)$/i;

const MACHINE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`(=:])[A-Za-z]:\\Users\\[^\\/\s"'`]+/g,
  /(?:^|[\s"'`(=:])[A-Za-z]:\/Users\/[^\\/\s"'`]+/g,
  /(?:^|[\s"'`(=:])\/Users\/[^/\s"'`]+/g,
  /(?:^|[\s"'`(=:])\/home\/[^/\s"'`]+/g,
  /(?:^|[\s"'`(=:])(?:\/private)?\/var\/folders\/[^/\s"'`]+/g,
  /(?:^|[\s"'`(=:])[A-Za-z]:[\\/]+[^\s"'`]*\\AppData\\/gi,
];

const FORBIDDEN_SECRET_PATTERNS: readonly RegExp[] = [
  /\bSUPERGRAVITY_MCP_TOKEN\s*[:=]\s*(?!\[redacted\])\S+/i,
  /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{24,}/,
];

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort(compareUtf8Bytes);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return "null";
}

export function computeResultSha256(result: ReceiptResultValue): string {
  return sha256Hex(Buffer.from(canonicalJson(result), "utf8"));
}

export interface SanitizeReceiptOptions {
  readonly repoRoot?: string;
  readonly extraPaths?: readonly string[];
  readonly extraSecrets?: readonly string[];
  readonly maxBytes?: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathReplacements(options: SanitizeReceiptOptions): Array<{ pattern: RegExp; replacement: string }> {
  const entries: Array<{ raw: string; replacement: string }> = [];
  if (options.repoRoot) entries.push({ raw: options.repoRoot, replacement: "<repo>" });
  const home = os.homedir();
  if (home && home.length > 1) entries.push({ raw: home, replacement: "<home>" });
  const tmp = os.tmpdir();
  if (tmp && tmp.length > 1) entries.push({ raw: tmp, replacement: "<tmp>" });
  for (const extra of options.extraPaths ?? []) {
    if (extra && extra.length > 1) entries.push({ raw: extra, replacement: "<path>" });
  }
  entries.sort((a, b) => b.raw.length - a.raw.length);
  const out: Array<{ pattern: RegExp; replacement: string }> = [];
  const seen = new Set<string>();
  for (const { raw, replacement } of entries) {
    const variants = [raw, raw.replaceAll("\\", "/")];
    for (const v of variants) {
      const normalized = v.replace(/[\\/]+$/, "");
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push({
        pattern: new RegExp(escapeRegExp(normalized), process.platform === "win32" ? "gi" : "g"),
        replacement,
      });
    }
  }
  return out;
}

export function sanitizeReceiptText(text: string, options: SanitizeReceiptOptions = {}): string {
  const redactor = createHeadlessRedactor(options.extraSecrets);
  let out = stripTerminalControls(text, { keepLayout: true });
  out = redactor.redactText(out);
  for (const { pattern, replacement } of buildPathReplacements(options)) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/[A-Za-z]:\\Users\\[^\\/\s"'`]+/g, "<home>");
  out = out.replace(/[A-Za-z]:\/Users\/[^\\/\s"'`]+/g, "<home>");
  out = out.replace(/\/Users\/[^/\s"'`]+/g, "<home>");
  out = out.replace(/\/home\/[^/\s"'`]+/g, "<home>");
  out = out.replace(/(?:\/private)?\/var\/folders\/[^/\s"'`]+(?:\/[^/\s"'`]+)*/g, "<tmp>");
  out = out.replace(CONTROL_CHAR_GLOBAL_RE, "");
  return out;
}

function sanitizeNode(
  value: unknown,
  options: SanitizeReceiptOptions,
  depth: number,
  seen: WeakSet<object>,
): ReceiptResultValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") return sanitizeReceiptText(value, options);
  if (depth > 8 || typeof value !== "object") return String(value);
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizeNode(item, options, depth + 1, seen));
  }
  if (!isRecord(value)) return String(value);
  const out: Record<string, ReceiptResultValue> = {};
  for (const key of Object.keys(value).sort(compareUtf8Bytes)) {
    const rawVal = value[key];
    if (rawVal === undefined) continue;
    const cleanKey = sanitizeReceiptText(key, options);
    if (FORBIDDEN_RESULT_KEY_RE.test(key) || FORBIDDEN_RESULT_KEY_RE.test(cleanKey)) {
      out[cleanKey] = REDACTED;
      continue;
    }
    out[cleanKey] = sanitizeNode(rawVal, options, depth + 1, seen);
  }
  return out;
}

export function sanitizeReceiptResult(value: unknown, options: SanitizeReceiptOptions = {}): ReceiptResultValue {
  const maxBytes = options.maxBytes ?? MAX_RECEIPT_RESULT_BYTES;
  const sanitized = sanitizeNode(value, options, 0, new WeakSet<object>());
  const encoded = canonicalJson(sanitized);
  if (Buffer.byteLength(encoded, "utf8") <= maxBytes) return sanitized;
  if (typeof sanitized === "string") {
    const taken = takeUtf8Bytes(sanitized, Math.max(0, maxBytes - 32));
    return `${taken.slice}… [truncated]`;
  }
  const taken = takeUtf8Bytes(encoded, Math.max(0, maxBytes - 64));
  return { truncated: true, preview: `${taken.slice}…` };
}

export interface CreateReceiptInput {
  readonly milestone: string;
  readonly scenarioId: string;
  readonly command: string;
  readonly platform?: string;
  readonly versions: ReceiptVersions;
  readonly gitHead: string;
  readonly workingTreeHash: string;
  readonly status: ReceiptStatus;
  readonly exitCode: number | null;
  readonly result: unknown;
  readonly sanitizeOptions?: SanitizeReceiptOptions;
}

export function createReceipt(input: CreateReceiptInput): ReceiptV1 {
  const sanitizeOptions = input.sanitizeOptions ?? {};
  const command = sanitizeReceiptText(input.command, sanitizeOptions);
  const result = sanitizeReceiptResult(input.result, sanitizeOptions);
  const outputSha256 = computeResultSha256(result);
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    milestone: input.milestone,
    scenarioId: input.scenarioId,
    command,
    platform: input.platform ?? `${process.platform}-${process.arch}`,
    versions: {
      sgy: input.versions.sgy,
      node: input.versions.node,
      ...(input.versions.agy ? { agy: sanitizeReceiptText(input.versions.agy, sanitizeOptions) } : {}),
    },
    gitHead: input.gitHead.toLowerCase(),
    workingTreeHash: input.workingTreeHash.toLowerCase(),
    status: input.status,
    exitCode: input.exitCode,
    outputSha256,
    result,
  };
}

export function formatReceiptBlock(receipt: ReceiptV1): string {
  const ordered: ReceiptV1 = {
    schemaVersion: receipt.schemaVersion,
    milestone: receipt.milestone,
    scenarioId: receipt.scenarioId,
    command: receipt.command,
    platform: receipt.platform,
    versions: {
      sgy: receipt.versions.sgy,
      node: receipt.versions.node,
      ...(receipt.versions.agy !== undefined ? { agy: receipt.versions.agy } : {}),
    },
    gitHead: receipt.gitHead,
    workingTreeHash: receipt.workingTreeHash,
    status: receipt.status,
    exitCode: receipt.exitCode,
    outputSha256: receipt.outputSha256,
    result: receipt.result,
  };
  return `\`\`\`${RECEIPT_FENCE_TAG}\n${JSON.stringify(ordered, null, 2)}\n\`\`\``;
}

function validateReceiptSchema(raw: unknown): { receipt?: ReceiptV1; error?: string } {
  if (!isRecord(raw)) return { error: "Receipt block must be a JSON object" };
  if (raw.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    return { error: `Unsupported receipt schemaVersion: ${String(raw.schemaVersion)}` };
  }
  const allowedKeys = new Set([
    "schemaVersion",
    "milestone",
    "scenarioId",
    "command",
    "platform",
    "versions",
    "gitHead",
    "workingTreeHash",
    "status",
    "exitCode",
    "outputSha256",
    "result",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return { error: `Unknown receipt field: ${key}` };
  }
  if (typeof raw.milestone !== "string" || !MILESTONE_RE.test(raw.milestone)) {
    return { error: `Invalid milestone: ${String(raw.milestone)}` };
  }
  if (typeof raw.scenarioId !== "string" || !SCENARIO_ID_RE.test(raw.scenarioId)) {
    return { error: `Invalid scenarioId: ${String(raw.scenarioId)}` };
  }
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
    return { error: "Receipt command must be a non-empty string" };
  }
  if (typeof raw.platform !== "string" || raw.platform.trim().length === 0) {
    return { error: "Receipt platform must be a non-empty string" };
  }
  if (!isRecord(raw.versions) || typeof raw.versions.sgy !== "string" || typeof raw.versions.node !== "string") {
    return { error: "Receipt versions must include sgy and node strings" };
  }
  if (raw.versions.agy !== undefined && typeof raw.versions.agy !== "string") {
    return { error: "Receipt versions.agy must be a string when present" };
  }
  if (typeof raw.gitHead !== "string" || !HEX_40_RE.test(raw.gitHead)) {
    return { error: `Invalid gitHead SHA: ${String(raw.gitHead)}` };
  }
  if (typeof raw.workingTreeHash !== "string" || !HEX_64_RE.test(raw.workingTreeHash)) {
    return { error: `Invalid workingTreeHash SHA-256: ${String(raw.workingTreeHash)}` };
  }
  if (typeof raw.status !== "string" || !(RECEIPT_STATUSES as readonly string[]).includes(raw.status)) {
    return { error: `Invalid receipt status: ${String(raw.status)}` };
  }
  if (raw.exitCode !== null && (typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode))) {
    return { error: `Invalid receipt exitCode: ${String(raw.exitCode)}` };
  }
  if (raw.status === "pass" && raw.exitCode !== 0) {
    return { error: `Receipt with status "pass" must have exitCode 0 (got ${String(raw.exitCode)})` };
  }
  if ((raw.status === "fail" || raw.status === "blocked") && raw.exitCode === 0) {
    return { error: `Receipt with status "${raw.status}" cannot have exitCode 0` };
  }
  if (typeof raw.outputSha256 !== "string" || !HEX_64_RE.test(raw.outputSha256)) {
    return { error: `Invalid outputSha256 SHA-256: ${String(raw.outputSha256)}` };
  }
  if (raw.result === undefined) {
    return { error: "Receipt result is required" };
  }
  return {
    receipt: {
      schemaVersion: 1,
      milestone: raw.milestone,
      scenarioId: raw.scenarioId,
      command: raw.command,
      platform: raw.platform,
      versions: {
        sgy: raw.versions.sgy,
        node: raw.versions.node,
        ...(raw.versions.agy !== undefined ? { agy: raw.versions.agy } : {}),
      },
      gitHead: raw.gitHead,
      workingTreeHash: raw.workingTreeHash,
      status: raw.status as ReceiptStatus,
      exitCode: raw.exitCode,
      outputSha256: raw.outputSha256,
      result: raw.result as ReceiptResultValue,
    },
  };
}

export function findReceiptLeaks(receipt: ReceiptV1): string[] {
  const leaks: string[] = [];
  const checkString = (label: string, text: string) => {
    if (CONTROL_CHAR_RE.test(text)) {
      leaks.push(`${label} contains raw terminal control characters`);
    }
    for (const pattern of MACHINE_PATH_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(text)) {
        leaks.push(`${label} contains a machine-specific path`);
        break;
      }
    }
    for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(text)) {
        leaks.push(`${label} contains a secret or raw media payload`);
        break;
      }
    }
  };

  checkString("command", receipt.command);
  checkString("platform", receipt.platform);
  checkString("versions.sgy", receipt.versions.sgy);
  checkString("versions.node", receipt.versions.node);
  if (receipt.versions.agy) checkString("versions.agy", receipt.versions.agy);

  const encodedResult = canonicalJson(receipt.result);
  if (Buffer.byteLength(encodedResult, "utf8") > MAX_RECEIPT_RESULT_BYTES) {
    leaks.push(`result exceeds ${MAX_RECEIPT_RESULT_BYTES} bytes`);
  }

  const visit = (node: unknown, pointer: string) => {
    if (typeof node === "string") {
      checkString(pointer, node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${pointer}[${index}]`));
      return;
    }
    if (isRecord(node)) {
      for (const [key, val] of Object.entries(node)) {
        checkString(`${pointer}[key:${key}]`, key);
        if (FORBIDDEN_RESULT_KEY_RE.test(key) && val !== REDACTED) {
          leaks.push(`${pointer}.${key} uses forbidden raw-data key`);
        }
        visit(val, `${pointer}.${key}`);
      }
    }
  };
  visit(receipt.result, "result");

  return leaks;
}

export function parseReviewReceipts(markdown: string, filePath: string): ParsedReceiptBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: ParsedReceiptBlock[] = [];
  let activeFence: { char: string; count: number; info: string; startLine: number; body: string[] } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNum = i + 1;

    if (!activeFence) {
      const openMatch = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        const fence = openMatch[1]!;
        const info = openMatch[2]!.trim();
        activeFence = { char: fence[0]!, count: fence.length, info, startLine: lineNum, body: [] };
      }
      continue;
    }

    const closeMatch = new RegExp(`^\\s{0,3}${activeFence.char}{${activeFence.count},}\\s*$`).exec(line);
    if (closeMatch) {
      if (activeFence.info === "sgy-receipt" || activeFence.info.startsWith("sgy-receipt ")) {
        const rawBody = activeFence.body.join("\n");
        if (activeFence.info !== RECEIPT_FENCE_TAG) {
          blocks.push({
            filePath,
            startLine: activeFence.startLine,
            endLine: lineNum,
            fenceInfo: activeFence.info,
            rawBody,
            parseError: `Unsupported receipt fence tag "${activeFence.info}" (expected "${RECEIPT_FENCE_TAG}")`,
          });
        } else {
          try {
            const parsed = JSON.parse(rawBody) as unknown;
            const validated = validateReceiptSchema(parsed);
            blocks.push({
              filePath,
              startLine: activeFence.startLine,
              endLine: lineNum,
              fenceInfo: activeFence.info,
              rawBody,
              ...(validated.receipt ? { receipt: validated.receipt } : { parseError: validated.error }),
            });
          } catch (error) {
            blocks.push({
              filePath,
              startLine: activeFence.startLine,
              endLine: lineNum,
              fenceInfo: activeFence.info,
              rawBody,
              parseError: `Malformed receipt JSON: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
      }
      activeFence = null;
      continue;
    }

    activeFence.body.push(line);
  }

  if (activeFence && (activeFence.info === "sgy-receipt" || activeFence.info.startsWith("sgy-receipt "))) {
    blocks.push({
      filePath,
      startLine: activeFence.startLine,
      endLine: lines.length,
      fenceInfo: activeFence.info,
      rawBody: activeFence.body.join("\n"),
      parseError: "Unclosed sgy-receipt fenced block",
    });
  }

  return blocks;
}

export function extractReviewMilestoneFromPath(relPath: string): string | null {
  const normalized = relPath.replaceAll("\\", "/");
  const match = /^docs\/workflow\/reviews\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\.md$/.exec(normalized);
  return match ? match[1]! : null;
}

export function isReviewMarkdownPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  return normalized.startsWith("docs/workflow/reviews/") && normalized.endsWith(".md");
}

function receiptKey(receipt: Pick<ReceiptV1, "milestone" | "scenarioId">): string {
  return `${receipt.milestone}::${receipt.scenarioId}`;
}

export function receiptsAreEqual(a: ReceiptV1, b: ReceiptV1): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export function validateReviewReceiptsDiff(params: {
  readonly reviewFiles: readonly ReviewFileDiffEntry[];
  readonly unchangedReviewFiles?: readonly { readonly relPath: string; readonly content: string }[];
  readonly currentWorkingTreeHash: string;
  readonly allowStaleForFiles?: ReadonlySet<string>;
}): ReceiptDiffValidationResult {
  const findings: ReceiptValidationFinding[] = [];
  const freshReceipts: Array<{ filePath: string; receipt: ReceiptV1 }> = [];
  const historicalReceipts: Array<{ filePath: string; receipt: ReceiptV1 }> = [];
  const staleAllowedReceipts: Array<{ filePath: string; receipt: ReceiptV1 }> = [];
  const globalSeen = new Map<string, string>();

  for (const unchanged of params.unchangedReviewFiles ?? []) {
    for (const block of parseReviewReceipts(unchanged.content, unchanged.relPath)) {
      if (block.receipt) globalSeen.set(receiptKey(block.receipt), unchanged.relPath);
    }
  }

  for (const file of params.reviewFiles) {
    if (file.targetContent === null) continue;

    const expectedMilestone = extractReviewMilestoneFromPath(file.relPath);
    const targetBlocks = parseReviewReceipts(file.targetContent, file.relPath);
    const baseBlocks = file.baseContent !== null ? parseReviewReceipts(file.baseContent, file.relPath) : [];
    const baseByKey = new Map<string, ParsedReceiptBlock>();
    for (const block of baseBlocks) {
      if (block.receipt) baseByKey.set(receiptKey(block.receipt), block);
    }

    const seenInFile = new Set<string>();
    for (const block of targetBlocks) {
      if (block.parseError || !block.receipt) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          code:
            block.parseError?.startsWith("Unsupported receipt") ||
            block.parseError?.startsWith("Malformed") ||
            block.parseError?.startsWith("Unclosed")
              ? "malformed_block"
              : "invalid_schema",
          message: block.parseError ?? "Invalid receipt block",
        });
        continue;
      }

      const receipt = block.receipt;
      const key = receiptKey(receipt);
      if (seenInFile.has(key) || globalSeen.has(key)) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          scenarioId: receipt.scenarioId,
          code: "duplicate_id",
          message: `Duplicate receipt ID (${receipt.milestone} / ${receipt.scenarioId})`,
        });
        continue;
      }
      seenInFile.add(key);
      globalSeen.set(key, file.relPath);

      const baseBlock = baseByKey.get(key);
      const isUnchanged = baseBlock?.receipt !== undefined && receiptsAreEqual(baseBlock.receipt, receipt);
      if (isUnchanged) {
        historicalReceipts.push({ filePath: file.relPath, receipt });
        continue;
      }

      let blockValid = true;
      if (!expectedMilestone) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          scenarioId: receipt.scenarioId,
          code: "milestone_mismatch",
          message: `Receipts must live in a versioned review file (docs/workflow/reviews/<version>.md), not "${file.relPath}"`,
        });
        blockValid = false;
      } else if (receipt.milestone !== expectedMilestone) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          scenarioId: receipt.scenarioId,
          code: "milestone_mismatch",
          message: `Receipt milestone "${receipt.milestone}" does not match review file "${expectedMilestone}"`,
        });
        blockValid = false;
      }

      const leaks = findReceiptLeaks(receipt);
      for (const leak of leaks) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          scenarioId: receipt.scenarioId,
          code: "leak_detected",
          message: leak,
        });
        blockValid = false;
      }

      const expectedOutputHash = computeResultSha256(receipt.result);
      if (receipt.outputSha256 !== expectedOutputHash) {
        findings.push({
          filePath: file.relPath,
          line: block.startLine,
          scenarioId: receipt.scenarioId,
          code: "output_digest_mismatch",
          message: `outputSha256 mismatch for ${receipt.scenarioId}: recorded ${receipt.outputSha256}, computed ${expectedOutputHash}`,
        });
        blockValid = false;
      }

      if (receipt.workingTreeHash !== params.currentWorkingTreeHash) {
        if (params.allowStaleForFiles?.has(file.relPath)) {
          staleAllowedReceipts.push({ filePath: file.relPath, receipt });
        } else {
          findings.push({
            filePath: file.relPath,
            line: block.startLine,
            scenarioId: receipt.scenarioId,
            code: "stale_working_tree_hash",
            message: `workingTreeHash mismatch for ${receipt.scenarioId}: recorded ${receipt.workingTreeHash}, current ${params.currentWorkingTreeHash}`,
          });
          blockValid = false;
        }
        continue;
      }

      if (blockValid) {
        freshReceipts.push({ filePath: file.relPath, receipt });
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    freshReceipts,
    historicalReceipts,
    staleAllowedReceipts,
  };
}

export function writeTextFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let written = false;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o644 });
    written = true;
    const maxAttempts = process.platform === "win32" ? 5 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tempPath, filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
          const until = Date.now() + attempt * 20;
          while (Date.now() < until) {
            // Short synchronous backoff for transient Windows AV/indexer rename locks.
          }
          continue;
        }
        throw error;
      }
    }
  } finally {
    if (written && fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {}
    }
  }
}

export function upsertReviewReceipts(
  filePath: string,
  milestone: string,
  incomingReceipts: readonly ReceiptV1[],
  options: { readonly pruneScenarioIds?: ReadonlySet<string> } = {},
): string {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n")
    : `# ${milestone} Check\n`;

  const lines = existing.split("\n");
  const blocks = parseReviewReceipts(existing, filePath);
  const incomingByKey = new Map(incomingReceipts.map((r) => [receiptKey(r), r] as const));
  const replacedKeys = new Set<string>();

  const edits: Array<{ startIdx: number; endIdx: number; replacementLines: string[] }> = [];
  for (const block of blocks) {
    if (!block.receipt) continue;
    const key = receiptKey(block.receipt);
    const updated = incomingByKey.get(key);
    if (updated) {
      replacedKeys.add(key);
      edits.push({
        startIdx: block.startLine - 1,
        endIdx: block.endLine - 1,
        replacementLines: formatReceiptBlock(updated).split("\n"),
      });
    } else if (block.receipt.milestone === milestone && options.pruneScenarioIds?.has(block.receipt.scenarioId)) {
      edits.push({
        startIdx: block.startLine - 1,
        endIdx: block.endLine - 1,
        replacementLines: [],
      });
    }
  }

  edits.sort((a, b) => b.startIdx - a.startIdx);
  for (const rep of edits) {
    lines.splice(rep.startIdx, rep.endIdx - rep.startIdx + 1, ...rep.replacementLines);
  }

  const remaining = incomingReceipts.filter((r) => !replacedKeys.has(receiptKey(r)));
  if (remaining.length > 0) {
    const newBlocksText = remaining.map((receipt) => formatReceiptBlock(receipt)).join("\n\n");
    const sectionIdx = lines.findIndex((line) => /^##\s+Verification receipts\b/.test(line));
    if (sectionIdx === -1) {
      let nextText = lines.join("\n").replace(/\n+$/, "");
      nextText += `\n\n## Verification receipts\n\n${newBlocksText}\n`;
      writeTextFileAtomic(filePath, nextText);
      return nextText;
    }
    let insertIdx = lines.length;
    for (let i = sectionIdx + 1; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i]!)) {
        insertIdx = i;
        break;
      }
    }
    while (insertIdx > sectionIdx + 1 && lines[insertIdx - 1]!.trim() === "") {
      insertIdx -= 1;
    }
    const insertedLines = ["", ...newBlocksText.split("\n"), ...(insertIdx < lines.length ? [""] : [])];
    lines.splice(insertIdx, 0, ...insertedLines);
  }

  const nextText = `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "")}\n`;
  writeTextFileAtomic(filePath, nextText);
  return nextText;
}

export interface ReceiptContext {
  readonly milestone: string;
  readonly sgyVersion: string;
  readonly gitHead: string;
  readonly workingTreeHash: string;
  readonly repoRoot: string;
}

export async function collectReceiptContext(
  repoRoot = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReceiptContext> {
  let sgyVersion = "0.0.0";
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.version === "string") sgyVersion = parsed.version;
  } catch {}
  const headRes = await runGit(["rev-parse", "HEAD"], { cwd: repoRoot, env, timeoutMs: 10_000, maxBytes: 4096 });
  const gitHead =
    headRes.ok && HEX_40_RE.test(headRes.stdout.toString("utf8").trim().toLowerCase())
      ? headRes.stdout.toString("utf8").trim().toLowerCase()
      : "0".repeat(40);
  const { hash: workingTreeHash } = await computeWorkingTreeHash(repoRoot, { env });
  return {
    milestone: sgyVersion,
    sgyVersion,
    gitHead,
    workingTreeHash,
    repoRoot,
  };
}

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentEventLike } from "./agent-event-wire";
import { OWC_TOKEN_SOURCE } from "./owc-tokens";

/** Resolve-only view of a vault. Display never calls tokenFor. */
export interface OwcResolveVault {
  resolve(token: string): string | undefined;
}

/** The vault server as display sees it: values of the tokens it asks for, through the unlocked session. */
interface RemoteVault {
  stateDir: string;
  detokenize(tokens: string[]): Promise<Record<string, string | null>>;
}

export interface TextPair {
  text: string;
  rawText?: string;
}

export interface OwcDisplay {
  /** Fetches the values of the tokens in `value` that are not known yet. Await it before presenting. */
  prepare(value: unknown): Promise<void>;
  presentMessage<T>(message: T): T;
  presentContext<T extends { messages: unknown[] }>(ctx: T): T;
  presentText(text: string): string;
  presentTextPair(text: string): TextPair;
  isIdentity: boolean;
}

const HELD_LIMIT = 16;
const OPEN_TOKEN = "⟦";
const CLOSE_TOKEN = "⟧";
const PARTIAL_TOKEN = /^⟦(?:[A-Z]{0,6}|[A-Z]{2,6}:(?:[0-9A-HJKMNP-TV-Z]{0,8})?)$/;
const TOKEN_FLAGS = "gu";
const VAULT_ID_RE = /^[0-9a-f]{32}$/i;
// The server takes at most this many tokens in one detokenize call.
const DETOKENIZE_BATCH = 500;
// Values held in memory per project; the oldest go first.
const CACHE_LIMIT = 10_000;

const PATH_KEYS = new Set([
  "path",
  "file_path",
  "filePath",
  "filename",
  "dir",
  "cwd",
  "destination",
  "old_path",
  "new_path",
]);

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const piWebDir = path.resolve(moduleDir, "..");
const projectRoot = piWebDir;

/** How one token shows; a streamed block keeps the first answer so the text already sent stays a prefix. */
type Decisions = Map<string, string>;

interface Engine {
  text(value: string, decided?: Decisions): string;
  input(value: unknown): unknown;
  prepare(value: unknown): Promise<void>;
}

interface PiOwcApi {
  findRoot(start: string): string;
  openRemote(root: string): RemoteVault;
  readSession(stateDir: string): string | undefined;
}

interface StreamBuffer {
  raw: string;
  emitted: string;
  decided: Decisions;
}

const warned = new Set<string>();
const displayByRoot = new Map<string, OwcDisplay>();
let loadPromise: Promise<PiOwcApi | null> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

function callable(value: unknown, name: string): (...args: unknown[]) => unknown {
  if (typeof value !== "function") throw new Error(`pi-owc ${name} missing`);
  return (...args: unknown[]) => (value as (...args: unknown[]) => unknown)(...args);
}

function isResolveVault(value: unknown): value is OwcResolveVault {
  return isRecord(value) && typeof value.resolve === "function";
}

export async function importFile(filePath: string, cacheKey?: string): Promise<Record<string, unknown>> {
  const href = pathToFileURL(filePath).href;
  // A key makes a distinct module URL. Node never drops the first file URL it
  // imported, and Next does not watch this sibling package.
  const loaded: unknown = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ (cacheKey ? `${href}?${cacheKey}` : href));
  return isRecord(loaded) ? loaded : {};
}

export function piOwcCandidates(): string[] {
  const candidates = [
    process.env.OWC_PI_OWC_DIR,
    path.join(projectRoot, "pi-owc"),
    path.resolve(piWebDir, "..", "pi-owc"),
  ];
  return candidates.filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
}

function bindApi(
  client: Record<string, unknown>,
  rootEnv: Record<string, unknown>,
  project: Record<string, unknown>,
): PiOwcApi {
  const openRemoteFn = callable(client.openRemote, "openRemote");
  const readSessionFn = callable(client.readSession, "readSession");
  const loadRootEnvFn = callable(rootEnv.loadRootEnv, "loadRootEnv");
  const findRootFn = callable(project.findRoot, "findRoot");
  return {
    findRoot(start) {
      const root = findRootFn(start);
      if (typeof root !== "string" || root.length === 0) {
        throw new Error("pi-owc findRoot returned an empty root");
      }
      return root;
    },
    openRemote(root) {
      const remote = openRemoteFn(root, loadRootEnvFn(root, process.env));
      if (!isRecord(remote) || typeof remote.stateDir !== "string" || typeof remote.detokenize !== "function") {
        throw new Error("pi-owc openRemote returned an unusable client");
      }
      return remote as unknown as RemoteVault;
    },
    readSession(stateDir) {
      const id = readSessionFn(stateDir);
      return typeof id === "string" ? id : undefined;
    },
  };
}

function loadPiOwc(): Promise<PiOwcApi | null> {
  if (loadPromise) return loadPromise;
  // A miss must not latch. pi-owc may appear later, and warnOnce already limits the log.
  const pending: Promise<PiOwcApi | null> = (async () => {
    try {
      const dir = piOwcCandidates().find((candidate) => existsSync(path.join(candidate, "lib", "vault-client.js")));
      if (!dir) throw new Error("pi-owc not found");
      const [client, rootEnv, project] = await Promise.all([
        importFile(path.join(dir, "lib", "vault-client.js")),
        importFile(path.join(dir, "lib", "root-env.js")),
        importFile(path.join(dir, "lib", "project.js")),
      ]);
      return bindApi(client, rootEnv, project);
    } catch (error) {
      warnOnce("load", `[owc-display] pi-owc stayed unloaded (${errorMessage(error)})`);
      return null;
    }
  })();
  loadPromise = pending;
  void pending.then((api) => {
    if (api === null && loadPromise === pending) loadPromise = undefined;
  });
  return pending;
}

function copyJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => copyJson(item));
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) copy[key] = copyJson(child);
  return copy;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameValue(item, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) return false;
    return leftKeys.every((key) => sameValue(left[key], right[key]));
  }
  return false;
}

function tokensOf(text: string): string[] {
  return text.match(new RegExp(OWC_TOKEN_SOURCE, TOKEN_FLAGS)) ?? [];
}

function detokenizeTextLocal(text: string, resolve: (token: string) => string | undefined, decided?: Decisions): string {
  const pattern = new RegExp(OWC_TOKEN_SOURCE, TOKEN_FLAGS);
  return text.replace(pattern, (token) => {
    const earlier = decided?.get(token);
    if (earlier !== undefined) return earlier;
    const shown = resolve(token) ?? token;
    decided?.set(token, shown);
    return shown;
  });
}

/** Every string in `input` but path fields, which keep their tokens. */
function walkInput(input: unknown, onText: (text: string) => string): unknown {
  function walk(node: unknown, key: string | undefined): unknown {
    if (typeof node === "string") {
      if (key !== undefined && PATH_KEYS.has(key)) return node;
      return onText(node);
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, key));
    if (isRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const [childKey, child] of Object.entries(node)) out[childKey] = walk(child, childKey);
      return out;
    }
    return node;
  }
  return walk(input, undefined);
}

function tokensInValue(value: unknown): Set<string> {
  const found = new Set<string>();
  walkInput(value, (text) => {
    for (const token of tokensOf(text)) found.add(token);
    return text;
  });
  return found;
}

function engineFromResolver(resolve: (token: string) => string | undefined, prepare: Engine["prepare"]): Engine {
  return {
    text: (value, decided) => detokenizeTextLocal(value, resolve, decided),
    input: (value) => walkInput(copyJson(value), (text) => detokenizeTextLocal(text, resolve)),
    prepare,
  };
}

const noPrepare: Engine["prepare"] = async () => {};

/**
 * Values the vault server gave this process, for the session a person unlocked. They are dropped when
 * that session ends or changes, so locking the vault hides them again at the next prepare.
 */
class TokenCache {
  private readonly values = new Map<string, string | null>();
  private sessionId: string | undefined;

  constructor(private readonly api: PiOwcApi, private readonly remote: RemoteVault, private readonly root: string) {}

  resolve(token: string): string | undefined {
    return this.values.get(token) ?? undefined;
  }

  async prepare(value: unknown): Promise<void> {
    const session = this.api.readSession(this.remote.stateDir);
    if (session !== this.sessionId) {
      this.values.clear();
      this.sessionId = session;
    }
    if (!session) return;
    const missing = [...tokensInValue(value)].filter((token) => !this.values.has(token));
    for (let index = 0; index < missing.length; index += DETOKENIZE_BATCH) {
      let values: Record<string, string | null>;
      try {
        values = await this.remote.detokenize(missing.slice(index, index + DETOKENIZE_BATCH));
      } catch (error) {
        // A refused session or an unreachable server leaves the tokens showing; the next prepare retries.
        warnOnce(`detokenize\0${this.root}`, `[owc-display] tokens stay hidden for ${this.root} (${errorMessage(error)})`);
        return;
      }
      if (this.sessionId !== session) return;
      for (const [token, raw] of Object.entries(values)) this.remember(token, typeof raw === "string" ? raw : null);
    }
  }

  private remember(token: string, raw: string | null): void {
    if (this.values.size >= CACHE_LIMIT) {
      const oldest = this.values.keys().next().value;
      if (oldest !== undefined) this.values.delete(oldest);
    }
    this.values.set(token, raw);
  }
}

const engines = new WeakMap<OwcDisplay, Engine>();

function createDisplay(engine: Engine, isIdentity: boolean): OwcDisplay {
  function presentTextPair(text: string): TextPair {
    const next = engine.text(text);
    if (next === text) return { text };
    return { text: next, rawText: text };
  }

  function presentBlock(block: unknown): unknown {
    if (!isRecord(block)) return block;
    if (block.type === "text" && typeof block.text === "string") {
      const pair = presentTextPair(block.text);
      if (pair.rawText === undefined) return block;
      return { ...block, text: pair.text, rawText: pair.rawText };
    }
    if (block.type === "thinking" && typeof block.thinking === "string") {
      const pair = presentTextPair(block.thinking);
      if (pair.rawText === undefined) return block;
      return { ...block, thinking: pair.text, rawThinking: pair.rawText };
    }
    if (block.type === "toolCall" && isRecord(block.input)) {
      const input = engine.input(block.input);
      if (sameValue(input, block.input)) return block;
      return { ...block, input, modelInput: copyJson(block.input) };
    }
    return block;
  }

  function presentBlocks(blocks: unknown[]): unknown[] {
    let next: unknown[] | undefined;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      const presented = presentBlock(block);
      if (presented === block) {
        if (next) next.push(block);
        continue;
      }
      next ??= blocks.slice(0, index);
      next.push(presented);
    }
    return next ?? blocks;
  }

  function presentStringContent<T extends Record<string, unknown>>(message: T): T {
    const { content } = message;
    if (typeof content === "string") {
      const pair = presentTextPair(content);
      if (pair.rawText === undefined) return message;
      return { ...message, content: pair.text, rawContent: pair.rawText };
    }
    return presentBlockContent(message);
  }

  function presentBlockContent<T extends Record<string, unknown>>(message: T): T {
    const { content } = message;
    if (!Array.isArray(content)) return message;
    const blocks = presentBlocks(content);
    if (blocks === content) return message;
    return { ...message, content: blocks };
  }

  function presentBash(message: Record<string, unknown>): Record<string, unknown> {
    let next: Record<string, unknown> | undefined;
    for (const field of ["output", "content"] as const) {
      const value = (next ?? message)[field];
      if (typeof value !== "string") continue;
      const text = engine.text(value);
      if (text === value) continue;
      next ??= { ...message };
      next[field] = text;
    }
    return next ?? message;
  }

  function presentMessage<T>(message: T): T {
    if (!isRecord(message)) return message;
    switch (message.role) {
      case "user":
      case "custom":
        return presentStringContent(message) as T;
      case "assistant":
      case "toolResult":
        return presentBlockContent(message) as T;
      case "bashExecution":
        return presentBash(message) as T;
      default:
        return message;
    }
  }

  function presentContext<T extends { messages: unknown[] }>(ctx: T): T {
    const { messages } = ctx;
    if (!Array.isArray(messages)) return ctx;
    let next: unknown[] | undefined;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      const presented = presentMessage(message);
      if (presented === message) {
        if (next) next.push(message);
        continue;
      }
      next ??= messages.slice(0, index);
      next.push(presented);
    }
    if (!next) return ctx;
    return { ...ctx, messages: next };
  }

  const display: OwcDisplay = {
    prepare: (value) => engine.prepare(value),
    presentMessage,
    presentContext,
    presentText: (text) => presentTextPair(text).text,
    presentTextPair,
    isIdentity,
  };
  engines.set(display, engine);
  return display;
}

const identityEngine: Engine = {
  text: (value) => value,
  input: (value) => value,
  prepare: noPrepare,
};

const identityDisplay = createDisplay(identityEngine, true);

/**
 * Synchronous seam for tests. It cannot await the runtime import of pi-owc,
 * so it uses the same token grammar. displayForCwd calls the loaded functions.
 */
export function displayFromVault(vault: OwcResolveVault | null, _root?: string): OwcDisplay {
  if (!vault) return identityDisplay;
  return createDisplay(engineFromResolver((token) => vault.resolve(token), noPrepare), false);
}

export function presentContentBlocks(display: OwcDisplay, content: unknown): unknown {
  const presented = display.presentMessage({ role: "toolResult", toolCallId: "", content });
  if (!isRecord(presented)) return content;
  return presented.content;
}

function readVaultId(root: string): string | undefined {
  const idPath = path.join(root, ".owc", "vault-id");
  if (!existsSync(idPath)) return undefined;
  const id = readFileSync(idPath, "utf8").trim();
  if (!VAULT_ID_RE.test(id)) return undefined;
  return id.toLowerCase();
}

function displayForRoot(api: PiOwcApi, root: string): OwcDisplay {
  const cached = displayByRoot.get(root);
  if (cached) return cached;
  // A project that never ran a session has no vault-id; display does not create one.
  if (!readVaultId(root)) {
    warnOnce(root, `[owc-display] no vault for ${root}`);
    return identityDisplay;
  }
  try {
    const cache = new TokenCache(api, api.openRemote(root), root);
    const display = createDisplay(engineFromResolver((token) => cache.resolve(token), (value) => cache.prepare(value)), false);
    displayByRoot.set(root, display);
    return display;
  } catch (error) {
    warnOnce(root, `[owc-display] vault stayed closed for ${root} (${errorMessage(error)})`);
    return identityDisplay;
  }
}

export async function displayForCwd(cwd: string | undefined): Promise<OwcDisplay> {
  if (!cwd) return identityDisplay;
  const api = await loadPiOwc();
  if (!api) return identityDisplay;

  const resolved = path.resolve(cwd);
  let root: string;
  try {
    root = api.findRoot(resolved);
  } catch (error) {
    const key = `missing-root\0${resolved}`;
    const cached = displayByRoot.get(key);
    if (cached) return cached;
    warnOnce(key, `[owc-display] no project root for ${resolved} (${errorMessage(error)})`);
    displayByRoot.set(key, identityDisplay);
    return identityDisplay;
  }
  return displayForRoot(api, root);
}

/** Code units at the end of `text` that form an unfinished token. A closed token is never held. */
export function heldSuffixLength(text: string): number {
  const start = Math.max(0, text.length - HELD_LIMIT);
  const mark = text.lastIndexOf(OPEN_TOKEN);
  if (mark < start) return 0;
  const suffix = text.slice(mark);
  if (suffix.endsWith(CLOSE_TOKEN)) return 0;
  if (!PARTIAL_TOKEN.test(suffix)) return 0;
  return suffix.length;
}

function committedText(engine: Engine, raw: string, decided: Decisions): string {
  const held = heldSuffixLength(raw);
  const committed = held === 0 ? raw : raw.slice(0, -held);
  return engine.text(committed, decided);
}

function assistantUpdate(event: AgentEventLike): Record<string, unknown> | undefined {
  const update = event.assistantMessageEvent;
  if (!isRecord(update) || typeof update.type !== "string") return undefined;
  return update;
}

function withAssistantUpdate(event: AgentEventLike, update: Record<string, unknown>, patch: Record<string, unknown>): AgentEventLike {
  return { ...event, assistantMessageEvent: { ...update, ...patch } };
}

export function createDisplayEventTransformer(
  display: OwcDisplay,
): (event: AgentEventLike) => AgentEventLike | null {
  if (display.isIdentity) return (event) => event;
  const engine = engines.get(display) ?? identityEngine;

  const buffers = new Map<number, StreamBuffer>();

  // Values come from the cache without waiting. A result's tokens are fetched as it ends, so the
  // reply that repeats them usually finds them; message_end shows the whole message again.
  function prime(value: unknown): void {
    void engine.prepare(value).catch(() => undefined);
  }

  function seed(index: number, raw: string): string {
    const decided: Decisions = new Map();
    const emitted = committedText(engine, raw, decided);
    buffers.set(index, { raw, emitted, decided });
    return emitted;
  }

  // toolcall_* events keep partial JSON, and toolcall_end replaces the block
  // before message_end. Only text and thinking are safe to present here.
  function presentAssistantStart(message: Record<string, unknown>): unknown {
    const { content } = message;
    if (!Array.isArray(content)) return message;
    let next: unknown[] | undefined;
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      let presented = block;
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        const emitted = seed(index, block.text);
        if (emitted !== block.text) presented = { ...block, text: emitted };
      } else if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") {
        const emitted = seed(index, block.thinking);
        if (emitted !== block.thinking) presented = { ...block, thinking: emitted };
      }
      if (presented === block) {
        if (next) next.push(block);
        continue;
      }
      next ??= content.slice(0, index);
      next.push(presented);
    }
    if (!next) return message;
    return { ...message, content: next };
  }

  function onDelta(event: AgentEventLike, update: Record<string, unknown>): AgentEventLike | null {
    if (typeof update.delta !== "string" || typeof update.contentIndex !== "number") return event;
    const index = update.contentIndex;
    const buffer = buffers.get(index) ?? { raw: "", emitted: "", decided: new Map() };
    buffer.raw += update.delta;
    const full = committedText(engine, buffer.raw, buffer.decided);
    const piece = full.slice(buffer.emitted.length);
    buffer.emitted = full;
    buffers.set(index, buffer);
    if (piece.length === 0) return null;
    return withAssistantUpdate(event, update, { delta: piece });
  }

  function onEnd(event: AgentEventLike, update: Record<string, unknown>): AgentEventLike {
    if (typeof update.contentIndex === "number") buffers.delete(update.contentIndex);
    if (typeof update.content !== "string") return event;
    const content = display.presentText(update.content);
    if (content === update.content) return event;
    return withAssistantUpdate(event, update, { content });
  }

  return (event) => {
    if (event.type === "message_start") {
      buffers.clear();
      if (!isRecord(event.message) || event.message.role !== "assistant") return event;
      const message = presentAssistantStart(event.message);
      if (message === event.message) return event;
      return { ...event, message };
    }

    if (event.type === "message_end") {
      buffers.clear();
      if ("message" in event) prime(event.message);
      if (!("message" in event)) return event;
      const message = display.presentMessage(event.message);
      if (message === event.message) return event;
      return { ...event, message };
    }

    if (event.type === "message_update") {
      const update = assistantUpdate(event);
      if (!update) return event;
      const kind = update.type;
      if (typeof kind === "string" && kind.startsWith("toolcall_")) return event;
      if (kind === "text_start" || kind === "thinking_start") {
        if (typeof update.contentIndex === "number") buffers.delete(update.contentIndex);
        return event;
      }
      if (kind === "text_delta" || kind === "thinking_delta") return onDelta(event, update);
      if (kind === "text_end" || kind === "thinking_end") return onEnd(event, update);
      return event;
    }

    if (event.type === "tool_execution_end") prime(event);

    if (event.type === "tool_execution_update") {
      const partial = event.partialResult;
      if (!isRecord(partial) || !Array.isArray(partial.content)) return event;
      const content = presentContentBlocks(display, partial.content);
      if (content === partial.content) return event;
      return { ...event, partialResult: { ...partial, content } };
    }

    return event;
  };
}

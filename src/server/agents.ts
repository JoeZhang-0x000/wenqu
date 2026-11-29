import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { t } from '../shared/i18n.js';
import { IMAGE_BACKENDS, type AgentBackend } from '../shared/types.js';

export interface AgentRequest {
  backend: AgentBackend;
  model?: string;
  /** Thinking level. Each CLI has its own flag for it. */
  thinking?: string;
  system: string;
  prompt: string;
  /** Images to show the model along with the prompt, which refers to them by number in this order. */
  images?: AgentImage[];
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
}

export interface AgentImage {
  path: string;
  mediaType: string;
}

/** Copied into the working directory under plain names, so no path from the vault reaches a command line. */
const imageName = (image: AgentImage, i: number) => `image-${i + 1}${extname(image.path).toLowerCase()}`;

/** Claude Code takes images only as content blocks in a stream-json message. */
function claudeMessage(req: AgentRequest): string {
  const images = (req.images ?? []).flatMap((image, i) => [
    { type: 'text', text: `Image ${i + 1}:` },
    { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: readFileSync(image.path).toString('base64') } },
  ]);
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: req.prompt }, ...images] } })}\n`;
}

interface AdapterState {
  final?: string;
  /** The id a CLI gave this run, for a CLI that saves every run where the user's own history is. */
  conversation?: string;
}

interface Adapter {
  /** Command-line arguments. The prompt always goes through stdin. */
  args(req: AgentRequest): string[];
  /** Writes any files the arguments refer to into the working directory. */
  setup?(req: AgentRequest, cwd: string): void;
  stdin(req: AgentRequest): string;
  /** Handles one JSON line and returns visible text, or throws on a fatal agent error. */
  parse(event: any, state: AdapterState): string | undefined;
  /** Runs once the CLI has exited, however it ended. */
  finish?(state: AdapterState): void;
}

const DSH_APP_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

/** The desktop app doesn't put its CLI on PATH, so it's found inside the app when nothing else is. */
export function agentCommand(backend: AgentBackend): string {
  if (backend !== 'dsh') return backend;
  const onPath = (process.env.PATH ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, 'dsh')));
  return !onPath && existsSync(DSH_APP_CLI) ? DSH_APP_CLI : 'dsh';
}

/** dsh has no flags for this, so these rows of its plugin list are switched off by a patch file. */
const DSH_DISABLED = [
  'tool-plugin-manager', 'tool-working-directory', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search',
  'tool-skill', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
  'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web', 'plan-mode',
  // Reads AGENTS.md files, and spends a model call on naming the session.
  'agent-instructions', 'session-title-llm',
];
const DSH_DEFAULT_MODEL = 'deepseek-flash';

/** JSON is valid YAML, and quoting every value keeps a model name from being read as a YAML tag. */
export function dshPatch(req: Pick<AgentRequest, 'model' | 'thinking'>, cwd: string): string {
  const rows: unknown[] = [
    ...DSH_DISABLED.map((id) => ({ id, disabled: true })),
    // The executor is chosen by which one is mounted; `tools.mode` was removed in dsh 0.2.2.
    { id: 'tool-executor-ptc', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(cwd, 'sessions') } },
  ];
  if (req.model || req.thinking) {
    const selection = { provider: 'deepseek-official', model: req.model || DSH_DEFAULT_MODEL, ...(req.thinking ? { reasoningEffort: req.thinking } : {}) };
    rows.push({ id: 'agent-default-model', config: selection });
  }
  return rows.map((row) => `- ${JSON.stringify(row)}`).join('\n') + '\n';
}

const AGY_AGENT = 'wenqu';

/**
 * agy has no flags for a system prompt or for tools, but an agent defined in the working directory
 * sets both: the body is its system prompt, passed on as written, and `tools: []` leaves only agy's
 * `manage_task`, which can do nothing here since the run has no background tasks to manage.
 */
export function agyAgent(system: string): string {
  const head = [`name: ${AGY_AGENT}`, 'description: Answers from the prompt alone.', 'tools: []', 'subagent: false', 'commandExecutionPolicy: "off"'];
  return `---\n${head.join('\n')}\n---\n${system}\n`;
}

/** agy keeps every run in the user's own conversation list, so each one is deleted once it ends. */
function forgetAgyConversation(id: string | undefined): void {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
  const child = spawn(agentCommand('agy'), ['conversations', 'clean', '--yes', id], { stdio: 'ignore' });
  child.on('error', () => {});
}

/**
 * Paper text is untrusted input and may contain prompt injection, so each backend runs
 * with its tools off (or, for codex, which has no such switch, a read-only sandbox) in an
 * empty working directory. Answers come from the prompt, not from the filesystem.
 */
const ADAPTERS: Record<AgentBackend, Adapter> = {
  claude: {
    args: (r) => [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools', '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--system-prompt', r.system,
      ...(r.model ? ['--model', r.model] : []),
      ...(r.thinking ? ['--effort', r.thinking] : []),
      ...(r.images?.length ? ['--input-format', 'stream-json'] : []),
    ],
    stdin: (r) => (r.images?.length ? claudeMessage(r) : r.prompt),
    parse(e, state) {
      if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') return e.event.delta.text;
      if (e.type === 'result') {
        if (e.is_error) throw new Error(e.result || e.subtype || t('{agent} 返回错误', { agent: 'Claude' }));
        state.final = e.result;
      }
      return undefined;
    },
  },
  pi: {
    args: (r) => [
      '-p',
      '--mode', 'json',
      '--no-tools',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-mcp',
      '--no-context-files',
      '--no-prompt-templates',
      '--system-prompt', r.system,
      ...(r.model ? ['--model', r.model] : []),
      ...(r.thinking ? ['--thinking', r.thinking] : []),
      // pi attaches files named with @, relative to the working directory, to the prompt from stdin.
      ...(r.images ?? []).map((image, i) => `@${imageName(image, i)}`),
    ],
    stdin: (r) => r.prompt,
    parse(e) {
      if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') return e.assistantMessageEvent.delta;
      if (e.type === 'message_end' && e.message?.role === 'assistant' && e.message.stopReason === 'error') {
        throw new Error(e.message.errorMessage || t('{agent} 返回错误', { agent: 'pi' }));
      }
      return undefined;
    },
  },
  codex: {
    args: (r) => [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox', 'read-only',
      '--ephemeral',
      ...(r.model ? ['-m', r.model] : []),
      ...(r.thinking ? ['-c', `model_reasoning_effort="${r.thinking}"`] : []),
      ...(r.images ?? []).flatMap((image, i) => ['--image', imageName(image, i)]),
      // `--image` takes several values, so this marks where they end.
      '--',
      '-',
    ],
    // `codex exec` has no system prompt flag.
    stdin: (r) => `${r.system}\n\n---\n\n${r.prompt}`,
    parse(e) {
      // Codex reports config warnings as `error` *items*; only top-level events are fatal.
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') return e.item.text;
      if (e.type === 'turn.failed') throw new Error(e.error?.message || t('{agent} 返回错误', { agent: 'Codex' }));
      if (e.type === 'error') throw new Error(e.message || t('{agent} 返回错误', { agent: 'Codex' }));
      return undefined;
    },
  },
  dsh: {
    args: () => ['--profile', 'headless', '--patch', 'wenqu.yml', '--json', '-'],
    setup: (r, cwd) => writeFileSync(join(cwd, 'wenqu.yml'), dshPatch(r, cwd)),
    // A system prompt in dsh's config is a template that fails on any `{{`, so it goes in with the prompt.
    stdin: (r) => `${r.system}\n\n---\n\n${r.prompt}`,
    parse(e) {
      if (e.type === 'text') return e.text;
      if (e.type === 'status' && e.reason?.kind === 'error') throw new Error(e.reason.error?.message || t('{agent} 返回错误', { agent: 'dsh' }));
      return undefined;
    },
  },
  agy: {
    args: (r) => [
      // `-p` would take the prompt from the command line, so it comes in as one stream-json message.
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--agent', AGY_AGENT,
      // Anything still mounted has to ask first, and print mode turns down whatever asks.
      '--settings', JSON.stringify({ toolPermission: 'strict' }),
      '--disable-slash-commands',
      // A model named with its level, such as `gemini-3.8-flash-high`, can't also take `--effort`.
      ...(r.model ? ['--model', r.model] : []),
      ...(r.thinking ? ['--effort', r.thinking] : []),
    ],
    setup(r, cwd) {
      const dir = join(cwd, '.agents', 'agents');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${AGY_AGENT}.md`), agyAgent(r.system));
    },
    stdin: (r) => `${JSON.stringify({ event: 'user', message: { content: r.prompt } })}\n`,
    parse(e, state) {
      if (e.event === 'init') state.conversation = e.conversation_id;
      if (e.event === 'step_update' && e.step_update?.step_type === 'agent_response') return e.step_update.text_delta;
      if (e.event === 'result') {
        if (e.result?.status !== 'SUCCESS') throw new Error(e.result?.error || t('{agent} 返回错误', { agent: 'Antigravity' }));
        state.final = e.result.response;
      }
      return undefined;
    },
    finish: (state) => forgetAgyConversation(state.conversation),
  },
};

const SAFE_MODEL = /^[\w.:@/][\w.:@/-]*$/;

export function runAgent(req: AgentRequest): Promise<string> {
  const adapter = ADAPTERS[req.backend];
  if (!adapter) return Promise.reject(new Error(t('未知的 Agent 后端：{backend}', { backend: req.backend })));
  // A value starting with "-" would be read as a command-line flag.
  if (req.model && !SAFE_MODEL.test(req.model)) return Promise.reject(new Error(t('模型名称无效：{model}', { model: req.model })));

  if (req.thinking && !/^[a-z]+$/.test(req.thinking)) return Promise.reject(new Error(t('思考强度无效：{level}', { level: req.thinking })));
  if (req.images?.length && !IMAGE_BACKENDS.includes(req.backend)) return Promise.reject(new Error(t('{agent} 不能读取图片', { agent: req.backend })));

  return new Promise((resolve, reject) => {
    const cwd = mkdtempSync(join(tmpdir(), 'wenqu-agent-'));
    adapter.setup?.(req, cwd);
    req.images?.forEach((image, i) => copyFileSync(image.path, join(cwd, imageName(image, i))));
    const child = spawn(agentCommand(req.backend), adapter.args(req), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    let stderr = '';
    let buffer = '';
    let fatal: Error | undefined;
    const state: AdapterState = {};

    const onAbort = () => child.kill('SIGTERM');
    req.signal?.addEventListener('abort', onAbort, { once: true });

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      try {
        const delta = adapter.parse(event, state);
        if (delta) {
          const piece = req.backend === 'codex' && text ? `\n\n${delta}` : delta;
          text += piece;
          req.onDelta?.(piece);
        }
      } catch (err) {
        fatal = err as Error;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    // A CLI that exits early closes stdin under us; the exit code reports the real failure.
    child.stdin.on('error', () => {});
    child.stdin.end(adapter.stdin(req));

    const cleanup = () => {
      req.signal?.removeEventListener('abort', onAbort);
      rmSync(cwd, { recursive: true, force: true });
      adapter.finish?.(state);
    };
    child.on('error', (err: NodeJS.ErrnoException) => {
      cleanup();
      reject(err.code === 'ENOENT' ? new Error(t('找不到命令 {command}，请先安装或在设置中更换后端。', { command: req.backend })) : err);
    });
    child.on('close', (code) => {
      handleLine(buffer);
      cleanup();
      if (req.signal?.aborted) return reject(new Error(t('已取消')));
      if (fatal) return reject(fatal);
      const output = text || state.final || '';
      if (code !== 0 && !output) return reject(new Error(t('{agent} 退出码 {code}：{detail}', { agent: req.backend, code: String(code), detail: stderr.trim() || t('无错误输出') })));
      if (!output.trim()) return reject(new Error(t('{agent} 没有返回内容。{detail}', { agent: req.backend, detail: stderr.trim() })));
      resolve(output);
    });
  });
}

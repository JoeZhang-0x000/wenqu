import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AGENT_BACKENDS, FONT_SIZES, SPEAKER_PAIRS, type AgentBackend, type PublicSettings, type Settings, type SettingsPatch } from '../shared/types.js';
import { getLocale, t } from '../shared/i18n.js';
import { DOUBAO_RESOURCE_ID } from './doubao.js';

const configDir = () => process.env.WENQU_CONFIG_DIR || join(homedir(), '.config', 'wenqu');
const configFile = () => join(configDir(), 'config.json');
/** Clones of linked repositories. They can be fetched again, so they stay out of the vault. */
export const repoCacheDir = () => join(configDir(), 'repos');

/** Settings from when the project was called Paper2Podcast are carried over once. The old file is left in place. */
function adoptLegacyConfig(): void {
  const legacy = join(homedir(), '.config', 'paper2podcast', 'config.json');
  if (process.env.WENQU_CONFIG_DIR || existsSync(configFile()) || !existsSync(legacy)) return;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  copyFileSync(legacy, configFile());
  chmodSync(configFile(), 0o600);
}

/** A vault in the earlier default location keeps being used, so nothing appears to go missing. */
function defaultVaultPath(): string {
  const current = join(homedir(), 'Wenqu');
  const legacy = join(homedir(), 'Paper2Podcast');
  return existsSync(legacy) && !existsSync(current) ? legacy : current;
}

export const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

export function defaultSettings(): Settings {
  return {
    vaultPath: defaultVaultPath(),
    uiLanguage: 'auto',
    fontSize: 'medium',
    agent: {
      backend: 'claude',
      models: { pi: '', claude: '', codex: '', dsh: '', agy: '' },
      thinking: { pi: '', claude: '', codex: '', dsh: '', agy: '' },
    },
    podcast: {
      language: getLocale(),
      style: 'conversational',
      customStyle: '',
      length: 'medium',
      engine: 'agent',
      speakers: SPEAKER_PAIRS[0].speakers,
      speechRate: 0,
      headMusic: true,
      tailMusic: false,
    },
    blog: { language: getLocale(), style: 'explainer', customStyle: '' },
    assistant: { autoApproveReads: false },
    library: { autoTag: false },
    doubao: { apiKey: '', resourceId: DOUBAO_RESOURCE_ID },
  };
}

function merge(base: Settings, patch: SettingsPatch): Settings {
  return {
    vaultPath: patch.vaultPath ?? base.vaultPath,
    uiLanguage: patch.uiLanguage ?? base.uiLanguage,
    fontSize: patch.fontSize ?? base.fontSize,
    agent: {
      ...base.agent,
      ...patch.agent,
      models: { ...base.agent.models, ...patch.agent?.models },
      thinking: { ...base.agent.thinking, ...patch.agent?.thinking },
    },
    podcast: { ...base.podcast, ...patch.podcast },
    blog: { ...base.blog, ...patch.blog },
    assistant: { ...base.assistant, ...patch.assistant },
    library: { ...base.library, ...patch.library },
    doubao: { ...base.doubao, ...patch.doubao },
  };
}

/** Holds settings in memory. The API key lives here rather than in the vault, which users may sync or share. */
export class Config {
  private settings: Settings;
  /** `--vault` applies to this run only and is not written back. */
  private vaultOverride?: string;

  constructor(vaultOverride?: string) {
    adoptLegacyConfig();
    let saved: SettingsPatch = {};
    if (existsSync(configFile())) {
      try {
        saved = JSON.parse(readFileSync(configFile(), 'utf8'));
      } catch (err) {
        throw new Error(t('无法读取配置文件 {file}：{error}', { file: configFile(), error: (err as Error).message }));
      }
    }
    this.settings = merge(defaultSettings(), saved);
    this.vaultOverride = vaultOverride ? resolve(expandHome(vaultOverride)) : undefined;
  }

  get(): Settings {
    return {
      ...this.settings,
      vaultPath: this.vaultOverride ?? resolve(expandHome(this.settings.vaultPath)),
    };
  }

  /** The effective API key. An environment variable wins over the saved value. */
  apiKey(): string {
    return process.env.DOUBAO_API_KEY || this.settings.doubao.apiKey;
  }

  public(): PublicSettings {
    const s = this.get();
    const key = this.apiKey();
    return {
      ...s,
      doubao: {
        hasKey: Boolean(key),
        keyPreview: key ? `••••${key.slice(-4)}` : '',
        keyFromEnv: Boolean(process.env.DOUBAO_API_KEY),
        resourceId: s.doubao.resourceId,
      },
    };
  }

  update(patch: SettingsPatch): void {
    if (patch.agent?.backend && !AGENT_BACKENDS.includes(patch.agent.backend as AgentBackend)) {
      throw new Error(t('未知的 Agent 后端：{backend}', { backend: patch.agent.backend }));
    }
    if (patch.fontSize && !FONT_SIZES.includes(patch.fontSize)) throw new Error(t('未知的字体大小：{size}', { size: patch.fontSize }));
    this.settings = merge(this.settings, patch);
    if (patch.vaultPath) this.vaultOverride = undefined;
    this.save();
  }

  private save(): void {
    const file = configFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
}

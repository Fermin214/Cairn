import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface PluginSetupOverride {
  programDirectory?: string;
  contentDirectory?: string;
  node?: string;
}

export function pluginOverridePath(home = homedir()) {
  return join(home, '.cairn', 'dsh-plugin.json');
}

export function readPluginOverride(home = homedir()): PluginSetupOverride {
  const path = pluginOverridePath(home);
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')) as PluginSetupOverride; }
  catch { return {}; }
}

export function writePluginOverride(data: PluginSetupOverride, home = homedir()) {
  const path = pluginOverridePath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export interface DiscoveredSite {
  directory: string;
  name: string;
  active: boolean;
}

export interface CairnDiscovery {
  programDirectory?: string;
  contentDirectory?: string;
  sites: DiscoveredSite[];
}

function parseDotEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const result: Record<string, string> = {};
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value) result[key] = value;
  }
  return result;
}

function isProgramDir(directory: string) {
  return Boolean(directory && isAbsolute(directory) && existsSync(join(directory, 'studio', 'start.ts')));
}

function isContentSite(directory: string) {
  return Boolean(directory && isAbsolute(directory) && existsSync(join(directory, 'site.json')));
}

function readSiteSummary(directory: string): DiscoveredSite | undefined {
  if (!isContentSite(directory)) return undefined;
  try {
    const site = JSON.parse(readFileSync(join(directory, 'site.json'), 'utf8').replace(/^\uFEFF/, '')) as { name?: string };
    const sessionPath = join(directory, '.cairn', 'studio-session.json');
    let active = false;
    if (existsSync(sessionPath)) {
      const session = JSON.parse(readFileSync(sessionPath, 'utf8')) as { pid?: number };
      if (typeof session.pid === 'number') {
        try {
          process.kill(session.pid, 0);
          active = true;
        } catch {
          active = false;
        }
      }
    }
    return { directory: resolve(directory), name: site.name || resolve(directory), active };
  } catch {
    return undefined;
  }
}

export function discoverCairnSetup(options: {
  configuredProgram?: string;
  configuredContent?: string;
  pluginRoot?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
} = {}): CairnDiscovery {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const pluginRoot = options.pluginRoot ? resolve(options.pluginRoot) : undefined;
  const repoAncestor = pluginRoot ? resolve(pluginRoot, '..', '..') : undefined;

  const programCandidates = [
    options.configuredProgram?.trim(),
    env.CAIRN_PROGRAM_DIR?.trim(),
    repoAncestor,
    repoAncestor ? dirname(repoAncestor) : undefined,
    join(home, 'Cairn'),
    join(home, 'Projects', 'Cairn'),
    join(home, 'projects', 'Cairn'),
    join(home, 'Desktop', 'Cairn'),
    ...(process.platform === 'win32' ? ['C:\\Projects\\Cairn'] : []),
  ].filter((item): item is string => Boolean(item));

  const programDirectory = programCandidates.find(isProgramDir);
  const exampleDir = programDirectory ? resolve(programDirectory, 'examples', 'content') : undefined;
  const programSiteDir = programDirectory ? resolve(programDirectory, 'site') : undefined;

  const siteCandidates = new Set<string>();
  const addSiteCandidate = (candidate?: string) => {
    const clean = candidate?.trim();
    if (!clean || !isAbsolute(clean)) return;
    const normalized = resolve(clean);
    if (normalized === exampleDir || normalized === programSiteDir) return;
    siteCandidates.add(normalized);
  };

  addSiteCandidate(options.configuredContent);
  addSiteCandidate(env.CAIRN_CONTENT_DIR);
  if (programDirectory) {
    const dotEnv = parseDotEnv(join(programDirectory, '.env'));
    addSiteCandidate(dotEnv.CAIRN_CONTENT_DIR);
  }
  addSiteCandidate(join(home, 'Cairn Site'));
  addSiteCandidate(join(home, 'Documents', 'Cairn Site'));
  addSiteCandidate(join(home, 'CairnSite'));

  const sites: DiscoveredSite[] = [];
  for (const candidate of siteCandidates) {
    const info = readSiteSummary(candidate);
    if (info) sites.push(info);
  }
  sites.sort((a, b) => Number(b.active) - Number(a.active));

  const explicitValid = options.configuredContent?.trim() && isContentSite(options.configuredContent.trim())
    ? resolve(options.configuredContent.trim()) : undefined;

  return {
    programDirectory,
    contentDirectory: explicitValid ?? sites[0]?.directory,
    sites,
  };
}

export const siteIdOf = (directory: string) => createHash('sha256').update(resolve(directory.trim())).digest('hex');

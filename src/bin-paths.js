import fs from 'fs';
import path from 'path';

function isAbsolute(p) {
  return typeof p === 'string' && p.startsWith('/');
}

function resolveFromEnv(envName) {
  const v = process.env[envName];
  if (!v) return undefined;
  return isAbsolute(v) ? v : undefined;
}

function findOnPath(exe) {
  const envPath = process.env.PATH || '';
  const dirs = envPath.split(':').filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, exe);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) return full;
    } catch {
      // ignore
    }
  }
  return undefined;
}

const GIT = resolveFromEnv('QN_GIT') ?? '/usr/bin/git';
const GH = resolveFromEnv('QN_GH') ?? findOnPath('gh');
const TIRION = resolveFromEnv('QN_TIRION') ?? findOnPath('tirion');
const NODE = process.execPath;
const NPM = resolveFromEnv('QN_NPM') ?? findOnPath('npm');

if (!GH) throw new Error('Could not resolve `gh` executable path; set QN_GH=/absolute/path');
if (!TIRION) throw new Error('Could not resolve `tirion` executable path; set QN_TIRION=/absolute/path');
if (!NPM) throw new Error('Could not resolve `npm` executable path; set QN_NPM=/absolute/path');

export { GIT, GH, TIRION, NODE, NPM };

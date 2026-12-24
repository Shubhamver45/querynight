import fs from 'fs';
import path from 'path';

const FIXED_SAFE_BIN_DIRS = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
];

function isAbsolute(p) {
  return typeof p === 'string' && p.startsWith('/');
}

function isExecutableFile(fullPath) {
  try {
    const st = fs.statSync(fullPath);
    return st.isFile();
  } catch {
    return false;
  }
}

export function resolveFromEnv(envName) {
  const v = process.env[envName];
  if (!v) return undefined;
  return isAbsolute(v) ? v : undefined;
}

export function findExecutable(exe, extraDirs = []) {
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  const dirs = [...new Set([...FIXED_SAFE_BIN_DIRS, ...extraDirs, ...pathDirs])];
  for (const d of dirs) {
    if (!isAbsolute(d)) continue;
    const full = path.join(d, exe);
    if (isExecutableFile(full)) return full;
  }
  return undefined;
}

export function resolveBinary(envName, exeName) {
  return resolveFromEnv(envName) ?? findExecutable(exeName);
}

export function requireBinary(resolvedPath, name, envHint) {
  if (!resolvedPath) {
    throw new Error(`Could not resolve \`${name}\` executable path; set ${envHint}=/absolute/path`);
  }
  return resolvedPath;
}

const GIT = resolveBinary('QN_GIT', 'git') ?? '/usr/bin/git';
const GH = resolveBinary('QN_GH', 'gh');
const TIRION = resolveBinary('QN_TIRION', 'tirion');
const NODE = process.execPath;
const NPM = resolveBinary('QN_NPM', 'npm');

export { GIT, GH, TIRION, NODE, NPM };

#!/usr/bin/env node
/**
 * Audits production licenses for both the Node.js frontend and Rust backend,
 * and optionally regenerates Section 3 of THIRD_PARTY_NOTICES.md directly from
 * the installed license files in `node_modules/` and Cargo's local registry.
 *
 * Usage:
 *   node ./scripts/audit-licenses.mjs                 # Audit only (exits 1 on violations)
 *   node ./scripts/audit-licenses.mjs --write-notices # Audit + update THIRD_PARTY_NOTICES.md
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TAURI_DIR = path.join(REPO_ROOT, 'src-tauri');
const NOTICES_PATH = path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');
const WRITE_NOTICES = process.argv.includes('--write-notices');

// Strictly permissive SPDX identifiers safe for proprietary commercial apps.
const PERMISSIVE_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'Zlib',
  'CC0-1.0',
  'Unlicense',
  'Unicode-3.0',
  'Unicode-DFS-2016',
  'BSL-1.0',
  '0BSD',
]);

// Weak file-level copyleft crates allowed when unmodified with source attribution.
const ALLOWED_WEAK_COPYLEFT = new Set(['MPL-2.0']);

function withCargoPath(env) {
  const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
  const currentPath = env.PATH || env.Path || '';
  if (fs.existsSync(cargoBin) && !currentPath.toLowerCase().includes(cargoBin.toLowerCase())) {
    return { ...env, PATH: `${cargoBin}${path.delimiter}${currentPath}` };
  }
  return env;
}

function normalizeSpdxExpr(expr) {
  return String(expr || '')
    .replace(/\s*\/\s*/g, ' OR ')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyExpression(expr) {
  if (!expr) return { status: 'denied', chosen: [] };
  const branches = normalizeSpdxExpr(expr).split(/\s+OR\s+/i);

  // Prefer a strictly permissive branch (and MIT over Apache-2.0 when dual-licensed).
  const permissiveBranches = [];
  const weakBranches = [];

  for (const branch of branches) {
    const parts = branch.split(/\s+AND\s+/i).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.every((t) => PERMISSIVE_LICENSES.has(t))) {
      permissiveBranches.push(parts);
    } else if (parts.every((t) => PERMISSIVE_LICENSES.has(t) || ALLOWED_WEAK_COPYLEFT.has(t))) {
      weakBranches.push(parts);
    }
  }

  if (permissiveBranches.length > 0) {
    permissiveBranches.sort((a, b) => rankBranch(a) - rankBranch(b));
    return { status: 'permissive', chosen: permissiveBranches[0] };
  }
  if (weakBranches.length > 0) {
    return { status: 'weak-copyleft', chosen: weakBranches[0] };
  }
  return { status: 'denied', chosen: [] };
}

function rankBranch(parts) {
  if (parts.length === 1 && parts[0] === 'MIT') return 0;
  if (parts.length === 1 && parts[0] === 'ISC') return 1;
  if (parts.length === 1 && parts[0] === '0BSD') return 2;
  if (parts.length === 1 && parts[0] === 'BSD-3-Clause') return 3;
  if (parts.length === 1 && parts[0] === 'Zlib') return 4;
  if (parts.length === 1 && parts[0] === 'CC0-1.0') return 5;
  if (parts.length === 1 && parts[0] === 'Unlicense') return 6;
  if (parts.length === 1 && parts[0] === 'Unicode-3.0') return 7;
  if (parts.length === 1 && parts[0] === 'Apache-2.0') return 8;
  return 10 + parts.length;
}

function cleanRepoUrl(url) {
  if (!url) return null;
  return String(url)
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .trim();
}

function extractCopyrightLines(dirPath, fallbackAuthors, fallbackRepo) {
  const lines = new Set();
  if (dirPath && fs.existsSync(dirPath)) {
    const entries = fs.readdirSync(dirPath);
    const licenseFiles = entries
      .filter((f) => /^(licen[cs]e|copying|copyright|notice)/i.test(f))
      .sort((a, b) => a.localeCompare(b));

    for (const file of licenseFiles) {
      const fullPath = path.join(dirPath, file);
      if (!fs.statSync(fullPath).isFile()) continue;
      const text = fs.readFileSync(fullPath, 'utf8');
      for (const rawLine of text.split(/\r?\n/)) {
        const clean = rawLine.replace(/^\s*[*#//>-]*\s*/, '').trim();
        if (!clean || clean.length > 180) continue;
        // Skip boilerplate template lines from Apache-2.0 / MIT appendices.
        if (/\[yyyy\]|\[name of copyright owner\]|<year>|<copyright holders>/i.test(clean)) continue;
        if (/^copyright\b/i.test(clean) && !/^copyright\s+(law|license|and|notice|owner|holder|permission|statement|is\s|in\s|for\s|to\s|from\s|or\s|may\s|does\s|under\s)/i.test(clean)) {
          lines.add(clean);
        }
      }
    }
  }

  if (lines.size > 0) {
    return [...lines].slice(0, 3).join('; ');
  }
  if (fallbackAuthors && fallbackAuthors.length > 0) {
    return `Authors: ${fallbackAuthors.join(', ')}`;
  }
  const repo = cleanRepoUrl(fallbackRepo);
  return repo ? `Project Contributors (${repo})` : 'Project Contributors';
}

function collectNodeProductionPackages() {
  const raw = execSync('npm ls --omit=dev --all --long --json', {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  }).replace(/^\uFEFF/, '');
  const tree = JSON.parse(raw);
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const directDeps = new Set(Object.keys(rootPkg.dependencies || {}));

  const seen = new Map();
  function walk(node, depth) {
    if (!node || !node.dependencies) return;
    for (const [name, info] of Object.entries(node.dependencies)) {
      if (info.missing || !info.version) continue;
      const key = `${name}@${info.version}`;
      if (!seen.has(key)) {
        let license = info.license || null;
        let author = null;
        let repository = null;
        if (info.path) {
          const pjPath = path.join(info.path, 'package.json');
          if (fs.existsSync(pjPath)) {
            const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
            if (!license) {
              if (typeof pj.license === 'string') license = pj.license;
              else if (pj.license?.type) license = pj.license.type;
              else if (Array.isArray(pj.licenses)) {
                license = pj.licenses.map((l) => l.type || l).join(' OR ');
              }
            }
            if (typeof pj.author === 'string') author = pj.author;
            else if (pj.author?.name) author = pj.author.name;
            repository = typeof pj.repository === 'string' ? pj.repository : pj.repository?.url || null;
          }
        }
        seen.set(key, {
          ecosystem: 'npm',
          name,
          version: info.version,
          direct: depth === 0 && directDeps.has(name),
          license: license || 'UNKNOWN',
          dirPath: info.path || null,
          copyright: extractCopyrightLines(info.path, author ? [author] : [], repository),
          repository,
          isTypeOnly: name.startsWith('@types/') || name === 'csstype',
        });
      } else if (depth === 0 && directDeps.has(name)) {
        seen.get(key).direct = true;
      }
      walk(info, depth + 1);
    }
  }
  walk(tree, 0);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function collectRustProductionCrates() {
  const raw = execSync(
    'cargo metadata --format-version 1 --filter-platform x86_64-pc-windows-msvc',
    {
      cwd: TAURI_DIR,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      env: withCargoPath(process.env),
    }
  ).replace(/^\uFEFF/, '');
  const meta = JSON.parse(raw);
  const pkgById = new Map(meta.packages.map((p) => [p.id, p]));
  const nodeById = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const rootNode = nodeById.get(meta.resolve.root);

  const isProcMacro = (p) => p.targets.some((t) => t.kind.includes('proc-macro'));

  // 1) All production crates (normal + build) for auditing
  const allProdIds = new Set();
  const directProdIds = new Set();
  const allQueue = [];
  for (const dep of rootNode.deps) {
    if (dep.dep_kinds.some((k) => k.kind === null || k.kind === 'build')) {
      directProdIds.add(dep.pkg);
      if (!allProdIds.has(dep.pkg)) {
        allProdIds.add(dep.pkg);
        allQueue.push(dep.pkg);
      }
    }
  }
  while (allQueue.length > 0) {
    const n = nodeById.get(allQueue.shift());
    if (!n) continue;
    for (const dep of n.deps) {
      if (dep.dep_kinds.some((k) => k.kind === null || k.kind === 'build') && !allProdIds.has(dep.pkg)) {
        allProdIds.add(dep.pkg);
        allQueue.push(dep.pkg);
      }
    }
  }

  // 2) Runtime-linked crates (normal deps, excluding proc-macros and build-only crates)
  const runtimeIds = new Set();
  const rtQueue = [];
  for (const dep of rootNode.deps) {
    const pkg = pkgById.get(dep.pkg);
    if (dep.dep_kinds.some((k) => k.kind === null) && !isProcMacro(pkg)) {
      if (!runtimeIds.has(dep.pkg)) {
        runtimeIds.add(dep.pkg);
        rtQueue.push(dep.pkg);
      }
    }
  }
  while (rtQueue.length > 0) {
    const n = nodeById.get(rtQueue.shift());
    if (!n) continue;
    for (const dep of n.deps) {
      const pkg = pkgById.get(dep.pkg);
      if (dep.dep_kinds.some((k) => k.kind === null) && !isProcMacro(pkg) && !runtimeIds.has(dep.pkg)) {
        runtimeIds.add(dep.pkg);
        rtQueue.push(dep.pkg);
      }
    }
  }

  return [...allProdIds]
    .map((id) => {
      const p = pkgById.get(id);
      const dirPath = path.dirname(p.manifest_path);
      return {
        ecosystem: 'cargo',
        name: p.name,
        version: p.version,
        direct: directProdIds.has(id),
        runtime: runtimeIds.has(id),
        license: p.license || 'UNKNOWN',
        dirPath,
        copyright: extractCopyrightLines(
          dirPath,
          p.authors || [],
          p.repository || `https://crates.io/crates/${p.name}`
        ),
        repository: p.repository || `https://crates.io/crates/${p.name}`,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function readLocalLicenseText(pkgList, preferredNames, filePattern, stripHeaderRegex) {
  for (const name of preferredNames) {
    const pkg = pkgList.find((p) => p.name === name && p.dirPath && fs.existsSync(p.dirPath));
    if (!pkg) continue;
    const files = fs.readdirSync(pkg.dirPath).filter((f) => filePattern.test(f));
    for (const f of files) {
      const full = path.join(pkg.dirPath, f);
      if (!fs.statSync(full).isFile()) continue;
      let text = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').trim();
      if (stripHeaderRegex) {
        text = text.replace(stripHeaderRegex, '').trim();
      }
      if (text.length > 80) return text;
    }
  }
  return null;
}

function buildSection3(nodePkgs, rustCrates) {
  const runtimeNode = nodePkgs.filter((p) => !p.isTypeOnly);
  const runtimeRust = rustCrates.filter((c) => c.runtime);
  const allRuntime = [...runtimeNode, ...runtimeRust];

  // Collect licenses required by runtime dependencies (using chosen minimal branch)
  const requiredLicenseIds = new Set();
  const rows = allRuntime.map((pkg) => {
    const { chosen } = classifyExpression(pkg.license);
    for (const lic of chosen) requiredLicenseIds.add(lic);
    return { ...pkg, chosen };
  });

  const md = [];
  md.push('## 3. Runtime Open-Source Dependencies (Frontend & Rust Backend)');
  md.push('');
  md.push(
    'This section lists all direct and transitive runtime dependencies compiled into the Windows `LocalPDF` binary (`LocalPDF.exe`), together with their copyright notices and the full text of each applicable license. Build-time-only tools (such as Vite, TypeScript, Tailwind CSS, and Rust procedural macros) are not distributed in the application binary.'
  );
  md.push('');

  md.push('### 3.1 Frontend Runtime Packages (Node.js)');
  md.push('');
  md.push('| Package | Version | License | Copyright / Attribution |');
  md.push('| :--- | :--- | :--- | :--- |');
  for (const p of rows.filter((r) => r.ecosystem === 'npm')) {
    md.push(`| ${p.name} | ${p.version} | ${p.license} | ${p.copyright.replace(/\|/g, '/')} |`);
  }
  md.push('');

  md.push('### 3.2 Rust Runtime Crates (Windows `x86_64`)');
  md.push('');
  md.push(
    'Bundled **SQLite** (via `rusqlite` / `libsqlite3-sys`) is dedicated to the **Public Domain** (https://www.sqlite.org/copyright.html).'
  );
  md.push('');

  const mplCrates = rows.filter((r) => r.ecosystem === 'cargo' && r.chosen.includes('MPL-2.0'));
  if (mplCrates.length > 0) {
    md.push('#### Weak File-Level Copyleft Notice (`MPL-2.0`)');
    md.push('');
    md.push(
      'The following unmodified transitive crates are licensed under the Mozilla Public License 2.0 (MPL-2.0). Their complete unmodified source code is publicly available at the upstream links below:'
    );
    md.push('');
    for (const c of mplCrates) {
      md.push(`- **${c.name} ${c.version}** — Source: https://crates.io/crates/${c.name} (${c.copyright})`);
    }
    md.push('');
  }

  md.push('#### Complete Rust Runtime Crate Inventory');
  md.push('');
  md.push('| Crate | Version | License | Copyright / Attribution |');
  md.push('| :--- | :--- | :--- | :--- |');
  for (const c of rows.filter((r) => r.ecosystem === 'cargo')) {
    md.push(`| ${c.name} | ${c.version} | ${c.license} | ${c.copyright.replace(/\|/g, '/')} |`);
  }
  md.push('');

  // Pull canonical verbatim license texts directly from the installed local packages
  const allInstalled = [...nodePkgs, ...rustCrates];
  const licenseSources = [
    {
      id: 'MIT',
      title: 'MIT License',
      text: readLocalLicenseText(
        allInstalled,
        ['react', 'serde', 'zustand'],
        /^license(-mit)?(\.txt|\.md)?$/i,
        /^MIT License\s*\n+Copyright[^\n]*\n+/i
      ),
    },
    {
      id: 'Apache-2.0',
      title: 'Apache License, Version 2.0',
      text: readLocalLicenseText(
        allInstalled,
        ['tao', 'dpi', 'serde'],
        /^license(-apache)?(\.txt|\.md)?$/i
      ),
    },
    {
      id: 'ISC',
      title: 'ISC License',
      text: readLocalLicenseText(
        allInstalled,
        ['libloading', 'lucide-react'],
        /^license(\.txt|\.md)?$/i,
        /^(ISC License\s*\n+)?Copyright[^\n]*\n+/i
      ),
    },
    {
      id: '0BSD',
      title: 'BSD Zero Clause License (0BSD)',
      text: readLocalLicenseText(
        allInstalled,
        ['tslib'],
        /^license(\.txt|\.md)?$/i,
        /^Copyright[^\n]*\n+/i
      ),
    },
    {
      id: 'BSD-3-Clause',
      title: 'BSD 3-Clause License',
      text: readLocalLicenseText(
        allInstalled,
        ['alloc-no-stdlib', 'moxcms', 'pxfm'],
        /^license(-bsd)?(\.txt|\.md)?$/i,
        /^Copyright[^\n]*\n+(All rights reserved\.\s*\n+)?/i
      ),
    },
    {
      id: 'Zlib',
      title: 'zlib License',
      text: readLocalLicenseText(
        allInstalled,
        ['foldhash', 'zlib-rs'],
        /^license(\.txt|\.md)?$/i,
        /^Copyright[^\n]*\n+/i
      ),
    },
    {
      id: 'Unicode-3.0',
      title: 'Unicode License v3 (Unicode-3.0)',
      text: readLocalLicenseText(
        allInstalled,
        ['icu_properties', 'zerovec', 'yoke'],
        /^license(\.txt|\.md)?$/i
      ),
    },
    {
      id: 'CC0-1.0',
      title: 'Creative Commons Zero v1.0 Universal (CC0-1.0)',
      text: readLocalLicenseText(allInstalled, ['notify'], /^license-cc0(\.txt)?$/i)
        ?.replace(/<<(?:beginOptional;[^>]+|endOptional)>>\s*/g, ''),
    },
    {
      id: 'MPL-2.0',
      title: 'Mozilla Public License Version 2.0 (MPL-2.0)',
      text: readLocalLicenseText(allInstalled, ['option-ext'], /^license(\.txt|\.md)?$/i),
    },
  ];

  md.push('### 3.3 Full License Texts');
  md.push('');
  for (const spec of licenseSources) {
    if (!requiredLicenseIds.has(spec.id)) continue;
    if (!spec.text) {
      throw new Error(`Could not read local license text for required license: ${spec.id}`);
    }
    md.push(`#### ${spec.title}`);
    md.push('');
    md.push('```text');
    md.push(spec.text);
    md.push('```');
    md.push('');
  }

  return md.join('\n').trimEnd() + '\n';
}

function main() {
  const nodePkgs = collectNodeProductionPackages();
  const rustCrates = collectRustProductionCrates();
  const allItems = [...nodePkgs, ...rustCrates];

  const denied = [];
  const weak = [];

  for (const item of allItems) {
    const res = classifyExpression(item.license);
    if (res.status === 'denied') denied.push(item);
    else if (res.status === 'weak-copyleft') weak.push(item);
  }

  console.log(
    `[audit-licenses] Checked ${nodePkgs.length} production npm packages and ${rustCrates.length} Windows production Rust crates.`
  );

  if (weak.length > 0) {
    console.log(
      `[audit-licenses] Weak file-level copyleft (MPL-2.0, allowed with source attribution): ${weak
        .map((w) => `${w.name}@${w.version}`)
        .join(', ')}`
    );
  }

  if (denied.length > 0) {
    console.error('[audit-licenses] FAILED — Disallowed or unknown licenses found:');
    for (const d of denied) {
      console.error(`  - [${d.ecosystem}] ${d.name}@${d.version}: ${d.license}`);
    }
    process.exit(1);
  }

  console.log('[audit-licenses] OK — No disallowed or unknown production licenses found.');

  if (WRITE_NOTICES) {
    const existing = fs.readFileSync(NOTICES_PATH, 'utf8').replace(/\r\n/g, '\n');
    const marker = '## 3.';
    const idx = existing.indexOf(marker);
    if (idx === -1) {
      throw new Error(`Could not find "${marker}" heading in ${NOTICES_PATH}`);
    }
    const prefix = existing.slice(0, idx).trimEnd();
    const section3 = buildSection3(nodePkgs, rustCrates);
    fs.writeFileSync(NOTICES_PATH, `${prefix}\n\n${section3}`, 'utf8');
    console.log(`[audit-licenses] Updated Section 3 of ${NOTICES_PATH}.`);
  }
}

main();

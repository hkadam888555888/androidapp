import { readFile, access, stat, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const read = (file) => readFile(file, 'utf8');
const failures = [];
const warnings = [];
const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (error) {
    failures.push(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function assert(condition, message) { if (!condition) throw new Error(message); }

// Parse only the simple GitHub Actions permission forms used here; unsupported YAML fails closed.
function stripYamlComment(value) {
  return value.replace(/\s+#.*$/u, '').trim();
}

function parsePermissionEntries(value, lineNumber) {
  const normalized = stripYamlComment(value);
  if (normalized === 'read-all' || normalized === 'write-all') {
    return [{ scope: '*', value: normalized }];
  }
  if (normalized === '{}') return [];
  if (normalized.startsWith('{') && normalized.endsWith('}')) {
    const body = normalized.slice(1, -1).trim();
    if (!body) return [];
    return body.split(',').map((part) => {
      const match = part.trim().match(/^([A-Za-z0-9_-]+)\s*:\s*(?:(["'])(read|write|none)\2|(read|write|none))\s*$/iu);
      if (!match) throw new Error('unsupported inline permissions entry at line ' + lineNumber + ': ' + part.trim());
      return { scope: match[1].toLowerCase(), value: (match[3] || match[4]).toLowerCase() };
    });
  }
  throw new Error('unsupported permissions syntax at line ' + lineNumber + ': ' + normalized);
}

function parseWorkflowPermissionBlocks(source) {
  const rawLines = source.split(/\r?\n/u);
  const lines = [];
  let scalarParentIndent = null;
  for (const raw of rawLines) {
    const indent = raw.match(/^ */u)[0].length;
    if (scalarParentIndent !== null) {
      if (!raw.trim() || indent > scalarParentIndent) continue;
      scalarParentIndent = null;
    }
    lines.push(raw);
    // Ignore literal/folded YAML block-scalar payloads, including shell here-docs.
    if (/^([ ]*)(?:-[ ]+)?[A-Za-z0-9_\"'-][^:]*:\s*[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/u.test(raw)) scalarParentIndent = indent;
  }
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^([ ]*)permissions\s*:\s*(.*?)\s*$/u);
    if (!match) continue;
    const parentIndent = match[1].length;
    const inline = stripYamlComment(match[2]);
    if (inline) {
      blocks.push({ line: index + 1, entries: parsePermissionEntries(inline, index + 1) });
      continue;
    }

    const entries = [];
    for (let child = index + 1; child < lines.length; child += 1) {
      const raw = lines[child];
      if (!raw.trim() || /^\s*#/u.test(raw)) continue;
      if (raw.includes('\t')) throw new Error('tab indentation in permissions block at line ' + (child + 1));
      const indent = raw.match(/^ */u)[0].length;
      if (indent <= parentIndent) break;
      const entryText = stripYamlComment(raw.trim());
      if (!entryText) continue;
      const entry = entryText.match(/^([A-Za-z0-9_-]+)\s*:\s*(?:(["'])(read|write|none)\2|(read|write|none))\s*$/iu);
      if (!entry) throw new Error('unsupported permissions entry at line ' + (child + 1) + ': ' + entryText);
      entries.push({ scope: entry[1].toLowerCase(), value: (entry[3] || entry[4]).toLowerCase() });
    }
    if (!entries.length) throw new Error('empty or unsupported permissions block at line ' + (index + 1));
    blocks.push({ line: index + 1, entries });
  }
  return blocks;
}

function workflowPermissionPolicyErrors(filename, source) {
  const errors = [];
  let blocks;
  try {
    blocks = parseWorkflowPermissionBlocks(source);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (!blocks.length) errors.push('workflow has no explicit permissions block');

  const writes = [];
  for (const block of blocks) {
    const seenScopes = new Set();
    for (const entry of block.entries) {
      if (seenScopes.has(entry.scope)) {
        errors.push('duplicate permission scope ' + entry.scope + ' (line ' + block.line + ')');
      }
      seenScopes.add(entry.scope);
      if (entry.value === 'write-all' || entry.value === 'read-all') {
        errors.push('broad ' + entry.value + ' permission is not allowed (line ' + block.line + ')');
      }
      if (entry.value === 'write') {
        writes.push(entry);
        if (filename !== 'repair-build.yml' || entry.scope !== 'actions') {
          errors.push('unapproved write permission ' + entry.scope + ':write (line ' + block.line + ')');
        }
      }
    }
  }

  if (filename === 'repair-build.yml') {
    if (writes.length !== 1 || writes[0]?.scope !== 'actions') {
      errors.push('repair-build.yml must declare exactly one write scope: actions: write');
    }
  } else if (writes.length) {
    errors.push('only repair-build.yml may declare actions: write');
  }

  const executableText = source
    .split(/\r?\n/u)
    .filter((line) => !/^\s*#/u.test(line))
    .join('\n');
  if (/\bgit\b[^\r\n]*\bpush\b/iu.test(executableText)) errors.push('workflow must not invoke git push');
  if (/\bgit\b[^\r\n]*\bcommit\b/iu.test(executableText)) errors.push('workflow must not invoke git commit');
  if (/Apply TypeScript fixes/iu.test(executableText)) errors.push('workflow must not contain the old source-repair step');
  return errors;
}


const pkg = JSON.parse(await read('package.json'));
const index = await read('index.html');
const taskState = await read('src/domain/policies/taskState.ts');
const store = await read('src/application/appStore.ts');
const planService = await read('src/application/planService.ts');
const habitEngine = await read('src/domain/services/habitEngine.ts');
const backupValidation = await read('src/application/backupValidation.ts');
const worker = await read('public/sw.js');
const vite = await read('vite.config.ts');

await check('app version and schema remain consistent', async () => {
  const schema = await read('src/data/db/schema.ts');
  assert(pkg.version === '1.0.5', `package version is ${pkg.version}`);
  assert(schema.includes("APP_VERSION = '1.0.5'"), 'APP_VERSION does not match package version');
  assert(schema.includes('DB_VERSION = 9'), 'expected additive patch to retain schema version 9');
});
await check('all declared dependency versions are exact', async () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  const unpinned = Object.entries(all).filter(([, version]) => typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version));
  assert(unpinned.length === 0, `un-pinned packages: ${unpinned.map(([name]) => name).join(', ')}`);
  assert(pkg.devDependencies.typescript.startsWith('6.0.'), 'TypeScript version must remain compatible with typescript-eslint 8.71.x peer range (<6.1.0).');
});
await check('habit scheduling and partial-result policy handle edge cases', async () => {
  assert(habitEngine.includes('Array.isArray(habit.frequencyDays) ? habit.frequencyDays'), 'empty configured recurrence can fall back to every day');
  assert(habitEngine.includes('export function canReportHabitPartial'), 'habit partial-result policy helper is missing');
  assert(store.includes('canReportHabitPartial(habit)'), 'partial reporting does not use the shared habit policy');
  assert(planService.includes('isValidISODate(date)'), 'plan generation does not reject invalid calendar dates');
});
await check('backup validation enforces domain-level numeric and cross-field rules', async () => {
  assert(backupValidation.includes("frequencyDays: 'weekdayArray'"), 'habit weekdays are not constrained to unique values 0–6');
  assert(backupValidation.includes("value: 'nonNegativeNumber', targetValue: 'positiveNumber'"), 'habit logs allow invalid value/target numbers');
  assert(backupValidation.includes("morningSuccessRate: 'unitInterval'"), 'time-pattern rates are not limited to 0–1');
  assert(backupValidation.includes('validateSemanticFields(store, row)'), 'cross-field backup validation is missing');
});
await check('reported history and terminal task states are guarded', async () => {
  assert(taskState.includes('export function assertTaskCanBeReported'), 'domain report guard is missing');
  assert(store.includes('assertTaskCanBeReported(task)'), 'AppStore does not call the report guard');
  assert(planService.includes('reconcilePlanTasks'), 'regenerated plan reconciliation is missing');
  assert(planService.includes("db.transaction(['dailyTasks', 'dayPlans'"), 'plan generation does not lock persisted task and plan rows');
  assert(planService.includes("tx.objectStore('dailyTasks').getAll()"), 'plan generation does not read authoritative persisted tasks');
  assert(store.includes('const task = await taskStore.get(taskId)'), 'task result does not re-read persisted state before reporting');
});
await check('backup rows and required stores validate before destructive restore', async () => {
  const importStart = store.indexOf('async importBackup(');
  const validateAt = store.indexOf('validateBackupPayload(value)', importStart);
  const openDbAt = store.indexOf('const db = await getDatabase()', importStart);
  const validator = await read('src/application/backupValidation.ts');
  assert(validateAt >= 0 && openDbAt > validateAt, 'database transaction can begin before complete backup validation');
  assert(validator.includes('const missing = BACKUP_STORES.filter'), 'backup does not verify required store completeness by schema version');
  assert(validator.includes('const futureStores = (provided as BackupStore[]).filter'), 'backup accepts stores that postdate its declared schema');
  assert(validator.includes('const definition = fields[store]'), 'backup row field schemas are missing');
  assert(validator.includes('duplicate ID'), 'duplicate record IDs are not rejected');
});

await check('related settings are persisted in one transaction', async () => {
  assert(store.includes('saveSettingsBundle'), 'settings bundle method is missing');
  assert(store.includes("db.transaction(['preferences', 'plannerSettings', 'aiSettings', 'audits'], 'readwrite')"), 'settings transaction does not cover all stores');
});
await check('local AI settings reject unsafe endpoint configuration', async () => {
  assert(store.includes('normalizeLocalEndpoint(settings.localEndpoint'), 'AI settings normalization does not validate endpoint');
  assert(store.includes('safeLoadedAISettings(finalAISettings)'), 'loaded/imported AI settings are not sanitized');
});
await check('CSP, mobile safe-area viewport and web manifest are declared', async () => {
  assert(index.includes('Content-Security-Policy'), 'CSP meta is missing');
  assert(index.includes('viewport-fit=cover'), 'safe-area viewport support is missing');
  assert(index.includes('/manifest.webmanifest'), 'manifest link is missing');
  const manifest = JSON.parse(await read('public/manifest.webmanifest'));
  assert(manifest.icons?.some((icon) => icon.sizes === '192x192'), '192px icon is missing from manifest');
  assert(manifest.icons?.some((icon) => icon.sizes === '512x512'), '512px icon is missing from manifest');
});
await check('service worker precaches production startup assets and avoids cross-origin caching', async () => {
  assert(worker.includes("fetch('/', { cache: 'reload' })"), 'worker does not fetch the app shell at install');
  assert(worker.includes("url.pathname.startsWith('/assets/')"), 'production JS/CSS asset discovery is missing');
  assert(worker.includes('if (url.origin !== self.location.origin) return;'), 'cross-origin cache boundary is missing');
});
await check('privacy notice exists and is reachable in the app', async () => {
  await access('PRIVACY_POLICY.md', constants.R_OK);
  await access('src/features/settings/PrivacyPage.tsx', constants.R_OK);
  assert((await read('src/app/App.tsx')).includes('path="/privacy"'), 'privacy route is missing');
  assert((await read('src/features/settings/SettingsPage.tsx')).includes('to="/privacy"'), 'settings link to privacy notice is missing');
});
await check('release verification and bundle-budget checks are wired', async () => {
  assert(pkg.scripts.build.includes('check-bundle-size.mjs'), 'bundle budget is not part of build');
  assert(pkg.scripts['test:coverage'], 'coverage command missing');
  assert(vite.includes('thresholds: { lines: 25, functions: 15, branches: 10, statements: 25 }'), 'coverage thresholds are missing');
  assert((await read('src/vite-env.d.ts')).includes('vite/client'), 'Vite import-meta ambient types are missing');
  const budgetScript = await read('scripts/check-bundle-size.mjs');
  assert(budgetScript.includes('totals.js === 0 || totals.css === 0'), 'bundle budget does not reject missing JS/CSS output');
  await access('scripts/check-bundle-size.mjs', constants.R_OK);
});
await check('workflow permission parser rejects unapproved permission syntax', async () => {
  const allowedRepair = 'permissions:\n  actions: write\njobs:\n  dispatch:\n    steps:\n      - run: echo safe\n';
  const readOnlyInline = 'permissions: { contents: read }\njobs:\n  verify:\n    steps:\n      - run: echo write is ordinary text\n';
  const jobLevelWrite = 'jobs:\n  verify:\n    permissions:\n      contents: write\n    steps:\n      - run: echo test\n';
  const broadWrite = 'permissions: write-all\n';
  const broadRead = 'permissions: read-all\n';
  const inlineWrite = 'permissions: { contents: write }\n';
  const duplicateScope = 'permissions:\n  contents: read\n  contents: write\n';
  const directPush = 'permissions: { contents: read }\njobs:\n  verify:\n    steps:\n      - run: git push origin main\n';
  const directCommit = 'permissions: { contents: read }\njobs:\n  verify:\n    steps:\n      - run: git -C . commit -m test\n';
  const oldRepairStep = 'permissions: { contents: read }\njobs:\n  repair:\n    steps:\n      - name: Apply TypeScript fixes\n';
  const tabIndent = 'permissions:\n\tcontents: write\n';
  const commented = '# permissions: write\njobs:\n  verify:\n    steps:\n      - run: echo safe\n';
  const unrelated = 'jobs:\n  verify:\n    steps:\n      - run: echo "write is not a permission declaration"\n';
  const literalBlock = "permissions: { contents: read }\njobs:\n  verify:\n    steps:\n      - run: |\n          cat <<'EOF'\n          permissions:\n            contents: write\n          EOF\n";
  const foldedBlock = "permissions: { contents: read }\njobs:\n  verify:\n    steps:\n      - run: >-\n          echo safe\n          permissions: write-all\n";
  const scalarOnly = "jobs:\n  verify:\n    steps:\n      - run: |\n          permissions: write-all\n          echo safe\n";

  assert(workflowPermissionPolicyErrors('repair-build.yml', allowedRepair).length === 0, 'allowed dispatcher permissions were rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', readOnlyInline).length === 0, 'read-only inline permissions were rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', jobLevelWrite).some((error) => error.includes('contents:write')), 'job-level write permission was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', broadWrite).some((error) => error.includes('write-all')), 'write-all was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', broadRead).some((error) => error.includes('read-all')), 'read-all was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', inlineWrite).some((error) => error.includes('contents:write')), 'inline write permission was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', duplicateScope).some((error) => error.includes('duplicate permission scope')), 'duplicate permission scope was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', directPush).some((error) => error.includes('git push')), 'direct git push was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', directCommit).some((error) => error.includes('git commit')), 'direct git commit was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', oldRepairStep).some((error) => error.includes('source-repair step')), 'old source-repair step was not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', tabIndent).length > 0, 'tab-indented permission block did not fail closed');
  assert(parseWorkflowPermissionBlocks(commented).length === 0, 'commented permission text was treated as a permission block');
  assert(parseWorkflowPermissionBlocks(unrelated).length === 0, 'ordinary step text was treated as a permission block');
  assert(workflowPermissionPolicyErrors('verify.yml', literalBlock).length === 0, 'literal block-scalar payload was treated as permissions');
  assert(workflowPermissionPolicyErrors('verify.yml', foldedBlock).length === 0, 'folded block-scalar payload was treated as permissions');
  assert(workflowPermissionPolicyErrors('verify.yml', scalarOnly).some((error) => error.includes('no explicit permissions')), 'scalar-only fake permissions bypassed explicit-permissions requirement');
  assert(workflowPermissionPolicyErrors('verify.yml', unrelated).some((error) => error.includes('no explicit permissions')), 'missing explicit permissions were not rejected');
  assert(workflowPermissionPolicyErrors('verify.yml', 'permissions: *shared\n').length > 0, 'unsupported YAML alias syntax did not fail closed');
});

await check('every workflow declares least-privilege permissions and no direct source writes', async () => {
  const workflowDirectory = '.github/workflows';
  const entries = await readdir(workflowDirectory, { withFileTypes: true });
  const workflowFiles = entries
    .filter((entry) => entry.isFile() && /\.(?:yml|yaml)$/iu.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert(workflowFiles.length > 0, 'no workflow files were found');
  assert(workflowFiles.includes('repair-build.yml'), 'dispatch-only repair workflow is missing');

  for (const filename of workflowFiles) {
    const source = await read(path.join(workflowDirectory, filename));
    const errors = workflowPermissionPolicyErrors(filename, source);
    assert(errors.length === 0, filename + ': ' + errors.join('; '));
  }

  const dispatcher = await read(path.join(workflowDirectory, 'repair-build.yml'));
  assert(dispatcher.includes('for workflow in verify.yml android-apk.yml'), 'verification and APK workflows must both be dispatched');
  assert(/\/actions\/workflows\/\$\{workflow\}\/dispatches/u.test(dispatcher), 'workflow dispatch endpoint is missing');
  assert(/^\s*on:\s*$/mu.test(dispatcher) && /^\s{2}workflow_dispatch:\s*$/mu.test(dispatcher), 'repair workflow must remain manually dispatched only');
});

for (const icon of ['public/icons/icon-192.png', 'public/icons/icon-512.png', 'public/icons/icon-512-maskable.png']) {
  await check(`icon asset exists: ${path.basename(icon)}`, async () => {
    const info = await stat(icon);
    assert(info.size > 512, `icon appears too small (${info.size} bytes)`);
  });
}
await check('CI setup does not enable npm caching without a lockfile', async () => {
  let hasLockfile = true;
  try { await access('package-lock.json', constants.R_OK); } catch { hasLockfile = false; }
  const workflow = await read('.github/workflows/verify.yml');
  if (!hasLockfile) assert(!/^\s*cache:\s*npm\s*$/mu.test(workflow), 'npm cache is enabled but package-lock.json is absent');
});

try { await access('package-lock.json', constants.R_OK); }
catch { warnings.push('package-lock.json is absent; run npm install on a network-enabled machine and commit the generated lockfile before calling builds reproducible.'); }

console.log(checks.join('\n'));
if (warnings.length) console.warn(warnings.map((warning) => `WARN ${warning}`).join('\n'));
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Source audit: ${checks.length} checks passed; ${warnings.length} warning(s).`);
}

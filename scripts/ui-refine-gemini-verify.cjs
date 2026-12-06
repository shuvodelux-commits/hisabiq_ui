/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Node verification helper uses CommonJS. */
'use strict';

// Helper for .github/workflows/ui-refine-gemini.yml & Gemini Neon /ui-refine-gemini.
// Validates route + source scope strictly against src/App.tsx and normalizes
// UI-REFINE-GEMINI-ROUTE / UI-REFINE-SCOPE markers for Playwright capture reuse.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function resolveRawRoute(env = process.env) {
  const inputRoute = (env.UI_REFINE_INPUT_ROUTE || '').trim();
  if (inputRoute) return inputRoute;

  const body = env.UI_REFINE_PR_BODY || '';
  const geminiMatch = body.match(/^[ \t]*UI-REFINE-GEMINI-ROUTE:[ \t]*(#\/[a-z0-9/-]+)[ \t]*$/m);
  if (geminiMatch) return geminiMatch[1];

  const fallbackMatch = body.match(/^[ \t]*UI-REFINE-ROUTE:[ \t]*(#\/[a-z0-9/-]+)[ \t]*$/m);
  if (fallbackMatch) return fallbackMatch[1];

  throw Error('Provide UI-REFINE-GEMINI-ROUTE: #/app/<route> (or workflow_dispatch route input)');
}

function validateDeclaredRoute(route, appFile = path.join(ROOT, 'src/App.tsx')) {
  if (typeof route !== 'string' || !/^#\/[a-z][a-z0-9-]*(?:\/[a-z0-9-]+)*$/.test(route)) {
    throw Error(`Invalid route syntax: ${String(route)}`);
  }
  const source = fs.readFileSync(appFile, 'utf8');
  const declared = [...source.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => ({
    path: m[1],
    pos: m.index,
  }));
  const app = declared.find((x) => x.path === '/app');
  const saas = declared.find((x) => x.path === '/saas');
  const end = declared.find((x) => x.path === '*' && x.pos > (app ? app.pos : 0));
  if (!app || !saas || !end || saas.pos >= app.pos) {
    throw Error('Unrecognized React route tree in src/App.tsx');
  }

  const target = route.slice(1);
  const segments = target.split('/').filter(Boolean);
  let candidates;
  let sub;
  if (segments[0] === 'app') {
    candidates = declared.filter((x) => x.pos > app.pos && x.pos < end.pos && !x.path.startsWith('/'));
    sub = segments.slice(1).join('/');
  } else if (segments[0] === 'saas') {
    candidates = declared.filter((x) => x.pos > saas.pos && x.pos < app.pos && !x.path.startsWith('/'));
    sub = segments.slice(1).join('/');
  } else {
    candidates = declared.filter((x) => x.pos < saas.pos && x.path.startsWith('/') && x.path !== '/');
    sub = target;
  }

  const valid = candidates.some(
    (x) =>
      x.path === sub ||
      (x.path.includes(':') &&
        new RegExp(`^${x.path.replace(/:[A-Za-z_]\w*/g, '[a-z0-9-]+')}$`).test(sub)),
  );
  if (!valid) {
    throw Error(`Not a declared HisabIQ route: ${route}`);
  }
  return route;
}

function resolveRawScope(env = process.env) {
  const inputScope = (env.UI_REFINE_INPUT_SCOPE || '').trim();
  if (inputScope) return inputScope;

  const body = env.UI_REFINE_PR_BODY || '';
  const m = body.match(/^[ \t]*UI-REFINE-SCOPE:[ \t]*(\S+)[ \t]*$/m);
  return m ? m[1] : '';
}

function validateScope(route, rawScope, root = ROOT) {
  if (!rawScope) {
    if (route.startsWith('#/app/settings')) return 'src/settings';
    if (route.startsWith('#/app/')) return 'src/pages';
    if (route.startsWith('#/saas/')) return 'src/saas';
    return 'src/features/auth';
  }

  if (!/^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.(?:tsx|jsx|css))?$/.test(rawScope)) {
    throw Error(`Invalid UI-REFINE-SCOPE: ${rawScope}`);
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, rawScope);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw Error(`Unsafe UI-REFINE-SCOPE outside repo root: ${rawScope}`);
  }
  if (!fs.existsSync(target)) {
    throw Error(`Missing UI-REFINE-SCOPE target: ${rawScope}`);
  }
  const st = fs.statSync(target);
  if (!st.isDirectory() && !st.isFile()) {
    throw Error(`Invalid UI-REFINE-SCOPE type: ${rawScope}`);
  }
  if (st.isFile() && !/\.(tsx|jsx|css)$/.test(rawScope)) {
    throw Error(`Unsupported UI-REFINE-SCOPE extension: ${rawScope}`);
  }
  return rawScope;
}

function parseFromEnv(env = process.env, root = ROOT) {
  const appFile = path.join(root, 'src/App.tsx');
  const route = validateDeclaredRoute(resolveRawRoute(env), appFile);
  const scope = validateScope(route, resolveRawScope(env), root);
  return { route, scope };
}

function selfTest() {
  const appFile = path.join(ROOT, 'src/App.tsx');
  const goodRoutes = [
    '#/app/quotations',
    '#/app/pos',
    '#/app/sales',
    '#/app/products',
    '#/app/purchases',
    '#/app/expenses',
    '#/app/vendors',
    '#/app/settings/business',
    '#/saas/home',
    '#/login',
  ];
  for (const r of goodRoutes) {
    assert.equal(validateDeclaredRoute(r, appFile), r);
    const parsed = parseFromEnv({ UI_REFINE_PR_BODY: `UI-REFINE-GEMINI-ROUTE: ${r}` }, ROOT);
    assert.equal(parsed.route, r);
  }

  for (const bad of [
    '#/app/does-not-exist',
    '#/app/quotations?quote=abc',
    '#/app/../etc',
    '#/saas/unknown',
    '/app/quotations',
  ]) {
    assert.throws(() => validateDeclaredRoute(bad, appFile), bad);
  }

  const parsedExplicit = parseFromEnv(
    {
      UI_REFINE_PR_BODY: 'UI-REFINE-GEMINI-ROUTE: #/app/pos\nUI-REFINE-SCOPE: src/integration/ConnectedPosWorkspace.tsx',
    },
    ROOT,
  );
  assert.equal(parsedExplicit.route, '#/app/pos');
  assert.equal(parsedExplicit.scope, 'src/integration/ConnectedPosWorkspace.tsx');

  const parsedDispatch = parseFromEnv(
    {
      UI_REFINE_INPUT_ROUTE: '#/app/products',
      UI_REFINE_INPUT_SCOPE: 'src/pages/Products.tsx',
      UI_REFINE_PR_BODY: 'UI-REFINE-GEMINI-ROUTE: #/app/pos',
    },
    ROOT,
  );
  assert.equal(parsedDispatch.route, '#/app/products');
  assert.equal(parsedDispatch.scope, 'src/pages/Products.tsx');

  for (const unsafe of [
    'src/pages/../secrets.ts',
    'src/integration/NonExistent999.tsx',
    'README.md',
    'src/App.ts',
    'src/pages;echo',
  ]) {
    assert.throws(() => validateScope('#/app/pos', unsafe, ROOT), unsafe);
  }

  console.log(`Gemini UI refine parser self-test OK: ${goodRoutes.length} routes verified`);
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--self-test')) {
    selfTest();
  } else if (args.has('--print-route')) {
    console.log(parseFromEnv().route);
  } else if (args.has('--print-scope')) {
    console.log(parseFromEnv().scope);
  } else if (args.has('--normalize-body')) {
    const { route, scope } = parseFromEnv();
    console.log(`UI-REFINE-ROUTE: ${route}`);
    console.log(`UI-REFINE-SCOPE: ${scope}`);
  } else {
    console.log(JSON.stringify(parseFromEnv(), null, 2));
  }
}

module.exports = {
  parseFromEnv,
  resolveRawRoute,
  resolveRawScope,
  selfTest,
  validateDeclaredRoute,
  validateScope,
};

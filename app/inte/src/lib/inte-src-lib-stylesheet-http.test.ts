import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { loadPortalStylesheet } from "../../../prod/src/prod-src-stylesheet.js";
import { installHttpErrorHandler } from "../../../prod/src/lib/prod-src-lib-http-errors.js";
import ts from "typescript";
import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
// htmlPage is evaluated via new Function: its free identifiers resolve globally.
(globalThis as any).t ??= i18n.t;
(globalThis as any).currentLanguage ??= i18n.currentLanguage;

for (const kind of ["qr-scan", "email-verify"] as const) {
  test(`Portal subpages: ${kind} renders neutral external-CSS HTML and keeps CSP in its handler`, async () => {
    const source = await readFile(new URL(`../../../../prod/src/routes/prod-src-routes-${kind}.ts`, import.meta.url), "utf8");
    const tree = ts.createSourceFile("route.ts", source, ts.ScriptTarget.ES2022, true);
    const page = tree.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "htmlPage");
    assert.ok(page, "Production htmlPage must exist");
    const render = new Function(ts.transpileModule(page.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + "\nreturn htmlPage;")() as (title: string, body: string, pageClass?: string) => string;
    for (const state of ["", "success", "error"]) {
      const html = render("Fixture title", '<button class="button" type="submit">Fixture action</button>', state);
      assert.match(html, /<link\s+rel="stylesheet"\s+href="\/portal\.css(?:\?v=\d+)?"\s*>/);
      assert.match(html, new RegExp(`<body class="portal-document ${kind === "qr-scan" ? "portal-qr" : "portal-email"}">`));
      assert.doesNotMatch(html, /<style\b|\sstyle\s*=/i);
      assert.doesNotMatch(html, /private-brand/i);
    }
    const calls: ts.CallExpression[] = [];
    function visit(node: ts.Node): void { if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(tree) === "reply" && node.expression.name.text === "header" && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "Content-Security-Policy") calls.push(node); ts.forEachChild(node, visit); }
    visit(tree);
    assert.equal(calls.length, 1, "Exactly one route CSP header is required");
    const csp = calls[0]!.arguments[1]!.getText(tree);
    assert.match(csp, /style-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    let scope: ts.Node | undefined = calls[0]!.parent;
    while (scope && !ts.isFunctionLike(scope)) scope = scope.parent;
    assert.ok(scope, "CSP must be inside a function");
    if (kind === "email-verify") { assert.ok(ts.isArrowFunction(scope)); assert.ok(ts.isPropertyAssignment(scope.parent)); assert.equal(scope.parent.name.getText(tree), "handler"); }
    else { assert.ok(ts.isFunctionDeclaration(scope)); assert.equal(scope.name?.text, "setQrPageHeaders"); }
  });
}

async function fixture(t: TestContext) {
  const source = await readFile(new URL("../../../../prod/src/prod-src-server.ts", import.meta.url), "utf8");
  function block(marker: string): string {
    const start = source.indexOf(marker);
    assert.ok(start >= 0, marker);
    assert.equal(source.indexOf(marker, start + marker.length), -1, marker);
    const end = source.indexOf("\n});", start);
    assert.ok(end > start, marker);
    return source.slice(start, end + 4);
  }
  const root = await mkdtemp(path.join(tmpdir(), "portal-css-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateDir = path.join(root, "branding");
  const privateFile = path.join(privateDir, "private-brand.css");
  const neutralFile = path.join(root, "neutral.css");
  await mkdir(privateDir);
  await mkdir(path.join(root, "public"));
  await writeFile(neutralFile, "body { color: black; }");
  await writeFile(path.join(root, "public", "portal.css"), "STATIC_BYPASS_FIXTURE");
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  installHttpErrorHandler(app);
  new Function("app", block('app.addHook("onSend", async (_request, reply, payload) => {'))(app);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction("app", "fastifyHelmet", block("await app.register(fastifyHelmet, {"))(app, helmet);
  await new AsyncFunction("app", "fastifyRateLimit", block("await app.register(fastifyRateLimit, {"))(app, rateLimit);
  let reads = 0;
  new Function("app", "loadPortalStylesheet", block('app.get("/portal.css", async (_request, reply) => {'))(app, () => {
    reads++;
    return loadPortalStylesheet(privateFile, neutralFile);
  });
  await new AsyncFunction("app", "fastifyStatic", "path", "__dirname", block("await app.register(fastifyStatic, {"))(app, fastifyStatic, path, path.join(root, "dist", "prod", "src"));
  await app.ready();
  return { app, root, privateDir, privateFile, neutralFile, reads: () => reads };
}

function headers(reply: { headers: { [key: string]: unknown } }) {
  assert.match(String(reply.headers["cache-control"]), /no-store/);
  assert.equal(reply.headers["pragma"], "no-cache");
  assert.equal(reply.headers["expires"], "0");
  assert.equal(reply.headers["x-content-type-options"], "nosniff");
  assert.match(String(reply.headers["content-security-policy"]), /style-src[^;]*'self'/);
  assert.equal(reply.headers["etag"], undefined);
  assert.equal(reply.headers["last-modified"], undefined);
}

test("Portal CSS HTTP: production route preserves GET/HEAD, headers, private precedence and empty CSS", async (t) => {
  const { app, privateFile } = await fixture(t);
  for (const method of ["GET", "HEAD"] as const) {
    const reply = await app.inject({ method, url: "/portal.css?v=1" });
    assert.equal(reply.statusCode, 200);
    assert.match(String(reply.headers["content-type"]), /^text\/css; charset=utf-8$/);
    headers(reply);
    assert.equal(reply.body, method === "GET" ? "body { color: black; }" : "");
  }
  await writeFile(privateFile, "body { color: navy; }");
  assert.equal((await app.inject("/portal.css")).body, "body { color: navy; }");
  await writeFile(privateFile, "");
  const empty = await app.inject("/portal.css");
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body, "");
  headers(empty);
});

test("Portal CSS HTTP: file failures stay sanitized and never bypass the loader through static files", async (t) => {
  const { app, root, privateDir, privateFile, neutralFile, reads } = await fixture(t);
  async function rejected() {
    for (const method of ["GET", "HEAD"] as const) {
      const reply = await app.inject({ method, url: "/portal.css" });
      assert.equal(reply.statusCode, 500);
      headers(reply);
      assert.equal(reply.body.includes(root), false);
      assert.equal(reply.body.includes("PRIVATE_CSS_FIXTURE"), false);
      assert.equal(reply.body.includes("STATIC_BYPASS_FIXTURE"), false);
      if (method === "HEAD") assert.equal(reply.body, "");
      else {
        assert.match(String(reply.headers["content-type"]), /^application\/json/);
        assert.equal(reply.json().reason, "internal_error");
      }
    }
  }
  await writeFile(privateFile, "PRIVATE_CSS_FIXTURE" + "x".repeat(1024 * 1024));
  await rejected();
  await rm(privateFile);
  await mkdir(privateFile);
  await rejected();
  await rm(privateDir, { recursive: true });
  await writeFile(privateDir, "PRIVATE_CSS_FIXTURE");
  await rejected();
  await rm(privateDir);
  await rm(neutralFile);
  await rejected();
  const before = reads();
  const post = await app.inject({ method: "POST", url: "/portal.css" });
  assert.equal(post.statusCode, 404);
  assert.equal(reads(), before);
  headers(post);
});

test("Portal CSS HTTP: production rate limit rejects request 61 before another stylesheet read", async (t) => {
  const { app, reads } = await fixture(t);
  for (let index = 0; index < 60; index++) {
    assert.equal((await app.inject({ method: "HEAD", url: "/portal.css" })).statusCode, 200);
  }
  assert.equal(reads(), 60);
  const limited = await app.inject({ method: "HEAD", url: "/portal.css" });
  assert.equal(limited.statusCode, 429);
  assert.equal(reads(), 60);
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal(limited.body, "");
  headers(limited);
});

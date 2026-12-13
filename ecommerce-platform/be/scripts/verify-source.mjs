// No-runtime-dependency source smoke check. NOT a substitute for npm test/typecheck.
// Run from the project root (paths resolve against process.cwd()). It checks that:
//  1. every relative import in src/**/*.ts points at an existing file, and
//  2. a few high-risk code fragments (the `mustContain` list below) are still present.
// Exits 1 if any check fails. The invariant checks are whitespace-insensitive substring
// matches: reformatting is fine, but renaming the guarded code breaks them.
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
const root = process.cwd();
function files(folder) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}
const source = files(join(root, "src")).filter((p) => /\.ts$/.test(p));
let errors = 0;
for (const path of source) {
  const text = readFileSync(path, "utf8");
  const imports = text.matchAll(
    /(?:from\s*|import\s*\(\s*)['"](\.{1,2}\/[^'"\s]+)['"]/g,
  );
  for (const match of imports) {
    const specifier = match[1];
    // Source imports use the ".js" extension (ESM output form) but the file on
    // disk is ".ts", so map it back before checking existence.
    const target = resolve(dirname(path), specifier.replace(/\.js$/, ".ts"));
    if (!existsSync(target)) {
      console.error("Missing relative import:", path, specifier);
      errors++;
    }
  }
}
// Whitespace is ignored on both sides, so a formatter splitting a call across lines
// doesn't trip the check; only a real code change does.
const squash = (s) => s.replace(/\s+/g, "");
function mustContain(path, needle) {
  const full = join(root, path);
  if (
    !existsSync(full) ||
    !squash(readFileSync(full, "utf8")).includes(squash(needle))
  ) {
    console.error("Missing invariant:", path, needle);
    errors++;
  }
}
mustContain(
  "src/modules/payments/stripe.service.ts",
  "constructEvent(rawBody, signature",
);
mustContain(
  "src/modules/payments/payment.repository.ts",
  "stripeSessionId: params.stripeSessionId",
);
mustContain(
  "src/modules/auth/auth.repository.ts",
  "revokedAt: null, expiresAt: { gt: now }",
);
mustContain(
  "src/modules/auth/google.service.ts",
  "jwt.verify(idToken, publicKey",
);
mustContain(
  "src/modules/orders/order.repository.ts",
  "availableQuantity: { gte: item.quantity }",
);
mustContain("src/common/queue/outbox.service.ts", "flushOutboxBatch");
mustContain("Dockerfile", "npm run build");
mustContain(".github/workflows/ci.yml", "npm run typecheck");
if (errors) process.exit(1);
console.log(
  `Source smoke checks passed (${source.length} TypeScript files, imports and high-risk invariants).`,
);

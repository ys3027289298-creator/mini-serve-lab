#!/usr/bin/env node
import { buildReport, renderMarkdown, CONCLUSIONS } from '../src/governance.mjs';

const report = buildReport();
process.stdout.write(`${renderMarkdown(report)}\n`);

const failures = [];
const assert = (condition, message) => {
  if (!condition) failures.push(message);
};

assert(report.conclusions.timeoutMs === 1600, `timeout conclusion=${report.conclusions.timeoutMs}`);
assert(report.conclusions.poolSize === 64, `pool conclusion=${report.conclusions.poolSize}`);
assert(report.conclusions.dnsRefreshMs === 45_000, `dns conclusion=${report.conclusions.dnsRefreshMs}`);
assert(report.p99FromSamples === 800, `p99=${report.p99FromSamples}`);
assert(report.determinism.sameSegmentTwice, 'replay timeout sets differ');
assert(report.deployChecks.wrongTargetRejected, 'cross-environment publish was not rejected');
assert(report.deployChecks.unsafeTimeoutRejected, '300ms timeout was not rejected');
assert(report.placement.choice === 'app-code', `placement=${report.placement.choice}`);

for (const [name, summary] of Object.entries(report.replays)) {
  if (!Number.isInteger(summary.timeoutCount) || summary.timeoutCount < 0) {
    failures.push(`invalid replay count for ${name}`);
  }
}
if (report.replays.legacy.timeoutCount <= report.replays.governed.timeoutCount) {
  failures.push('legacy plan should have more timeouts than governed plan');
}

if (failures.length) {
  console.error('\n❌ governance report assertions failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log('✅ timeout-governance report 全部断言通过');
console.log(`canonical numbers: timeout=${CONCLUSIONS.timeoutMs}ms pool=${CONCLUSIONS.poolSize} dnsRefresh=${CONCLUSIONS.dnsRefreshMs}ms`);
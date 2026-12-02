#!/usr/bin/env node
// 受影响测试计划：PR 只跑改动波及的测试（规划 PLAN-pr-to-merge-latency-20261202 §2 A1、§3 K7a）。
// 绝不返回空计划，除非只改了不属于任何套件的文件（mode=empty）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECT_ALL, SUITES, PLATFORMS, selectSuites as realSelectSuites } from './ci-required-selection.mjs';
import { planTargetedFiles as realPlan } from './check-tests-covered.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MAX_PARTS = { linux: 8, win32: 4 };

export function hitsSelectAll(file) { /* TODO 照 SELECT_ALL 的匹配方式 */ }
export function suitesFor(files, platform, selectSuites) { /* TODO 对 SUITES 每个 check 调 selectSuites，合并去重 */ }
export function pack(items, { seconds, maxParts }) { /* TODO 贪心分份，items=[{suite, files|null}]，返回 parts=[[{suite, files}]] */ }

export async function affectedPlan({ files, platform = 'linux', root = ROOT, seconds = null, maxParts = null, deps = {} }) {
  const plan = deps.planTargetedFiles ?? realPlan;
  const selectSuites = deps.selectSuites ?? realSelectSuites;
  // TODO 规则 1–5，见简报“要做”
}

async function main(argv) { /* TODO CLI */ }
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}
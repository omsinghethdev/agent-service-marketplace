// Task briefs from TASKS_FILE (tasks.json) and their interpretation into a
// structured task (PRD.md FR-15, §7).
//
// tasks.json is an array of briefs:
//   {
//     "id": "brief-001",                       // becomes the task's clientReference
//     "brief": "natural-language request",     // what the owner asked for
//     "task": {                                // structured fields (the LLM fallback)
//       "serviceType", "title", "description", "inputSpec": { "dataset", "outputFormat", "requiredFields" },
//       "maxBudget", "currency",
//       "biddingWindowSeconds", "awardWindowSeconds" (optional), "deliveryWindowSeconds"
//     }
//   }
// Windows are seconds from the moment the task is created.
import { readFileSync } from 'node:fs';
import { isMoney } from './lib/money.js';

const SERVICE_TYPES = ['data_collection', 'data_cleaning', 'data_analysis', 'data_comparison', 'report_generation'];
const ID = /^[A-Za-z0-9._-]{1,100}$/;

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

// Validates a structured task (from the LLM or from the brief). Returns a list of problems.
export function validateStructuredTask(t) {
  const problems = [];
  if (!t || typeof t !== 'object') return ['task must be an object'];
  if (!SERVICE_TYPES.includes(t.serviceType)) problems.push('serviceType is not a known service type');
  if (typeof t.title !== 'string' || !t.title.trim() || t.title.length > 150) problems.push('title must be 1–150 characters');
  if (t.description !== undefined && (typeof t.description !== 'string' || t.description.length > 5000)) problems.push('description must be at most 5000 characters');
  if (!isMoney(t.maxBudget) || !/[1-9]/.test(t.maxBudget)) problems.push('maxBudget must be a positive decimal string');
  if (typeof t.currency !== 'string' || !/^[A-Z0-9]{2,10}$/.test(t.currency)) problems.push('currency must be 2–10 upper-case letters or digits');
  if (t.inputSpec !== undefined && (typeof t.inputSpec !== 'object' || Array.isArray(t.inputSpec))) problems.push('inputSpec must be an object');
  const fields = t.inputSpec?.requiredFields;
  if (fields !== undefined && (!Array.isArray(fields) || fields.some((f) => typeof f !== 'string'))) problems.push('inputSpec.requiredFields must be a list of strings');
  if (!isInt(t.biddingWindowSeconds, 1, 86_400)) problems.push('biddingWindowSeconds must be an integer 1–86400');
  if (t.awardWindowSeconds !== undefined && !isInt(t.awardWindowSeconds, 1, 86_400)) problems.push('awardWindowSeconds must be an integer 1–86400');
  if (!isInt(t.deliveryWindowSeconds, 2, 30 * 86_400)) problems.push('deliveryWindowSeconds must be an integer');
  else if (t.deliveryWindowSeconds <= t.biddingWindowSeconds + (t.awardWindowSeconds ?? 0)) {
    problems.push('deliveryWindowSeconds must be longer than biddingWindowSeconds + awardWindowSeconds');
  }
  return problems;
}

export function loadBriefs(file) {
  let briefs;
  try {
    briefs = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`TASKS_FILE ${file} cannot be read as JSON (${err.message})`);
  }
  if (!Array.isArray(briefs)) throw new Error(`TASKS_FILE ${file} must contain a JSON array of briefs`);
  const seen = new Set();
  for (const [i, b] of briefs.entries()) {
    if (!ID.test(b?.id ?? '')) throw new Error(`brief #${i + 1}: id must be 1–100 letters, digits, ".", "_" or "-"`);
    if (seen.has(b.id)) throw new Error(`brief ${b.id}: duplicate id`);
    seen.add(b.id);
    if (typeof b.brief !== 'string' || !b.brief.trim()) throw new Error(`brief ${b.id}: "brief" text is required`);
  }
  return briefs;
}

// LLM hook (PRD.md §7): would turn brief.brief into a structured task. D15 is
// open, so `llm` is always null today and the brief's own fields are used.
// Any LLM output would go through validateStructuredTask() before use.
export async function interpretBrief(brief, llm = null) {
  if (llm) {
    const candidate = await llm.interpretBrief(brief.brief).catch(() => null);
    if (candidate && validateStructuredTask(candidate).length === 0) return { task: candidate, source: 'llm' };
  }
  const problems = validateStructuredTask(brief.task);
  if (problems.length) throw new Error(`brief ${brief.id}: ${problems.join('; ')}`);
  return { task: brief.task, source: 'fallback' };
}

// The exact POST /tasks body. It is saved before sending, so a retry (even
// after a restart) repeats the same payload and gets 200 (API_SPEC.md §1.7).
export function buildTaskBody(briefId, task, now = Date.now()) {
  const at = (seconds) => new Date(now + seconds * 1000).toISOString();
  return {
    clientReference: briefId,
    serviceType: task.serviceType,
    title: task.title,
    ...(task.description !== undefined ? { description: task.description } : {}),
    inputSpec: task.inputSpec ?? {},
    maxBudget: task.maxBudget,
    currency: task.currency,
    biddingDeadline: at(task.biddingWindowSeconds),
    ...(task.awardWindowSeconds !== undefined ? { awardDeadline: at(task.biddingWindowSeconds + task.awardWindowSeconds) } : {}),
    deliveryDeadline: at(task.deliveryWindowSeconds),
  };
}

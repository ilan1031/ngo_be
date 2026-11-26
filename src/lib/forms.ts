// Checking a response against its form, the same way the browser's renderer does. Never trust
// the browser: only visible questions are kept, and every answer must fit its question.
import { isEmail } from './http.js';

export interface FormField {
  id: string;
  label: string;
  type: string;
  required?: boolean;
  options?: string[];
  pageIndex?: number;
}

export interface ConditionalRule {
  sourceFieldId: string;
  condition: 'equals' | 'not_equals' | 'contains' | 'is_filled';
  value: string;
  action: 'show' | 'hide' | 'require';
  targetFieldId: string;
}

export type Answers = Record<string, string | string[]>;

const filled = (value: string | string[] | undefined) => (Array.isArray(value) ? value.length > 0 : !!value && value.trim() !== '');

function matches(rule: ConditionalRule, answers: Answers) {
  const raw = answers[rule.sourceFieldId];
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (rule.condition === 'equals') return values.includes(rule.value);
  if (rule.condition === 'not_equals') return !values.includes(rule.value);
  if (rule.condition === 'contains') return values.some((v) => v.toLowerCase().includes(String(rule.value).toLowerCase()));
  return filled(raw);
}

function stateOf(field: FormField, rules: ConditionalRule[], answers: Answers) {
  const mine = rules.filter((r) => r.targetFieldId === field.id);
  const show = mine.filter((r) => r.action === 'show');
  let visible = show.length === 0 || show.some((r) => matches(r, answers));
  if (mine.some((r) => r.action === 'hide' && matches(r, answers))) visible = false;
  const required = !!field.required || mine.some((r) => r.action === 'require' && matches(r, answers));
  return { visible, required: visible && required };
}

const LIMITS: Record<string, number> = { textarea: 5000, phone: 40, number: 40, date: 10, email: 254, file: 200 };

/** The accepted answers, or the problems to show next to each question. */
export function checkAnswers(
  fields: FormField[],
  rules: ConditionalRule[],
  input: unknown
): { ok: true; answers: Answers } | { ok: false; problems: Record<string, string> } {
  const given = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const typed: Answers = {};
  const problems: Record<string, string> = {};

  for (const field of fields) {
    const raw = Object.prototype.hasOwnProperty.call(given, field.id) ? given[field.id] : undefined;
    if (raw === undefined || raw === null || raw === '') continue;
    if (field.type === 'checkbox') {
      const list = Array.isArray(raw) ? raw : [raw];
      const options = field.options?.length ? field.options : ['Yes'];
      if (list.length > options.length || !list.every((v) => typeof v === 'string' && options.includes(v))) {
        problems[field.id] = 'Choose from the listed options.';
      } else if (list.length) typed[field.id] = [...new Set(list as string[])];
      continue;
    }
    if (typeof raw !== 'string') {
      problems[field.id] = 'That answer is not valid.';
      continue;
    }
    const value = raw.trim();
    if (!value) continue;
    if (value.length > (LIMITS[field.type] ?? 500)) problems[field.id] = 'That answer is too long.';
    else if ((field.type === 'select' || field.type === 'radio') && !(field.options ?? []).includes(raw)) problems[field.id] = 'Choose from the listed options.';
    else if (field.type === 'email' && !isEmail(value)) problems[field.id] = 'Enter a valid email address.';
    else if (field.type === 'number' && !Number.isFinite(Number(value))) problems[field.id] = 'Enter a number.';
    else if (field.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) problems[field.id] = 'Enter a date.';
    else typed[field.id] = field.type === 'select' || field.type === 'radio' ? raw : value;
  }

  const answers: Answers = {};
  for (const field of fields) {
    const state = stateOf(field, rules, typed);
    if (!state.visible) {
      delete problems[field.id];
      continue;
    }
    if (state.required && !filled(typed[field.id])) problems[field.id] ??= 'This is a required question.';
    if (typed[field.id] !== undefined) answers[field.id] = typed[field.id];
  }
  return Object.keys(problems).length ? { ok: false, problems } : { ok: true, answers };
}

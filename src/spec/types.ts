/** Shapes of a rail document after it passed the meta-schema (rail-spec.md). */

/** Risk levels, lowest first. */
export const RISKS = ['read', 'write', 'destructive'] as const;
export type Risk = (typeof RISKS)[number];
export const riskRank = (r: Risk): number => RISKS.indexOf(r);
export const maxRisk = (a: Risk, b: Risk): Risk => (riskRank(b) > riskRank(a) ? b : a);

export interface Locator {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  testid?: string;
  text?: string;
  alt?: string;
  title?: string;
  css?: string;
  exact?: boolean;
  /** Keep only matches that contain this text (case-insensitive substring, like Playwright's filter). */
  has_text?: string;
  /** Keep only visible matches. */
  visible?: true;
  within?: Locator;
  /** The element is inside the iframe this locator finds (nested iframes: the frame locator has its own `frame`). */
  frame?: Locator;
}

export const LOCATOR_PRIMARY_KEYS = ['role', 'label', 'placeholder', 'testid', 'text', 'alt', 'title', 'css'] as const;

export type MatchMode = 'normalized' | 'exact';
export type StatusSpec = number | string | Array<number | string>;

export interface Expect {
  response?: { method?: string; url_matches: string; status?: StatusSpec };
  url_matches?: string;
  text?: { locator: Locator; equals?: string; contains?: string; match?: MatchMode };
  text_visible?: string;
  title?: { equals?: string; contains?: string; match?: MatchMode };
  visible?: Locator;
  hidden?: Locator;
  value?: { locator: Locator; equals: string; match?: MatchMode };
  checked?: { locator: Locator; equals: boolean };
  enabled?: { locator: Locator; equals: boolean };
  attribute?: { locator: Locator; name: string; equals?: string; matches?: string; match?: MatchMode };
  count?: { locator: Locator; equals: number };
}

/** Keys of Expect that count as strong evidence for commit steps (R13). */
export const STRONG_EVIDENCE_KEYS = ['response', 'url_matches', 'text'] as const;

export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

/** How the step answers the dialog it opens (rail-spec.md 3.2). Undeclared dialogs stop the call. */
export interface DialogSpec {
  type: DialogType;
  action: 'accept' | 'dismiss';
  /** The dialog message must contain this (normalized comparison); checked before answering. */
  message_contains?: string;
  /** prompt only: the text entered before accepting. */
  prompt_text?: string;
}

export interface StepCommon {
  expect?: Expect;
  dialog?: DialogSpec;
  commit?: boolean;
  /**
   * A step the authoring agent added that has no recorded counterpart (rail-spec.md 3.4, R21). It never
   * commits, and every run blocks write requests while it is the current step.
   */
  added?: boolean;
  timeout?: string;
  description?: string;
}

/** Actions an `added` step may use (R21). */
export const ADDED_STEP_ACTIONS: readonly ActionKey[] = ['goto', 'click', 'fill', 'clear', 'select', 'check', 'uncheck', 'press', 'hover'];
/** Most `added` steps one rail may have (R21). */
export const MAX_ADDED_STEPS = 3;

export type Step = StepCommon &
  (
    | { goto: string }
    | { go_back: true }
    | { reload: true }
    | { fill: Locator; value: string }
    | { select: Locator; option: string }
    | { check: Locator }
    | { uncheck: Locator }
    | { click: Locator }
    | { dblclick: Locator }
    | { hover: Locator }
    | { clear: Locator }
    | { upload: Locator; files: string[] }
    | { press: Locator; key: 'Enter' | 'Tab' | 'Escape' }
    | { wait_for: { visible?: Locator; hidden?: Locator; url_matches?: string } }
    | { assert: Expect }
    | { custom: string; args?: Record<string, unknown> }
  );

export const ACTION_KEYS = [
  'goto', 'go_back', 'reload', 'fill', 'select', 'check', 'uncheck', 'click', 'dblclick',
  'hover', 'clear', 'press', 'upload', 'wait_for', 'assert', 'custom',
] as const;
export type ActionKey = (typeof ACTION_KEYS)[number];

/** Compile-time exhaustiveness for switches over a union (step kinds, recorded action kinds). */
export function assertNever(x: never, what = 'value'): never {
  throw new Error(`unexpected ${what}: ${String(x)}`);
}

/** Steps without a browser action: `response` expectations are not allowed on them (R14). */
export const NON_ACTION_KEYS: readonly ActionKey[] = ['assert', 'wait_for'];

export type ScalarType = 'string' | 'integer' | 'number' | 'boolean';

export interface ParamSchema {
  type: ScalarType;
  description?: string;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  'x-sensitive'?: boolean;
  'x-multiline'?: boolean;
}

export interface ParamsSchema {
  type: 'object';
  required?: string[];
  properties: Record<string, ParamSchema>;
}

export type OutputType = 'string' | 'integer' | 'number';

export interface FieldCommon {
  type?: OutputType;
  maxLength?: number;
  enum?: Array<string | number>;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  optional?: boolean;
  'x-sensitive'?: boolean;
}

export type ScalarExtractor = FieldCommon &
  (
    | { from: 'url'; capture: string }
    | { from: 'text'; locator?: Locator }
    | { from: 'attribute'; locator?: Locator; name: string; capture?: string }
    | { from: 'count'; locator: Locator }
  );

export interface ListExtractor {
  from: 'list';
  each: Locator;
  max_items: number;
  fields: Record<string, ScalarExtractor>;
}

export type Extractor = ScalarExtractor | ListExtractor;

export interface RailDoc {
  spec_version?: 1;
  name: string;
  description: string;
  risk: Risk;
  /** Code in the site table (sites.yaml); also the name prefix (R20). */
  site?: string;
  /** Filled from the site when left out. */
  allowed_origins: string[];
  auth_profile?: string;
  params: ParamsSchema;
  idempotency?: { key?: string[]; window?: string };
  rate_limit?: { max: number; per: string };
  timeouts?: { step?: string; call?: string };
  steps: Step[];
  output?: Record<string, Extractor>;
}

/** Return the single action key of a step (the meta-schema guarantees exactly one). */
export function actionOf(step: Step): ActionKey {
  for (const k of ACTION_KEYS) if (k in step) return k;
  throw new Error('step has no action key');
}

/** What a recording holds: plain data, shared by the recorder (record.ts) and the pure modules that read it. */
import type { DialogType, Locator } from '../spec/types.js';

export type ActionKind = 'goto' | 'click' | 'dblclick' | 'hover' | 'fill' | 'select' | 'check' | 'uncheck' | 'press' | 'upload' | 'extract';
export type PressKey = 'Enter' | 'Tab' | 'Escape';

export interface ObservedResponse {
  method: string;
  url: string;
  status: number;
  /** A main-frame navigation request (document), as opposed to xhr / fetch. */
  navigation: boolean;
  /** When the request was sent (epoch ms). */
  at: number;
}

export interface LocatorPick {
  locator: Locator;
  /** Confirmed with Playwright: exactly one match, and it is the element the user acted on. */
  verified: boolean;
  /** Unique when generated (always true for Playwright's locators; in-page check for PageRail's own). */
  unique: boolean;
}

export interface StatusSeen {
  pick: LocatorPick;
  text: string;
}

/** A locator the grounding check accepts for this action. */
export interface CandidateInfo {
  locator: Locator;
  unique: boolean;
  verified: boolean;
}

/** A dialog the page opened, and how the author answered it in the browser. */
export interface RecordedDialog {
  type: DialogType;
  /** Page text: data, not instructions. */
  message: string;
  /** Unknown when the recording ended while the dialog was still open. */
  action?: 'accept' | 'dismiss';
  /** prompt: what the author typed before accepting. */
  promptText?: string;
}

export interface RecordedAction {
  kind: ActionKind;
  at: number;
  pick?: LocatorPick;
  candidates: CandidateInfo[];
  /** goto: absolute URL. */
  url?: string;
  /** goto: a navigation not caused by an action in the page (address bar, reload, script). */
  auto?: boolean;
  /** fill: the typed value ('' for password fields, whose values are never kept). */
  value?: string;
  sensitive?: boolean;
  multiline?: boolean;
  /** fill / select / extract: text used to name the parameter or output field. */
  hint?: string;
  option?: string;
  key?: PressKey;
  /** upload: names of the chosen files (the browser never reveals their paths). */
  files?: string[];
  /** Assigned when the recording stops: what happened between this step and the next one. */
  responses: ObservedResponse[];
  urls: string[];
  statuses: StatusSeen[];
  dialogs: RecordedDialog[];
}

export interface Recording {
  allowedOrigins: string[];
  actions: RecordedAction[];
  /** Origins the domain lock blocked during recording. */
  blockedOrigins: string[];
  /** The main frame tried to leave allowed_origins. */
  violation: string | null;
  popups: number;
  /** Main-frame URL when the recording stopped. */
  finalUrl: string;
  /** Actions that could not become rail steps, with the reason. */
  skipped: string[];
  /**
   * The person's own marks, made with a shortcut while recording (Alt+Shift+W: changes data,
   * Alt+Shift+D: deletes data): they raise the draft's risk and the agent cannot lower it.
   * `afterStep` = how many steps had been recorded (0 = before the first one).
   */
  marks?: RiskMark[];
}

export interface RiskMark {
  risk: 'write' | 'destructive';
  afterStep: number;
}

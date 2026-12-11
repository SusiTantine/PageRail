/**
 * Meta-schema for rail.yaml (JSON Schema draft-07, validated by ajv).
 * It defines the *shape* of a rail; semantic rules (R1–R17) live in check.ts.
 */
import { DURATION_PATTERN } from './duration.js';
import { ACTION_KEYS, LOCATOR_PRIMARY_KEYS } from './types.js';

/** Rail names: also checked by the CLI before recording. */
export const RAIL_NAME_PATTERN = '^[a-z][a-z0-9_]{2,63}$';

const str = { type: 'string' } as const;
const nonEmpty = { type: 'string', minLength: 1 } as const;
const duration = { type: 'string', pattern: DURATION_PATTERN } as const;
const locatorRef = { $ref: '#/definitions/locator' } as const;
const matchMode = { enum: ['normalized', 'exact'] } as const;
const exactlyOne = (...keys: string[]) => ({ oneOf: keys.map((k) => ({ required: [k] })) });

const locator = {
  type: 'object',
  additionalProperties: false,
  properties: {
    role: nonEmpty,
    name: str,
    label: nonEmpty,
    placeholder: nonEmpty,
    testid: nonEmpty,
    text: nonEmpty,
    alt: nonEmpty,
    title: nonEmpty,
    css: nonEmpty,
    exact: { type: 'boolean' },
    has_text: nonEmpty,
    visible: { const: true },
    within: locatorRef,
    frame: locatorRef,
  },
  ...exactlyOne(...LOCATOR_PRIMARY_KEYS),
  dependencies: { name: ['role'] },
};

const statusItem = {
  oneOf: [
    { type: 'integer', minimum: 100, maximum: 599 },
    { type: 'string', pattern: '^[1-5]xx$' },
  ],
};

const expect = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    response: {
      type: 'object',
      additionalProperties: false,
      required: ['url_matches'],
      properties: {
        method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] },
        url_matches: nonEmpty,
        status: { oneOf: [statusItem, { type: 'array', minItems: 1, items: statusItem }] },
      },
    },
    url_matches: nonEmpty,
    text: {
      type: 'object',
      additionalProperties: false,
      required: ['locator'],
      properties: { locator: locatorRef, equals: str, contains: nonEmpty, match: matchMode },
      ...exactlyOne('equals', 'contains'),
    },
    text_visible: nonEmpty,
    title: {
      type: 'object',
      additionalProperties: false,
      properties: { equals: str, contains: nonEmpty, match: matchMode },
      ...exactlyOne('equals', 'contains'),
    },
    visible: locatorRef,
    hidden: locatorRef,
    value: {
      type: 'object',
      additionalProperties: false,
      required: ['locator', 'equals'],
      properties: { locator: locatorRef, equals: str, match: matchMode },
    },
    checked: {
      type: 'object',
      additionalProperties: false,
      required: ['locator', 'equals'],
      properties: { locator: locatorRef, equals: { type: 'boolean' } },
    },
    enabled: {
      type: 'object',
      additionalProperties: false,
      required: ['locator', 'equals'],
      properties: { locator: locatorRef, equals: { type: 'boolean' } },
    },
    attribute: {
      type: 'object',
      additionalProperties: false,
      required: ['locator', 'name'],
      properties: { locator: locatorRef, name: nonEmpty, equals: str, matches: nonEmpty, match: matchMode },
      ...exactlyOne('equals', 'matches'),
    },
    count: {
      type: 'object',
      additionalProperties: false,
      required: ['locator', 'equals'],
      properties: { locator: locatorRef, equals: { type: 'integer', minimum: 0 } },
    },
  },
};

/** Per-action extra fields: present iff the action is the given one. */
const ACTION_EXTRA: Record<string, string> = { fill: 'value', select: 'option', press: 'key', upload: 'files', custom: 'args' };
const REQUIRED_EXTRA = new Set(['value', 'option', 'key', 'files']);

const step = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goto: nonEmpty,
    go_back: { const: true },
    reload: { const: true },
    fill: locatorRef,
    select: locatorRef,
    check: locatorRef,
    uncheck: locatorRef,
    click: locatorRef,
    dblclick: locatorRef,
    hover: locatorRef,
    clear: locatorRef,
    press: locatorRef,
    upload: locatorRef,
    files: { type: 'array', minItems: 1, maxItems: 10, items: nonEmpty },
    wait_for: {
      type: 'object',
      additionalProperties: false,
      properties: { visible: locatorRef, hidden: locatorRef, url_matches: nonEmpty },
      ...exactlyOne('visible', 'hidden', 'url_matches'),
    },
    assert: { $ref: '#/definitions/expect' },
    custom: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,63}$' },
    value: str,
    option: str,
    key: { enum: ['Enter', 'Tab', 'Escape'] },
    args: { type: 'object' },
    expect: { $ref: '#/definitions/expect' },
    dialog: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'action'],
      properties: {
        type: { enum: ['alert', 'confirm', 'prompt', 'beforeunload'] },
        action: { enum: ['accept', 'dismiss'] },
        message_contains: nonEmpty,
        prompt_text: str,
      },
      // prompt_text only makes sense for an accepted prompt
      if: { required: ['prompt_text'] },
      then: { properties: { type: { const: 'prompt' }, action: { const: 'accept' } } },
    },
    commit: { type: 'boolean' },
    added: { const: true },
    timeout: duration,
    description: { type: 'string', maxLength: 200 },
  },
  ...exactlyOne(...ACTION_KEYS),
  allOf: Object.entries(ACTION_EXTRA).flatMap(([action, extra]) => [
    // the extra field is only allowed together with its action …
    { if: { required: [extra] }, then: { required: [action] } },
    // … and required by it (except `args`, which is optional)
    ...(REQUIRED_EXTRA.has(extra) ? [{ if: { required: [action] }, then: { required: [extra] } }] : []),
  ]),
};

const fieldCommon = {
  type: { enum: ['string', 'integer', 'number'] },
  maxLength: { type: 'integer', minimum: 0 },
  enum: { type: 'array', minItems: 1, items: { type: ['string', 'number'] } },
  pattern: nonEmpty,
  minimum: { type: 'number' },
  maximum: { type: 'number' },
  optional: { type: 'boolean' },
  'x-sensitive': { type: 'boolean' },
};

const scalarExtractor = {
  type: 'object',
  discriminator: { propertyName: 'from' },
  required: ['from'],
  oneOf: [
    {
      additionalProperties: false,
      required: ['capture'],
      properties: { from: { const: 'url' }, capture: nonEmpty, ...fieldCommon },
    },
    {
      additionalProperties: false,
      properties: { from: { const: 'text' }, locator: locatorRef, ...fieldCommon },
    },
    {
      additionalProperties: false,
      required: ['name'],
      properties: { from: { const: 'attribute' }, locator: locatorRef, name: nonEmpty, capture: nonEmpty, ...fieldCommon },
    },
    {
      additionalProperties: false,
      required: ['locator'],
      properties: { from: { const: 'count' }, locator: locatorRef, ...fieldCommon },
    },
  ],
};

const extractor = {
  type: 'object',
  discriminator: { propertyName: 'from' },
  required: ['from'],
  oneOf: [
    ...scalarExtractor.oneOf,
    {
      additionalProperties: false,
      required: ['each', 'max_items', 'fields'],
      properties: {
        from: { const: 'list' },
        each: locatorRef,
        max_items: { type: 'integer', minimum: 1, maximum: 100 },
        fields: { type: 'object', minProperties: 1, additionalProperties: { $ref: '#/definitions/scalarExtractor' } },
      },
    },
  ],
};

const paramSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['type'],
  properties: {
    type: { enum: ['string', 'integer', 'number', 'boolean'] },
    description: { type: 'string', maxLength: 500 },
    default: {},
    minLength: { type: 'integer', minimum: 0 },
    maxLength: { type: 'integer', minimum: 0 },
    pattern: nonEmpty,
    enum: { type: 'array', minItems: 1, uniqueItems: true, items: str },
    minimum: { type: 'number' },
    maximum: { type: 'number' },
    'x-sensitive': { type: 'boolean' },
    'x-multiline': { type: 'boolean' },
  },
  allOf: [
    // keywords that only make sense for some types (rail-spec.md 1.1)
    {
      if: { properties: { type: { const: 'string' } } },
      then: { properties: { minimum: false, maximum: false } },
    },
    {
      if: { properties: { type: { enum: ['integer', 'number', 'boolean'] } } },
      then: { properties: { minLength: false, maxLength: false, pattern: false, enum: false, 'x-multiline': false } },
    },
    {
      if: { properties: { type: { const: 'boolean' } } },
      then: { properties: { minimum: false, maximum: false } },
    },
  ],
};

export const railMetaSchema = {
  $id: 'https://pagerail.dev/schemas/rail-v1.json',
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'risk', 'params', 'steps'],
  definitions: { locator, expect, scalarExtractor },
  properties: {
    spec_version: { const: 1 },
    name: { type: 'string', pattern: RAIL_NAME_PATTERN },
    description: { type: 'string', minLength: 1, maxLength: 500 },
    risk: { enum: ['read', 'write', 'destructive'] },
    site: { type: 'string', pattern: '^[a-z][a-z0-9]{1,15}$' },
    allowed_origins: { type: 'array', minItems: 1, uniqueItems: true, items: nonEmpty },
    auth_profile: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'properties'],
      properties: {
        type: { const: 'object' },
        required: { type: 'array', uniqueItems: true, items: str },
        properties: { type: 'object', additionalProperties: paramSchema },
      },
    },
    idempotency: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'array', minItems: 1, items: str },
        window: duration,
      },
    },
    rate_limit: {
      type: 'object',
      additionalProperties: false,
      required: ['max', 'per'],
      properties: { max: { type: 'integer', minimum: 1, maximum: 10000 }, per: duration },
    },
    timeouts: {
      type: 'object',
      additionalProperties: false,
      properties: { step: duration, call: duration },
    },
    steps: { type: 'array', minItems: 1, items: step },
    output: { type: 'object', additionalProperties: extractor },
  },
} as const;

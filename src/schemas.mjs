import fs from 'node:fs';
import path from 'node:path';

/**
 * Built-in OpenAI Structured Outputs strict JSON Schemas for `codex exec --output-schema`.
 * Every object explicitly sets `additionalProperties: false` and lists all properties in `required`.
 */
export const BUILTIN_SCHEMAS = {
  review_verdict: {
    type: 'object',
    additionalProperties: false,
    required: [
      'verdict',
      'summary',
      'blocking_issues',
      'non_blocking_notes',
      'verification_commands',
    ],
    properties: {
      verdict: {
        type: 'string',
        enum: ['PASS', 'REWORK'],
      },
      summary: {
        type: 'string',
      },
      blocking_issues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'severity',
            'file',
            'symbol',
            'description',
            'repro_evidence',
            'fix_hint',
          ],
          properties: {
            id: { type: 'string' },
            severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
            file: { type: 'string' },
            symbol: { type: 'string' },
            description: { type: 'string' },
            repro_evidence: { type: 'string' },
            fix_hint: { type: 'string' },
          },
        },
      },
      non_blocking_notes: {
        type: 'array',
        items: { type: 'string' },
      },
      verification_commands: {
        type: 'array',
        items: { type: 'string' },
      },
    },
  },

  audit_report: {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'summary', 'findings'],
    properties: {
      verdict: {
        type: 'string',
        enum: ['PASS', 'REWORK'],
      },
      summary: {
        type: 'string',
      },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'severity',
            'domain',
            'file',
            'symbol',
            'description',
            'repro_evidence',
            'fix_order',
          ],
          properties: {
            id: { type: 'string' },
            severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
            domain: { type: 'string' },
            file: { type: 'string' },
            symbol: { type: 'string' },
            description: { type: 'string' },
            repro_evidence: { type: 'string' },
            fix_order: { type: 'integer' },
          },
        },
      },
    },
  },
};

export function listBuiltinSchemaNames() {
  return Object.keys(BUILTIN_SCHEMAS);
}

/**
 * Resolve either a built-in preset name ("review_verdict", "audit_report") or a custom JSON Schema object.
 */
export function resolveOutputSchema(schemaInput) {
  if (schemaInput === undefined || schemaInput === null || schemaInput === '') {
    return null;
  }
  if (typeof schemaInput === 'string') {
    const key = schemaInput.trim();
    if (!BUILTIN_SCHEMAS[key]) {
      throw new Error(
        `Unknown output_schema preset "${key}". Available presets: ${listBuiltinSchemaNames().join(', ')}`
      );
    }
    return { name: key, schema: BUILTIN_SCHEMAS[key] };
  }
  if (typeof schemaInput === 'object' && !Array.isArray(schemaInput)) {
    return { name: 'custom', schema: schemaInput };
  }
  throw new Error('output_schema must be a built-in preset name or a JSON Schema object.');
}

/**
 * Write schema JSON to a temp file under `tempDir` for `--output-schema <FILE>`.
 */
export function writeTempSchemaFile(tempDir, jobId, schemaObj) {
  fs.mkdirSync(tempDir, { recursive: true });
  const filePath = path.join(tempDir, `schema_${path.basename(String(jobId))}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(schemaObj, null, 2)}\n`, 'utf8');
  return filePath;
}

/**
 * Safely parse structured JSON output from Codex final message, stripping optional code fences.
 */
export function parseStructuredOutput(rawText) {
  const src = String(rawText ?? '').trim();
  if (!src) return { ok: false, data: null };

  const candidates = [src];
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(src);
  if (fenced) {
    candidates.push(fenced[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') {
        return { ok: true, data: parsed };
      }
    } catch {
      // try next candidate
    }
  }
  return { ok: false, data: null };
}

/**
 * Format structured blocking issues into a crisp, high-signal rework checklist for Codex.
 */
export function formatBlockingIssuesForPrompt(structuredOutput, fallbackText = '', maxFallbackChars = 8000) {
  const issues = Array.isArray(structuredOutput?.blocking_issues)
    ? structuredOutput.blocking_issues
    : Array.isArray(structuredOutput?.findings)
      ? structuredOutput.findings
      : null;

  if (issues && issues.length > 0) {
    const lines = [];
    if (structuredOutput.summary) {
      lines.push(`审查总结：${structuredOutput.summary}`, '');
    }
    for (const [idx, iss] of issues.entries()) {
      const tag = `[${iss.severity || 'P1'}] ${iss.id || `ISSUE-${idx + 1}`}`;
      const loc = [iss.file, iss.symbol].filter(Boolean).join(' :: ');
      lines.push(`### ${idx + 1}. ${tag}${loc ? ` (${loc})` : ''}`);
      if (iss.description) lines.push(`- 问题描述：${iss.description}`);
      if (iss.repro_evidence) lines.push(`- 复现证据：${iss.repro_evidence}`);
      if (iss.fix_hint) lines.push(`- 修复建议：${iss.fix_hint}`);
      lines.push('');
    }
    return lines.join('\n').trim();
  }

  const raw = String(fallbackText ?? '').trim();
  if (raw.length <= maxFallbackChars) return raw;
  return `${raw.slice(0, maxFallbackChars)}\n\n... [truncated ${raw.length - maxFallbackChars} chars]`;
}

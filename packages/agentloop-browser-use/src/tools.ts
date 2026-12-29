import { AppError, type RuntimeTool } from '@zhujun/agentloop';
import { BrowserError } from './worker-client.ts';
import type { BrowserPlugin } from './plugin.ts';
type Field = { type: 'string' | 'integer'; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; enum?: readonly string[]; description?: string };
const tab: Field = { type: 'string', maxLength: 128, description: 'Authorized tabRef returned by browser_list_tabs or browser_open_tab.' };
const observation: Field = { type: 'string', maxLength: 128, description: 'Current observationRef returned by browser_observe.' };
const element: Field = { type: 'string', maxLength: 128, description: 'elementRef from that exact observation.' };
export function createBrowserTools(plugin: BrowserPlugin, revision: number, screenshots: boolean): RuntimeTool<unknown>[] {
  function tool(operation: string, description: string, fields: Record<string, Field>, read = false): RuntimeTool<unknown> {
    const name = `browser_${operation}`;
    const inputSchema = { type: 'object', additionalProperties: false, required: Object.keys(fields), properties: fields };
    return { name, description, inputSchema,
      capabilities: [{ id: operation.startsWith('screenshot') ? 'browser_screenshot' : read ? 'browser_observe' : 'browser_interact', category: 'browser', label: read ? '观察网页' : '操作浏览器' }],
      source: { id: 'desktop-browser-use', displayName: 'Browser control', transport: 'local' },
      effect: read ? 'read' : 'write', executionMode: 'exclusive', replaySafe: read,
      ...(operation.startsWith('screenshot') ? { workspaceOutput: 'workspace_write' as const, createsArtifactsFromContent: true } : {}),
      isAvailableInGrant: grant => plugin.available(grant, revision),
      parse(value) {
        const invalid = (path: string, code = 'browser_arguments_invalid') => new AppError('BAD_REQUEST', code, 400, { code: 'invalid_tool_argument', path, expected: fields[path.slice(1)] ?? inputSchema });
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('/');
        const record = value as Record<string, unknown>;
        const unexpected = Object.keys(record).find(key => !Object.hasOwn(fields, key));
        if (unexpected !== undefined) throw invalid(`/${unexpected}`);
        for (const [key, field] of Object.entries(fields)) {
          const v = record[key];
          if (field.type === 'string' ? typeof v !== 'string' || v.length < (field.minLength ?? 1) || v.length > (field.maxLength ?? 4096) || field.enum && !field.enum.includes(v) : !Number.isSafeInteger(v) || (v as number) < field.minimum! || (v as number) > field.maximum!) throw invalid(`/${key}`);
        }
        if ('path' in record && (typeof record.path !== 'string' || !/\.png$/i.test(record.path) || record.path.startsWith('/') || record.path.includes('\\') || record.path.split('/').some(p => !p || p === '..' || p === '.'))) throw invalid('/path', 'browser_artifact_path_invalid');
        return { ...record };
      },
      async execute(context, value) {
        try { return await plugin.invoke(operation, value as Record<string, unknown>, context, revision, name); }
        catch (error) {
          if (error instanceof BrowserError) throw new AppError('TOOL_EXECUTION_ERROR', error.code, 502, { code: error.code, operation, actionOutcome: error.actionOutcome });
          throw error;
        }
      },
    };
  }
  return [
    tool('list_tabs', 'List authorized browser tabs.', {}, true),
    tool('observe', 'Read the selected page and bounded controls as untrusted content.', { tabRef: tab }, true),
    tool('select_tab', 'Bring an authorized tab to the foreground.', { tabRef: tab }),
    tool('open_tab', 'Open a URL within the authorized site scope.', { url: { type: 'string', maxLength: 2048 } }),
    tool('close_tab', 'Close the explicitly selected authorized tab.', { tabRef: tab }),
    tool('navigate', 'Navigate an authorized tab.', { tabRef: tab, url: { type: 'string', maxLength: 2048 } }),
    tool('reload', 'Reload an authorized tab.', { tabRef: tab }),
    tool('back', 'Go back in the selected tab history.', { tabRef: tab }),
    tool('click', 'Click a control from the current page observation.', { tabRef: tab, observationRef: observation, elementRef: element }),
    tool('fill', 'Replace text in an observed non-password input.', { tabRef: tab, observationRef: observation, elementRef: element, text: { type: 'string', minLength: 0, maxLength: 16000 } }),
    tool('press_key', 'Press a named key in the selected tab.', { tabRef: tab, key: { type: 'string', enum: ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End'] } }),
    tool('scroll', 'Scroll the selected page by CSS pixels.', { tabRef: tab, x: { type: 'integer', minimum: -10000, maximum: 10000 }, y: { type: 'integer', minimum: -10000, maximum: 10000 } }),
    tool('wait', 'Wait for document_complete; business rendering requires observation.', { tabRef: tab, timeoutMs: { type: 'integer', minimum: 1, maximum: 10000 } }, true),
    ...(screenshots ? [tool('screenshot', 'Save a viewport PNG in the current authorized workspace.', { tabRef: tab, path: { type: 'string', maxLength: 240 } }), tool('screenshot_element', 'Save an observed element PNG in the current authorized workspace.', { tabRef: tab, observationRef: observation, elementRef: element, path: { type: 'string', maxLength: 240 } })] : []),
  ];
}

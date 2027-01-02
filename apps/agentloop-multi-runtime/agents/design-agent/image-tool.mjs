import { createHash, randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppError, badRequest } from '@zhujun/agentloop';

const networkCodes = new Set(['EADDRNOTAVAIL', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT',
  'ERR_HTTP2_STREAM_ERROR', 'ERR_HTTP2_SESSION_ERROR', 'ERR_STREAM_PREMATURE_CLOSE']);
const knownEvents = new Set(['response.created', 'response.in_progress', 'response.output_item.added',
  'response.image_generation_call.in_progress', 'response.image_generation_call.generating',
  'response.image_generation_call.partial_image', 'response.image_generation_call.completed',
  'response.output_item.done', 'response.completed', 'response.failed', 'response.incomplete', 'error']);

// Never use a partial preview, provider error text or a status-only notification as the result.
function finalImage(line, progress, tail) {
  if (!line.startsWith('data:')) return;
  const data = line.slice(5).trim();
  if (!data) return;
  if (data === '[DONE]') throw Error('design_provider_no_image');
  let event;
  try { event = JSON.parse(data); } catch {
    if (tail) return; // A socket error mid-line is a transport failure.
    throw Error('design_provider_invalid_event');
  }
  progress.lastEvent = knownEvents.has(event?.type) ? event.type : 'other';
  if (['error', 'response.failed', 'response.incomplete'].includes(event?.type))
    throw Error('design_provider_generation_failed');
  const items = event?.type === 'response.output_item.done' ? [event.item]
    : event?.type === 'response.completed' ? event.response?.output : undefined;
  const image = Array.isArray(items) && items.find(item => item?.type === 'image_generation_call'
    && item.status === 'completed' && typeof item.result === 'string' && item.result.length);
  if (image) {
    const bytes = Buffer.from(image.result, 'base64');
    if (!bytes.length || bytes.toString('base64') !== image.result.padEnd(Math.ceil(image.result.length / 4) * 4, '='))
      throw Error('design_provider_invalid_bitmap');
    return bytes;
  }
  if (event?.type === 'response.completed') throw Error('design_provider_no_image');
}

export async function readGeneratedImage(response, progress = {}) {
  progress.status = response.status;
  progress.bytes = 0;
  if (!response.ok) throw Error('design_provider_http_' + response.status);
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw Error('design_provider_stream_required');
  const fragments = [];
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  try {
    for (;;) {
      let next;
      try { next = await reader.read(); } catch (error) {
        // A reset can follow a complete item before its trailing SSE newline.
        const image = finalImage(fragments.join('') + decoder.decode(), progress, true);
        if (image) return image;
        throw error;
      }
      if (next.done) {
        const image = finalImage(fragments.join('') + decoder.decode(), progress, true);
        if (image) return image;
        throw Error(fragments.length ? 'design_stream_truncated' : 'design_provider_no_image');
      }
      progress.bytes += next.value.length;
      if (progress.bytes > 64 * 1024 * 1024) throw Error('design_provider_stream_too_large');
      // Scan each packet once, even on a multi-megabyte base64 line.
      const lines = decoder.decode(next.value, { stream: true }).split('\n');
      const rest = lines.pop();
      for (const line of lines) {
        fragments.push(line);
        const image = finalImage(fragments.join(''), progress, false);
        fragments.length = 0;
        if (image) return image;
      }
      if (rest) fragments.push(rest);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function publishPng(root, path, data, signal) {
  const temp = join(root, '.' + randomUUID() + '.part');
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(data, { signal }); } finally { await file.close(); }
    signal?.throwIfAborted();
    await link(temp, join(root, path)); // Publish atomically without replacing an existing file.
  } finally {
    await unlink(temp).catch(() => {});
  }
}

function diagnostics(error, progress) {
  const code = [error?.cause?.code, error?.code].find(value => networkCodes.has(value));
  const summary = [code, progress.status && 'HTTP ' + progress.status,
    progress.bytes != null && '已收 ' + progress.bytes + ' 字节', progress.lastEvent && '最后事件 ' + progress.lastEvent];
  return summary.filter(Boolean).join('，');
}

export function imageTool(imageGeneration) {
  const name = 'design_generate_image';
  // Process-local protection against a fresh tool call after an ambiguous paid request.
  // Keep only digests, never briefs, network bodies, credentials or user identifiers.
  const pending = new Set();
  const uncertain = new Set();
  return {
    ...(imageGeneration.source && { source: imageGeneration.source }),
    isAvailableInGrant: () => imageGeneration.enabled(),
    name, executionMode: 'exclusive', replaySafe: false, effect: 'write', timeoutMs: 600000,
    workspaceOutput: 'result_file',
    capabilities: [{ id: 'design.generate_image', category: 'design', label: 'AI 生图',
      description: '按视觉简报生成简笔画、插画、海报主视觉、静态 UI 效果图或写实素材，保存为工作区 PNG，可直接交付或用于排版。' }],
    description: '向已配置的外部图像模型发送一段画面描述，生成一张 PNG 素材。返回实际文件路径与尺寸。超时或缺少图片时不要自动重复收费请求。',
    inputSchema: { type: 'object', additionalProperties: false, required: ['prompt'], properties: {
      prompt: { type: 'string', minLength: 1, maxLength: 4000, description: '只写可外发的视觉简报，含主体、构图、风格、比例和留白。' },
    } },
    parse(value) {
      if (!value || typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 4000
        || Object.keys(value).some(key => key !== 'prompt')) throw badRequest('design_prompt_invalid');
      return { prompt: value.prompt.trim() };
    },
    async execute(context, { prompt }) {
      const { grant, signal } = context;
      if (!grant.workspaceRoot || !grant.allowedToolNames.has(name)) throw Error('design_workspace_grant_required');
      signal?.throwIfAborted();
      const key = grant.runId && grant.actorUserId && createHash('sha256')
        .update(JSON.stringify([grant.actorUserId, grant.runId, grant.workspaceRoot, prompt.trim()])).digest('hex');
      if (key && (pending.has(key) || uncertain.has(key)))
        throw new AppError('TOOL_EXECUTION_ERROR', 'design_duplicate_blocked：本次任务的相同简报已提交，结果尚未确认。未重复发送，请先核对原请求。', 409);
      if (key) pending.add(key);
      const progress = {};
      const deadline = AbortSignal.timeout(570000);
      let phase = 'request', job;
      try {
        const result = await imageGeneration.request(grant.runId, grant.actorUserId, prompt,
          signal ? AbortSignal.any([deadline, signal]) : deadline, context);
        const { response, model } = result;
        job = result.job;
        phase = 'stream';
        const source = job ? Buffer.from(await response.arrayBuffer()) : await readGeneratedImage(response, progress);
        phase = 'decode';
        const image = sharp(source, { limitInputPixels: job ? 12000000 : 24000000, failOn: 'warning' });
        const metadata = await image.metadata();
        if (job ? metadata.format !== 'png' || metadata.width > 8192 || metadata.height > 8192
          : !['png', 'jpeg', 'webp'].includes(metadata.format)) throw Error('design_provider_invalid_bitmap');
        // Decode all pixels, but retain the exact bytes covered by the gateway receipt.
        if (job) await image.raw().toBuffer();
        const { data, info } = job ? { data: source, info: metadata } : await image.rotate().png().toBuffer({ resolveWithObject: true });
        const path = 'visual-' + randomUUID() + '.png';
        signal?.throwIfAborted();
        phase = 'save';
        await publishPng(grant.workspaceRoot, path, data, signal);
        return { artifact: { path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
          width: info.width, height: info.height, mimeType: 'image/png' }, model, ...(job && { job }) };
      } catch (error) {
        if (error instanceof AppError && error.message.startsWith('design_job_')) throw error;
        if (job) throw new AppError('TOOL_EXECUTION_ERROR', 'design_job_' + phase + '_failed：原图解码或保存失败（' +
          [job.id, job.request_id, job.warning].filter(Boolean).join(' / ') + '）。请勿重新生成。', 502);
        const denied = ['design_provider_not_authorized', 'design_provider_binding_missing', 'design_provider_config_invalid'].includes(error?.message);
        if (key && !denied && !(progress.status >= 400 && progress.status < 500)) {
          if (uncertain.size >= 1024) uncertain.delete(uncertain.values().next().value);
          uncertain.add(key);
        }
        signal?.throwIfAborted();
        if (denied)
          throw new AppError('CAPABILITY_UNAVAILABLE', '无法确认当前任务的生图授权或模型配置，未向供应商发起请求。请检查 Agent 的生图设置。', 503);
        const code = deadline.aborted ? 'design_provider_timeout'
          : /^design_provider_(?:http_\d{3}|stream_required|stream_too_large|no_image|invalid_event|generation_failed|invalid_bitmap)$/.test(error?.message)
            || error?.message === 'design_stream_truncated' ? error.message : 'design_' + phase + '_failed';
        const detail = diagnostics(error, progress);
        const reason = phase === 'stream' ? '未收到可用的完整成图' : phase === 'save' ? '图片保存失败' : phase === 'decode' ? '图片解码失败' : '请求未确认';
        throw new AppError('TOOL_EXECUTION_ERROR', code + '：' + reason + (detail ? '（' + detail + '）' : '') +
          '。请求可能已经计费，停止重试并向用户说明。', 502);
      } finally {
        if (key) pending.delete(key);
      }
    },
  };
}

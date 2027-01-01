import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppError, badRequest } from '@zhujun/agentloop';

// Only a final image item carries pixels. Status notifications and previews do not.
export async function readGeneratedImage(response) {
  if (!response.ok) throw Error('design_provider_http_' + response.status);
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw Error('design_provider_stream_required');
  let fragments = [], bytes = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 64 * 1024 * 1024) throw Error('design_provider_stream_too_large');
    // Base64 items can span thousands of network packets. Scan each chunk just once.
    const lines = decoder.decode(chunk, { stream: true }).split('\n');
    const rest = lines.pop();
    for (let line of lines) {
      if (fragments.length) {
        fragments.push(line);
        line = fragments.join('');
        fragments = [];
      }
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') throw Error('design_provider_no_image');
      let event;
      try { event = JSON.parse(data); } catch { throw Error('design_provider_invalid_event'); }
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type))
        throw Error('design_provider_generation_failed');
      const items = event.type === 'response.output_item.done' ? [event.item]
        : event.type === 'response.completed' ? event.response?.output : undefined;
      const image = items?.find(item => item?.type === 'image_generation_call'
        && item.status === 'completed' && typeof item.result === 'string' && item.result.length);
      if (image) return Buffer.from(image.result, 'base64');
      if (event.type === 'response.completed') throw Error('design_provider_no_image');
    }
    if (rest) fragments.push(rest);
  }
  throw Error('design_provider_no_image');
}

export function imageTool(imageGeneration) {
  const name = 'design_generate_image';
  return {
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
    async execute({ grant, signal }, { prompt }) {
      if (!grant.workspaceRoot || !grant.allowedToolNames.has(name)) throw Error('design_workspace_grant_required');
      const deadline = AbortSignal.timeout(570000);
      let phase = 'request';
      try {
        const { response, model } = await imageGeneration.request(grant.runId, grant.actorUserId, prompt,
          signal ? AbortSignal.any([deadline, signal]) : deadline);
        phase = 'stream';
        const source = await readGeneratedImage(response);
        phase = 'decode';
        const image = sharp(source, { limitInputPixels: 24000000, failOn: 'warning' });
        if (!['png', 'jpeg', 'webp'].includes((await image.metadata()).format)) throw Error('design_provider_invalid_bitmap');
        const { data, info } = await image.rotate().png().toBuffer({ resolveWithObject: true });
        const path = 'visual-' + randomUUID() + '.png';
        signal?.throwIfAborted();
        phase = 'save';
        await writeFile(join(grant.workspaceRoot, path), data, { mode: 0o600, flag: 'wx' });
        return { artifact: { path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
          width: info.width, height: info.height, mimeType: 'image/png' }, model };
      } catch (error) {
        signal?.throwIfAborted();
        if (['design_provider_not_authorized', 'design_provider_binding_missing', 'design_provider_config_invalid'].includes(error.message))
          throw new AppError('CAPABILITY_UNAVAILABLE', '无法确认当前任务的生图授权或模型配置，未向供应商发起请求。请检查 Agent 的生图设置。', 503);
        const code = deadline.aborted ? 'design_provider_timeout'
          : /^design_provider_[a-z0-9_]+$/.test(error.message) ? error.message : 'design_' + phase + '_failed';
        throw new AppError('TOOL_EXECUTION_ERROR', code + '：未保存成图。请求可能已经计费，停止重试并向用户说明。', 502);
      }
    },
  };
}

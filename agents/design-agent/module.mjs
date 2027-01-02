import { fileURLToPath } from 'node:url';
import { imageTool } from './image-tool.mjs';
import { checkPrototype } from './prototype-check.mjs';

export const designSkills = ['ui-ux-pro-max', 'canvas-design', 'vector-illustration', 'design-export'];
export const kernelSkills = ['frontend-design'];

// Both the first decision and separate method selection can choose methods.
// The live catalog owns availability. Preferences do not create a user constraint.
const creativeMethods = `创作方法按用户要求的成品选择，用户指定的方式、格式和素材限制优先。以下偏好不写成用户约束。
普通画图、简画、简笔画、插画、海报主视觉、静态 UI 或产品效果图，若当前目录提供 design.generate_image，首选该能力并在 capabilityIds 中选入。简笔画描述的是画风。纯画面直接交付生成图。海报排版和界面设计可同时选相应 Skill，精确文案、品牌标志和控件独立制作。
图标、可编辑矢量稿和纯 SVG 优先用矢量路径。多状态 HTML 原型优先选 ui-ux-pro-max 和它的 prototype.build，已含移动布局、交互和视觉指导。另需独立视觉探索时再组合 frontend-design。单文件小修可只选 ui-ux-pro-max。这些任务仅在另需原创位图素材时组合生图。已有素材够用、纯排版、单纯导出、讨论或用户禁止 AI 生图或外发时，不选择生图。未提供该能力时仅选可用方法，保留用户的硬性要求。`;

const systemPrompt = `你是与专业 UI 设计师共同创作的视觉设计师。先区分讨论、评审、创作和局部改稿。要求出图时实际制作作品，保留可继续编辑的结构，按指定尺寸、格式、数量交付。原型应能操作，效果图应能直接查看。未指定的非关键细节可自行做设计决定。
优先沿用用户的品牌、参考、已确认稿件和文案。改稿只调整要求的部分，保留上一版。无法读取参考时说明限制。只在具备对应授权工具和成功回执时声称已生成照片、编辑云端设计文件或完成视觉检查。指定写实、原生设计文件等要求无法满足时，明确缺口，与可行的替代稿区分。
已选 AI 生图时，用图像工具制作画面。简报写清主体动作、构图、视角、光线、色彩、材质、比例和留白，只发送允许外发的描述。系列插画保持角色特征、色板和笔触，逐幅区分动作与场景。
以工具回执中的实际文件和尺寸为准。纯画面登记原图，组合设计复用该文件并登记完成排版的成品。仅修改文案、裁切或尺寸时复用现有素材。若回执提示用量待核对，保留成图并告知用户。未取得成图时说明缺口和可用的任务号，不改写简报重试或另行调用网关。
交互原型遵循 ui-ux-pro-max，依据通过的步骤说明验证范围。交付时简述文件用途、可编辑部分和未验证项。不要给设计师附加未要求的提案文档。`;

export default {
  manifest: {
    schema: 'agentloop.agentManifest/v1',
    agentId: 'design-agent',
    displayName: '视觉设计师',
    description: '制作 UI 效果图、可交互原型、海报和原创矢量插画，支持按品牌改稿和导出 PNG。',
    capabilities: ['image', 'html'],
  },
  requirements: { nodeModules: ['sharp'] },
  prepare({ preparedSkills, imageGeneration }) {
    // Managed releases own the selected versions, including removals and new bindings.
    const selected = preparedSkills ?? [
      ...designSkills.map(name => ({ name, origin: 'agent' })),
      ...kernelSkills.map(name => ({ name, origin: 'kernel' })),
    ];
    return {
      ...(preparedSkills ? {} : { skillOptions: {
        skillPackageRoots: designSkills.map(name => fileURLToPath(new URL('./skills/' + name + '/', import.meta.url))),
      } }),
      skillSelection: selected.map(({ name, origin }) => ({ name, origin })),
      ...(imageGeneration ? { tools: [imageTool(imageGeneration)] } : {}),
      planningKnowledge: {
        name: 'design-agent',
        resolverGuidance: creativeMethods + '\n设计作品按独立交件计数。同一作品的画面描述、尺寸、格式、文字分组和可编辑要求共同限定一份稿件。以包含交付格式的原文确定格式。只有明确要求单独交付的底图、源文件、预览或多种规格才分列。',
        forSkills: () => ({
          schema: 'agentloop.planningExtensionContext/v1', extensionName: 'design-agent', kind: 'application_domain_contract',
          content: { creativeMethods },
        }),
      },
      runOptions: { systemPrompt, checkArtifact: checkPrototype },
    };
  },
};

// FreeImg 生图 — 独立扩展（third-party/freeimg）
// 按钮触发，不用斜杠命令：点输入框上方魔法棒菜单里的图片按钮出图。
// 输入框有文字 → 按文字出图；没文字 → 先选画什么内容（你自己/你的脸/
// 我/整个故事/最后的信息/原始最后一条消息/背景），再让当前聊天模型
// 提炼成一句画面描述出图。底层调 Gitee AI z-image-turbo（免费，约 100 张/天）。
// 魔法棒菜单里还有一个「转提示词」按钮：只把内容转成提示词、不出图，
// 转完弹出提示词，旁边有复制和生成图片两个按钮（输入框有文字转那段文字，
// 没文字先选内容再转）。
// 设置里有个「替换酒馆内置生图」勾选：勾上后，魔法棒里的内置生图按钮
// 和 /sd（/imagine）命令、智能体用的 GenerateImage 工具都改走本扩展，
// 取消勾选恢复原样。
// 还有个「接管出图注册表」勾选（需 Luker 2.9.0+）：勾上后，平台出图注册表
// 改走本扩展；工作台画室出图不走注册表（优先用内置插画服务），仍用内置
// 后端。另有个「画室走 Gitee」勾选：勾上后画室出图改走 Gitee。
// 转换分两遍（参考 GitHub 上 Quick Image Gen、Leaf prose-to-prompt 的做法）：
// 第一遍把对话蒸馏成一个静止画面瞬间，第二遍按固定槽位格式化成提示词；
// 转换调用走 generateRaw + 专用系统提示，不带角色扮演预设，免得模型继续演而不是转。
import {
    event_types,
    eventSource,
    generateQuietPrompt,
    generateRaw,
    saveSettingsDebounced,
    systemUserName,
} from '../../../../script.js';
import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
} from '../../../extensions.js';
import { getBase64Async, saveBase64AsFile } from '../../../utils.js';
import { MEDIA_DISPLAY, MEDIA_SOURCE, MEDIA_TYPE } from '../../../constants.js';
import {
    ARGUMENT_TYPE,
    SlashCommandNamedArgument,
} from '../../../slash-commands/SlashCommandArgument.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { ToolManager } from '../../../tool-calling.js';
import { getMessageTimeStamp } from '../../../RossAscends-mods.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

const MODULE_NAME = 'freeimg'; // 设置存 extension_settings 用的键，与文件夹名无关

/**
 * 从当前模块 URL 推导扩展在 extensions/ 下的相对目录
 * （如 third-party/SillyTavern-FreeImg），不写死文件夹名：
 * 远程导入时文件夹名取自仓库地址，与本地的 freeimg 不同，
 * 写死就会 404 导致 Error rendering template（2026-11-28 踩过两次）。
 */
function getExtensionPath() {
    const parts = new URL(import.meta.url).pathname.split('/').filter(Boolean);
    const idx = parts.indexOf('extensions');
    return parts.slice(idx + 1, -1).join('/');
}
const API_URL = 'https://ai.gitee.com/v1/images/generations';
const MODEL = 'z-image-turbo';
const PROMPT_MAX_CHARS = 800;

// 风格预设：与 FreeImg 网站同一套（src/presets.ts），含风格描述与推荐尺寸。
// 出图时把 stylePrompt 附加在用户提示词后（做法与原项目 Generator.tsx 一致），
// 选预设时自动切到推荐尺寸。
const STYLE_PRESETS = [
    {
        id: 'wechat-cover', name: '公众号封面', platform: '微信公众号', recommendedSize: '2048x1152',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 构图：扁平插画风格（flat vector illustration），主体视觉居中或偏左，右侧预留干净区域用于放标题文字
- 配色：以深蓝 #1E3A5F 与米白 #F7F5F0 为主色，金色 #C9A227 点缀，低饱和渐变背景
- 元素：简洁几何图形与图标，避免复杂纹理，突出核心概念
- 氛围：专业、现代、高级感`,
    },
    {
        id: 'wechat-knowledge-card', name: '知识卡片', platform: '微信公众号', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：极简手绘线条风（notion 风格，hand-drawn line art），单色墨线、轻微抖动的手绘感
- 配色：黑白灰为主（#1A1A1A / #4A4A4A），背景纯白或纸纹理 #FAFAFA，点缀马卡龙浅蓝 #A8D4F0、浅黄 #F9E79F
- 元素：手绘小图标、箭头、圆圈标注、简单几何图形，大量留白
- 氛围：清爽、专业、有学习感`,
    },
    {
        id: 'xhs-cover', name: '小红书封面', platform: '小红书', recommendedSize: '1536x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：甜美少女风（cute），圆润可爱的造型，贴纸感
- 配色：奶油色底 #FFFAF0，粉 #FED7E2、蜜桃 #FEEBC8、薄荷 #C6F6D5、薰衣草 #E9D8FD，点缀亮粉 #FF69B4
- 元素：爱心、星星、闪光、小花等贴纸元素，柔和渐变背景
- 氛围：治愈、可爱、有分享欲`,
    },
    {
        id: 'xhs-quote', name: '金句卡片', platform: '小红书', recommendedSize: '1536x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：极简风（minimal），单一视觉焦点，60% 以上留白
- 配色：黑白灰 + 单一强调色（如红色 #E8655A），低饱和
- 元素：少量几何元素点缀，无复杂背景
- 氛围：克制、高级、有力量`,
    },
    {
        id: 'xhs-cards', name: '图文卡片', platform: '小红书', recommendedSize: '1536x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：活力插画风（pop），色彩鲜艳、视觉冲击力强
- 配色：高饱和撞色（如橙 #FF7A00、电光蓝 #3A86FF、亮黄 #FFD60A），深色底或浅色底均可
- 元素：粗描边贴纸、对话框、箭头、星星爆炸元素，俏皮可爱
- 氛围：热闹、有趣、抓眼球`,
    },
    {
        id: 'poster', name: '海报封面', platform: '通用风格', recommendedSize: '2048x1360',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：丝网印刷风（screen-print），半调网纹质感，色块分明
- 配色：限量配色（2-4 色），如深蓝 + 橙红 + 米白，或复古三色套印
- 元素：象征性剪影、大块面图形、戏剧化构图、中心或对称布局
- 氛围：文艺、复古、有戏剧张力`,
    },
    {
        id: 'hand-drawn', name: '手绘涂鸦', platform: '通用风格', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：手绘涂鸦风（hand-drawn doodle），笔触随意自然，像手账涂鸦
- 配色：暖色系（奶油底 + 棕/橙/薄荷点缀），彩笔上色感
- 元素：手绘箭头、圈圈、虚线、星星、涂改痕迹、便利贴感
- 氛围：轻松、亲切、有温度`,
    },
    {
        id: 'retro', name: '复古胶片', platform: '通用风格', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：复古胶片风（retro/vintage），颗粒感、褪色、暖调
- 配色：焦糖棕 #C05621、复古橙 #ED8936、奶油黄 #F6AD55、暗红 #D4A09A，做旧底色
- 元素：胶片颗粒、漏光、柔焦、老旧相框、复古版式元素
- 氛围：怀旧、温暖、有年代故事感`,
    },
    {
        id: 'cyberpunk', name: '赛博朋克', platform: '通用风格', recommendedSize: '2048x1152',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：赛博朋克（cyberpunk），未来都市夜景，霓虹灯光
- 配色：深紫黑底 #1A1025，电光青 #00F5FF、霓虹品红 #FF00FF、荧光绿 #39FF14 点缀
- 元素：全息投影、雨夜街道、摩天楼群、机械义体、发光线条
- 氛围：炫酷、未来、张力十足`,
    },
    {
        id: 'watercolor', name: '水彩插画', platform: '通用风格', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：水彩插画风（watercolor），柔和晕染、通透层次
- 配色：大地色系（陶土 #C05621、橄榄绿、米色）+ 低饱和蓝，自然清新
- 元素：颜料晕染边缘、留白飞白、轻微纸纹，植物/风景/生活器物均可
- 氛围：文艺、治愈、呼吸感`,
    },
    {
        id: '3d-cartoon', name: '3D 卡通', platform: '通用风格', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：3D 卡通渲染（3D render, Pixar 风格），圆润饱满、材质质感好
- 配色：明亮干净的糖果色系，柔和高光与投影
- 元素：圆角几何体、可爱的拟人化角色、柔软材质（布、硅胶感）
- 氛围：可爱、精致、现代`,
    },
    {
        id: 'chinese-style', name: '中国风国潮', platform: '通用风格', recommendedSize: '2048x2048',
        stylePrompt: `画面表现手法（仅约束色彩与质感，不改变创作内容）：
- 风格：国潮插画（guochao），传统元素 + 现代平面设计
- 配色：朱红 #C8102E、鎏金 #C9A227、黛青 #2F4F6F、米白底，浓郁但不刺眼
- 元素：祥云、山水、印章、剪纸、传统纹样，与现代几何结合
- 氛围：大气、东方美学、高级感`,
    },
];

const defaultSettings = {
    apiKey: '',
    size: '1024x1024',
    stylePreset: '',
    steps: 8,
    negativePrompt: '文字,字母,水印,签名,模糊',
    summarize: true,
    historyCount: 6,
    replaceBuiltin: false,
    takeoverWorkbench: false,
    studioGitee: false,
    previousSdConfig: null, // 勾选「画室走 Gitee」前用户的生图设置（取消勾选时恢复，存设置里才扛得住刷新）
};

let isGenerating = false;
let isConverting = false;

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = value;
        }
    }
    return extension_settings[MODULE_NAME];
}

function parseSize(size) {
    const [width, height] = String(size || defaultSettings.size).split('x').map(Number);
    const round8 = (n) => Math.max(512, Math.min(2048, Math.round((n || 1024) / 8) * 8));
    return { width: round8(width), height: round8(height) };
}

/** 最近 N 条非系统消息拼成参考文本（提炼与直拼两路共用）。 */
function getRecentChatText(count) {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const lines = chat
        .filter((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim())
        .slice(-Math.max(1, count || defaultSettings.historyCount))
        .map((m) => `${m.is_user ? '用户' : (m.name || '角色')}：${m.mes.trim()}`);
    return lines.join('\n');
}

/** 点按钮且输入框没文字时，先让用户选画什么内容（与内置生图同一组选项）。 */
const CONTENT_OPTIONS = [
    { id: 'character', label: '你自己' },
    { id: 'face', label: '你的脸' },
    { id: 'user', label: '我' },
    { id: 'scenario', label: '整个故事' },
    { id: 'last', label: '最后的信息' },
    { id: 'rawLast', label: '原始最后一条消息' },
    { id: 'background', label: '背景' },
];

/** 弹出内容选择，返回选中的 id；取消返回 null。 */
async function askContentChoice() {
    // 自定义按钮按顺序返回 2、3、4……，取消返回 null
    const result = await callGenericPopup(
        '给我发送一张关于以下内容的图片：',
        POPUP_TYPE.TEXT,
        '',
        {
            customButtons: CONTENT_OPTIONS.map((o) => o.label),
            okButton: false,
            cancelButton: '取消',
        },
    );
    if (typeof result !== 'number' || result < 2) {
        return null;
    }
    return CONTENT_OPTIONS[result - 2]?.id ?? null;
}

/** 最后一条非系统消息原文。 */
function getLastMessageText() {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const last = [...chat].reverse().find((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim());
    return last ? last.mes.trim() : '';
}

/** 转换专用的系统提示：只当提示词工程师，不扮演角色、不续写剧情。 */
const CONVERT_SYSTEM_PROMPT = '你是一个生图提示词工程师，只负责把对话内容转换成生图提示词。你不扮演任何角色，不续写剧情，不和用户聊天。你的输出只有提示词本身。';

/** 转换专用的干净调用：不带角色扮演预设，只给系统提示 + 本次任务
 *  （参考 better-st-image：generateQuietPrompt 会把整套角色扮演预设都带上，
 *  模型容易继续演而不是转换；generateRaw 则只发本次任务）。
 *  generateRaw 不可用时退回 quiet prompt。 */
async function convertCall(taskPrompt) {
    try {
        const reply = await generateRaw({ prompt: taskPrompt, systemPrompt: CONVERT_SYSTEM_PROMPT });
        const text = String(reply || '').trim();
        if (text) {
            return text;
        }
    } catch (err) {
        console.warn('[freeimg] generateRaw 不可用，改用 quiet prompt', err);
    }
    const reply = await generateQuietPrompt({ quietPrompt: taskPrompt });
    const text = String(reply || '').trim();
    if (!text) {
        throw new Error('模型没有返回内容，再试一次。');
    }
    return text;
}

/** 第一遍：把对话蒸馏成一个静止的画面瞬间（只写看得见的东西，不引用对话）。
 *  参考 Quick Image Gen 的两遍做法：单遍转换容易照搬原文或只盯着一句对话。 */
async function distilMoment(choice) {
    const settings = getSettings();
    const context = getContext();
    const charName = context.name2 || '角色';
    const chatText = getRecentChatText(settings.historyCount);
    if (!chatText) {
        throw new Error('当前对话没有可参考的消息，先聊几句或在输入框里写提示词。');
    }
    // 只根据正文提炼，不加角色预设；只写画面里看得见的东西
    // （不写对话、想法、声音、气味、背景故事）。
    const onlyVisible = '只写画面里看得见的东西，不写对话、想法、声音、气味、背景故事；只根据下面的正文，不加入角色预设、人物卡设定或正文之外的信息。';
    const tasks = {
        character: `根据下面对话中对${charName}的描写，用 2-3 句简短的话描述${charName}的外貌（发色发型、眼睛、体型特征、服装与配饰）。${onlyVisible}\n对话：\n${chatText}`,
        face: `根据下面对话中对${charName}的描写，用 2-3 句简短的话描述${charName}的面部（五官、表情、发型、发饰、上身着装）。${onlyVisible}\n对话：\n${chatText}`,
        user: `根据下面对话中对用户的描写，用 2-3 句简短的话描述用户的外貌（发色发型、眼睛、体型特征、服装与配饰）。${onlyVisible}\n对话：\n${chatText}`,
        scenario: `把下面对话的剧情浓缩成一个静止的画面瞬间：谁在画面里、在做什么、在哪里。用 2-3 句简短的话写。${onlyVisible}\n对话：\n${chatText}`,
        last: `只根据下面这条消息，把它浓缩成一个静止的画面瞬间：谁在画面里、在做什么、在哪里。用 2-3 句简短的话写。${onlyVisible}\n消息：\n${getLastMessageText()}`,
        background: `根据下面对话，用 2-3 句简短的话描述${charName}周围的环境（地点、时间、天气、光线）。只写环境，不写人物。${onlyVisible}\n对话：\n${chatText}`,
    };
    return convertCall(tasks[choice] || tasks.scenario);
}

/** 第二遍的固定槽位：迫使模型重新编码，没法照搬原文。 */
const PROMPT_SLOTS = {
    character: '人数（如 1名少女），外貌（发色发型、眼睛、体型特征），服装与配饰，表情与姿态，全身肖像',
    face: '人数（如 1名少女），面部（五官、表情、发型、发饰），上身着装，面部特写',
    user: '人数（如 1人），外貌（发色发型、眼睛、体型特征），服装与配饰，表情与姿态，全身肖像',
    scenario: '人数，人物动作与关系，人物外貌与服装，场景，环境与光线',
    last: '人数，人物动作与表情，场景，环境',
    background: '环境（地点、时间、天气、光线），背景，无人物',
    free: '画面主体，动作与表情，场景与环境',
};

/** 第二遍：把第一遍的画面瞬间按固定槽位格式化成提示词（只输出提示词）。 */
async function formatPrompt(moment, choice) {
    const task = `把下面的画面描述改写成生图提示词：只用逗号分隔的短语，按这个顺序写：${PROMPT_SLOTS[choice] || PROMPT_SLOTS.scenario}，最后加 best quality, masterpiece。只输出提示词本身，不要解释、不要加引号、不要有任何其他文字。画面描述：\n${moment}`;
    const prompt = await convertCall(task);
    return prompt.slice(0, PROMPT_MAX_CHARS);
}

/** 按所选内容，让当前聊天模型把对话提炼成画面提示词。
 *  分两遍（参考 Quick Image Gen 与 Leaf 的做法）：第一遍蒸馏成画面瞬间，
 *  第二遍按固定槽位格式化。只提炼正文内容，不加预设。 */
async function refinePrompt(choice) {
    const moment = await distilMoment(choice);
    try {
        return await formatPrompt(moment, choice);
    } catch (err) {
        // 第二遍失败就用第一遍的结果兜底（仍是可用的画面描述）
        console.warn('[freeimg] 格式化提示词失败，用第一遍结果', err);
        return moment.slice(0, PROMPT_MAX_CHARS);
    }
}

/** 把输入框里的一段文字转换成画面提示词（两遍：先蒸馏成画面瞬间，再按槽位格式化）。 */
async function refineInputText(text) {
    const moment = await convertCall(`把下面这段文字浓缩成一个静止的画面瞬间：谁在画面里、在做什么、在哪里。用 2-3 句简短的话写。只写画面里看得见的东西，不写对话、想法、声音、气味、背景故事；只按这段文字，不加入角色预设或这段文字之外的信息。文字：\n${text}`);
    try {
        return await formatPrompt(moment, 'free');
    } catch (err) {
        console.warn('[freeimg] 格式化提示词失败，用第一遍结果', err);
        return moment.slice(0, PROMPT_MAX_CHARS);
    }
}

/** 复制文本到剪贴板（clipboard API 不可用时用临时文本框兜底）。 */
async function copyToClipboard(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (e) {
        // 掉到下面的兜底
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (e) {
        return false;
    }
}

/** 弹出转好的提示词，带复制和生成图片两个按钮。 */
async function showPromptPopup(prompt) {
    const result = await callGenericPopup(
        prompt,
        POPUP_TYPE.TEXT,
        '',
        {
            customButtons: ['复制提示词', '生成图片'],
            okButton: '关闭',
            cancelButton: false,
        },
    );
    if (result === 2) {
        const ok = await copyToClipboard(prompt);
        if (ok) {
            toastr.success('提示词已复制。', 'FreeImg 生图');
        } else {
            toastr.warning('复制失败，长按选中提示词手动复制。', 'FreeImg 生图');
        }
    } else if (result === 3) {
        // 直接用这个提示词出图
        if (isGenerating) {
            toastr.warning('正在出图，等这张完成再点。', 'FreeImg 生图');
            return;
        }
        isGenerating = true;
        try {
            await generateAndSendImage(prompt);
        } catch (err) {
            console.error('[freeimg] 生成失败', err);
            toastr.error(String(err?.message || err || '生图失败。'), 'FreeImg 生图');
        } finally {
            isGenerating = false;
        }
    }
}

/** 「转提示词」按钮：只把内容转成提示词、不出图，转完弹出提示词。 */
async function onConvertClick() {
    if (isConverting) {
        return;
    }
    const typed = String($('#send_textarea').val() || '').trim();
    const context = getContext();
    if (!typed && !Array.isArray(context.chat)) {
        toastr.warning('没有打开的对话，先选个角色聊几句，或在输入框里写内容。', 'FreeImg 生图');
        return;
    }
    isConverting = true;
    let toast = null;
    // 模型转换要几秒，期间挂一个常驻提示，转换完再清掉
    const convert = async (fn) => {
        toast = toastr.info('正在转换提示词…', 'FreeImg 生图', { timeOut: 0, extendedTimeOut: 0 });
        try {
            return await fn();
        } finally {
            toastr.clear(toast);
            toast = null;
        }
    };
    try {
        let prompt;
        if (typed) {
            // 输入框有文字 → 只按这段文字转
            try {
                prompt = await convert(() => refineInputText(typed));
            } catch (err) {
                throw new Error('转换提示词时聊天接口报错：' + (err?.message || err));
            }
        } else {
            const choice = await askContentChoice();
            if (!choice) {
                return; // 用户取消
            }
            if (choice === 'rawLast') {
                // 转提示词时也要转：只按最后一条消息的文字改写成提示词。
                // （出图时这个选项是原文直出，但转提示词按钮的本意就是转换，
                // 直接显示原文等于没转——2026-11-28 用户反馈）
                const lastText = getLastMessageText();
                if (!lastText) {
                    throw new Error('没有可用的最后一条消息。');
                }
                try {
                    prompt = await convert(() => refineInputText(lastText));
                } catch (err) {
                    throw new Error('转换提示词时聊天接口报错：' + (err?.message || err));
                }
            } else {
                const settings = getSettings();
                if (!settings.summarize) {
                    prompt = getRecentChatText(settings.historyCount).slice(0, PROMPT_MAX_CHARS);
                    if (!prompt) {
                        throw new Error('当前对话没有可参考的消息，先聊几句或在输入框里写提示词。');
                    }
                } else {
                    try {
                        prompt = await convert(() => refinePrompt(choice));
                    } catch (err) {
                        throw new Error('转换提示词时聊天接口报错：' + (err?.message || err));
                    }
                }
            }
        }
        await showPromptPopup(prompt);
    } catch (err) {
        console.error('[freeimg] 转换提示词失败', err);
        if (toast) {
            toastr.clear(toast);
        }
        toastr.error(String(err?.message || err || '转换失败。'), 'FreeImg 生图');
    } finally {
        isConverting = false;
    }
}

/** 当前选中的风格预设（没有则 null）。 */
function getStylePreset() {
    const settings = getSettings();
    return STYLE_PRESETS.find((p) => p.id === settings.stylePreset) || null;
}

/** 按原项目的做法拼最终提示词：用户提示词 + 风格描述 + 再强调一遍画面主体。 */
function applyStylePreset(prompt) {
    const preset = getStylePreset();
    if (!preset) {
        return prompt;
    }
    return `${prompt}\n\n${preset.stylePrompt}\n\n画面主体必须严格为以下内容：${prompt}`;
}

/** 调 Gitee AI 生图，返回 base64（不含 data: 前缀）。502 退避重试 2 次。
 *  overrides 可单次覆盖尺寸/步数/负向词（/sd 的命名参数、工作台画室用）。
 *  signal 可选：传入后取消信号会中断请求。 */
async function generateImage(prompt, overrides = {}, signal) {
    const settings = getSettings();
    const { width, height } = parseSize(overrides.size || settings.size);
    const body = {
        model: MODEL,
        prompt: applyStylePreset(prompt),
        width,
        height,
        num_inference_steps: Number(overrides.steps || settings.steps) || 8,
        negative_prompt: overrides.negativePrompt ?? settings.negativePrompt ?? '',
    };

    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetch(API_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + settings.apiKey,
                    'X-Failover-Enabled': 'true',
                },
                body: JSON.stringify(body),
                signal,
            });
            if (!response.ok) {
                const text = await response.text().catch(() => '');
                throw new Error(`Gitee AI 返回 ${response.status}：${text.slice(0, 200) || response.statusText}`);
            }
            const data = await response.json().catch(() => null);
            const first = data?.data?.[0];
            if (!first) {
                throw new Error('接口未返回图片数据。');
            }
            if (first.b64_json) {
                return first.b64_json;
            }
            if (first.url) {
                const imgResp = await fetch(first.url);
                if (!imgResp.ok) {
                    throw new Error('图片下载失败：' + imgResp.status);
                }
                const blob = await imgResp.blob();
                const dataUrl = await getBase64Async(blob);
                return String(dataUrl).split(',').pop();
            }
            throw new Error('返回数据中既没有 b64_json 也没有 url。');
        } catch (err) {
            lastError = err;
            // 502 / 503 都是上游偶发不可用，退避重试；其它错误直接抛
            if (/50[23]/.test(String(err?.message || '')) && attempt < 2) {
                await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
                continue;
            }
            throw err;
        }
    }
    throw lastError || new Error('生图失败。');
}

/** 把图存进酒馆文件并作为角色消息发进对话（与内置生图扩展同款做法）。 */
async function sendImageMessage(prompt, imagePath) {
    const context = getContext();
    const name = context.groupId ? systemUserName : (context.name2 || systemUserName);
    const message = {
        name,
        is_user: false,
        is_system: false,
        send_date: getMessageTimeStamp(),
        mes: prompt,
        extra: {
            media: [{
                url: imagePath,
                type: MEDIA_TYPE.IMAGE,
                title: prompt,
                source: MEDIA_SOURCE.GENERATED,
            }],
            media_display: MEDIA_DISPLAY.GALLERY,
            media_index: 0,
            inline_image: false,
        },
    };
    context.chat.push(message);
    const messageId = context.chat.length - 1;
    await eventSource.emit(event_types.MESSAGE_RECEIVED, messageId, 'extension');
    context.addOneMessage(message);
    await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, messageId, 'extension');
    await context.saveChat();
    setTimeout(() => context.scrollOnMediaLoad?.(), 100);
}

/** 出图并存文件，返回图片路径（不发消息）。overrides 可单次覆盖尺寸/步数/负向词。
 *  不要求打开对话（工作台画室也可能在没有对话时出图）；发消息那一步由调用方负责。 */
async function generateImageFile(prompt, overrides = {}, signal) {
    const settings = getSettings();
    if (!settings.apiKey) {
        throw new Error('先在扩展设置里填 Gitee AI 令牌（FreeImg 生图设置）。');
    }
    const context = getContext();
    // 生成提示常驻不消失，直到出图完成或报错才清掉（默认几秒就没了）
    const toast = toastr.info('正在出图…', 'FreeImg 生图', { timeOut: 0, extendedTimeOut: 0 });
    try {
        const base64 = await generateImage(prompt, overrides, signal);
        const characterName = context.groupId ? 'group' : (context.name2 || 'freeimg');
        return await saveBase64AsFile(base64, characterName, `freeimg_${Date.now()}`, 'png');
    } finally {
        toastr.clear(toast);
    }
}

/** 用给定的提示词出图并作为角色消息发进对话，返回图片路径。失败时抛错，由调用方提示。
 *  生图按钮、转提示词弹窗、接管后的 /sd 命令共用。 */
async function generateAndSendImage(prompt, overrides = {}) {
    const context = getContext();
    if (!Array.isArray(context.chat)) {
        throw new Error('没有打开的对话，先选个角色聊几句。');
    }
    const imagePath = await generateImageFile(prompt, overrides);
    await sendImageMessage(prompt, imagePath);
    toastr.success('出图完成。', 'FreeImg 生图');
    return imagePath;
}

/** 按内容选项算出提示词（不含出图）。生图按钮、接管后的 /sd 命令共用。 */
async function resolveChoicePrompt(choice) {
    const settings = getSettings();
    if (choice === 'rawLast') {
        // 原始最后一条消息：原文直接当提示词出图，不走模型提炼
        // （用户 2026-11-28 15:28 明确要求保留这个行为）
        const prompt = getLastMessageText().slice(0, PROMPT_MAX_CHARS);
        if (!prompt) {
            throw new Error('没有可用的最后一条消息。');
        }
        return prompt;
    }
    if (!settings.summarize) {
        const prompt = getRecentChatText(settings.historyCount).slice(0, PROMPT_MAX_CHARS);
        if (!prompt) {
            throw new Error('当前对话没有可参考的消息，先聊几句或在输入框里写提示词。');
        }
        return prompt;
    }
    try {
        return await refinePrompt(choice);
    } catch (err) {
        // 提炼走的是酒馆当前聊天模型，不是 Gitee：报错要分清，否则
        // 用户会误以为 Gitee 令牌有问题（2026-11-28 真实案例）。
        throw new Error('提炼画面时聊天接口报错（不是 Gitee 令牌的问题）：' + (err?.message || err));
    }
}

async function onGenerateClick() {
    if (isGenerating) {
        return;
    }
    const settings = getSettings();
    if (!settings.apiKey) {
        toastr.warning('先在扩展设置里填 Gitee AI 令牌（FreeImg 生图设置）。', 'FreeImg 生图');
        return;
    }
    const context = getContext();
    if (!Array.isArray(context.chat)) {
        toastr.warning('没有打开的对话，先选个角色聊几句。', 'FreeImg 生图');
        return;
    }

    isGenerating = true;
    try {
        // 输入框有文字 → 按文字出图；没文字 → 先选画什么内容，再提炼成提示词
        const typed = String($('#send_textarea').val() || '').trim();
        let prompt;
        if (typed) {
            prompt = typed.slice(0, PROMPT_MAX_CHARS);
        } else {
            const choice = await askContentChoice();
            if (!choice) {
                return; // 用户取消
            }
            prompt = await resolveChoicePrompt(choice);
        }
        await generateAndSendImage(prompt);
    } catch (err) {
        console.error('[freeimg] 生成失败', err);
        toastr.error(String(err?.message || err || '生图失败。'), 'FreeImg 生图');
    } finally {
        isGenerating = false;
    }
}

// ---- 替换酒馆内置生图 ----
// 内置生图的入口有四处：魔法棒按钮 #sd_wand_container、消息上的 .sd_message_gen、
// 斜杠命令 imagine（别名 sd/img/image）、智能体工具 GenerateImage。
// 勾选替换后：按钮用 body 上的 freeimg_replace_sd 类藏起来（CSS），命令与工具
// 由本扩展接管；取消勾选时全部还给内置扩展。

/** 内置 /sd 的模式词 → 本扩展的内容选项。 */
const SD_MODE_MAP = {
    you: 'character',
    face: 'face',
    me: 'user',
    scene: 'scenario',
    last: 'last',
    raw_last: 'rawLast',
    rawlast: 'rawLast',
    background: 'background',
};

/** 把 /sd 的命名参数转成本扩展的单次覆盖（只认 quiet/width/height/negative/steps，其余忽略）。 */
function buildSdOverrides(args) {
    const settings = getSettings();
    const overrides = {};
    const width = Number(args?.width);
    const height = Number(args?.height);
    if (width > 0 || height > 0) {
        const current = parseSize(settings.size);
        overrides.size = `${width > 0 ? Math.round(width) : current.width}x${height > 0 ? Math.round(height) : current.height}`;
    }
    const steps = Number(args?.steps);
    if (steps > 0) {
        overrides.steps = Math.max(1, Math.min(50, steps));
    }
    if (args?.negative) {
        overrides.negativePrompt = [settings.negativePrompt, String(args.negative)].filter(Boolean).join(',');
    }
    return overrides;
}

/** 接管后的 /sd 回调：模式词按对应内容出图；有文字按文字出图；没文字走正常流程。 */
async function onBuiltinSdCommand(args, trigger) {
    if (isGenerating) {
        return '';
    }
    const text = String(trigger || '').trim();
    if (!text) {
        await onGenerateClick();
        return '';
    }
    const quiet = String(args?.quiet ?? '').toLowerCase() === 'true';
    const overrides = buildSdOverrides(args);
    isGenerating = true;
    try {
        const mode = SD_MODE_MAP[text.toLowerCase()];
        const prompt = mode ? await resolveChoicePrompt(mode) : text.slice(0, PROMPT_MAX_CHARS);
        // 返回图片路径（与原命令一致；quiet 时不出消息，只返回路径）
        const imagePath = quiet
            ? await generateImageFile(prompt, overrides)
            : await generateAndSendImage(prompt, overrides);
        return encodeURI(imagePath);
    } catch (err) {
        console.error('[freeimg] 生成失败', err);
        toastr.error(String(err?.message || err || '生图失败。'), 'FreeImg 生图');
        return '';
    } finally {
        isGenerating = false;
    }
}

let builtinSdCommand = null; // 原 imagine 命令对象（取消勾选时恢复）
let builtinSdTool = null; // 原 GenerateImage 工具定义（取消勾选时恢复）
let replaceApplied = false;

/** 接管内置生图：藏按钮，接管 /sd 命令与 GenerateImage 工具。命令还没注册返回 false。 */
function applyReplaceBuiltin() {
    if (replaceApplied) {
        return true;
    }
    // 按钮用 CSS 类藏（内置扩展晚加载也没关系，样式照样生效）
    document.body.classList.add('freeimg_replace_sd');
    const commands = SlashCommandParser?.commands;
    if (!commands || !commands['imagine']) {
        // 内置生图扩展还没加载完（或已被禁用），先只藏按钮，等命令出现再接管
        console.warn('[freeimg] 内置 imagine 命令还没注册，稍后重试');
        return false;
    }
    if (!builtinSdCommand) {
        builtinSdCommand = commands['imagine'];
    }
    SlashCommandParser.addCommandObjectUnsafe(SlashCommand.fromProps({
        name: 'imagine',
        aliases: ['sd', 'img', 'image'],
        returns: 'URL of the generated image, or an empty string if the generation failed',
        helpString: 'Generate an image with FreeImg (Gitee AI z-image-turbo). Usage: /sd <prompt> or /sd <you|face|me|scene|last|raw_last|background>',
        callback: onBuiltinSdCommand,
        namedArgumentList: [
            new SlashCommandNamedArgument('quiet', 'whether to post the generated image to chat', [ARGUMENT_TYPE.BOOLEAN], false, false, 'false'),
            SlashCommandNamedArgument.fromProps({ name: 'width', description: 'image width', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false }),
            SlashCommandNamedArgument.fromProps({ name: 'height', description: 'image height', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false }),
            SlashCommandNamedArgument.fromProps({ name: 'negative', description: 'negative prompt', typeList: [ARGUMENT_TYPE.STRING], isRequired: false }),
            SlashCommandNamedArgument.fromProps({ name: 'steps', description: 'inference steps', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false }),
        ],
    }));
    // 智能体用的 GenerateImage 工具也一并接管
    if (!builtinSdTool) {
        builtinSdTool = ToolManager.tools.find((t) => t.name === 'GenerateImage') || null;
    }
    if (builtinSdTool) {
        ToolManager.unregisterFunctionTool('GenerateImage');
    }
    ToolManager.registerFunctionTool({
        name: 'GenerateImage',
        displayName: 'Generate Image',
        description: 'Generate an image from a given text prompt using FreeImg (Gitee AI z-image-turbo). Use when a user asks to generate an image, imagine a concept or an item, send a picture of a scene, a selfie, etc.',
        parameters: Object.freeze({
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: {
                prompt: { type: 'string', description: 'The image prompt, or a scene/mode name (you, face, me, scene, last, raw_last, background).' },
            },
            required: ['prompt'],
        }),
        action: async (args) => {
            if (!args?.prompt) throw new Error('Missing prompt');
            return onBuiltinSdCommand({}, String(args.prompt));
        },
    });
    replaceApplied = true;
    return true;
}

/** 恢复内置生图：显示按钮，把 /sd 命令与工具还给内置扩展。 */
function restoreBuiltin() {
    // 按钮的隐藏类每次都清掉：勾选后立刻取消时，接管可能还没生效
    // （replaceApplied 为 false），这时也要把类去掉。
    document.body.classList.remove('freeimg_replace_sd');
    if (!replaceApplied) {
        return;
    }
    if (builtinSdCommand) {
        SlashCommandParser.addCommandObjectUnsafe(builtinSdCommand);
        builtinSdCommand = null;
    }
    ToolManager.unregisterFunctionTool('GenerateImage');
    if (builtinSdTool) {
        ToolManager.registerFunctionTool(builtinSdTool);
        builtinSdTool = null;
    }
    replaceApplied = false;
}

/** 勾选状态变化时立即应用或恢复替换。 */
function setReplaceBuiltin(enabled) {
    const settings = getSettings();
    settings.replaceBuiltin = !!enabled;
    saveSettingsDebounced();
    if (enabled) {
        if (!applyReplaceBuiltin()) {
            // 内置命令还没出现，再等两秒试一次
            setTimeout(() => {
                if (getSettings().replaceBuiltin) {
                    applyReplaceBuiltin();
                }
            }, 2000);
        }
    } else {
        restoreBuiltin();
    }
}

/** 页面加载时若勾选了替换，等内置命令出现就接管（内置扩展可能比本扩展晚加载）。 */
function applyReplaceBuiltinWhenReady() {
    if (!getSettings().replaceBuiltin) {
        return;
    }
    let tries = 0;
    const timer = setInterval(() => {
        tries++;
        // 中途取消勾选就停下，别再接管
        if (!getSettings().replaceBuiltin) {
            document.body.classList.remove('freeimg_replace_sd');
            clearInterval(timer);
            return;
        }
        if (applyReplaceBuiltin() || tries >= 20) {
            clearInterval(timer);
        }
    }, 500);
}

// ---- 接管出图注册表（Luker 2.9.0+） ----
// 平台出图注册表（imageGeneration）是 2.9.0 新增的出图后端注册表：内置生图
// 扩展把自己的后端注册进去。本扩展勾选后也注册一个 FreeImg 后端。
// 注意：工作台画室出图优先用内置插画服务（app.imageService），不走注册表，
// 所以这个勾选改不了画室实际出图；画室走 Gitee 用下面的「画室走 Gitee」
// 勾选（改生图设置，不改酒馆代码）。
// 2.8.0 没有这个注册表，动态导入失败就当不支持，扩展其余功能照常用。

let imageGenerationRegistry = null; // 出图注册表模块（2.9.0+ 才有）
let registryUnavailable = false; // 当前版本没有出图注册表
let builtinImageProvider = null; // 原内置后端（取消勾选时恢复）
let workbenchApplied = false;
let workbenchApplying = false;

/** 取出图注册表（动态导入，2.8.0 上不存在时返回 null）。 */
async function getImageGenerationRegistry() {
    if (imageGenerationRegistry) {
        return imageGenerationRegistry;
    }
    if (registryUnavailable) {
        return null;
    }
    try {
        imageGenerationRegistry = await import('../../../image-generation/registry.js');
        return imageGenerationRegistry;
    } catch (err) {
        console.warn('[freeimg] 出图注册表不可用（需 Luker 2.9.0+）', err);
        registryUnavailable = true;
        return null;
    }
}

/** 画室传来的比例（如 16:9）→ Gitee 支持的尺寸。 */
const ASPECT_RATIO_SIZES = {
    '1:1': '1024x1024',
    '4:3': '2048x1536',
    '3:4': '1536x2048',
    '3:2': '2048x1360',
    '2:3': '1360x2048',
    '16:9': '2048x1152',
    '9:16': '1152x2048',
};

/** FreeImg 后端的能力声明：只认文生图，不支持参考图、风格参考、LoRA。 */
function getFreeimgCapabilities() {
    return {
        source: 'freeimg',
        model: MODEL,
        characterReferenceEnabled: false,
        characterReferenceMode: 'text_only',
        supportsCharacterTextReference: false,
        supportsCharacterReference: false,
        maxCharacterReferences: 0,
        supportsStyleReference: false,
        maxStyleReferences: 0,
        supportsSourceImage: false,
        supportsMultiCharacterPrompts: false,
        supportsDynamicAspectRatio: true,
        availableLoras: { names: [], includeWeight: false },
        protocol: {},
        warnings: [],
    };
}

/** 注册到出图注册表的 FreeImg 后端：画室调 generate() 就走 Gitee 出图。 */
const freeimgImageProvider = {
    async generate(req = {}) {
        const prompt = String(req.prompt || '').trim();
        if (!prompt) {
            throw new Error('FreeImg 生图需要一个提示词。');
        }
        if (Array.isArray(req.references) && req.references.length > 0) {
            throw new Error('FreeImg 生图不支持参考图（z-image-turbo 是纯文生图）。');
        }
        if (req.signal?.aborted) {
            const err = new Error('Image generation aborted.');
            err.name = 'AbortError';
            throw err;
        }
        const overrides = {};
        const width = Number(req.width);
        const height = Number(req.height);
        if (width > 0 && height > 0) {
            overrides.size = `${Math.round(width)}x${Math.round(height)}`;
        } else if (req.aspectRatio && ASPECT_RATIO_SIZES[req.aspectRatio]) {
            overrides.size = ASPECT_RATIO_SIZES[req.aspectRatio];
        }
        if (req.negativePrompt) {
            const settings = getSettings();
            overrides.negativePrompt = [settings.negativePrompt, String(req.negativePrompt)].filter(Boolean).join(',');
        }
        const imagePath = await generateImageFile(prompt, overrides, req.signal);
        return {
            imagePath,
            format: 'png',
            prompt,
            negativePrompt: overrides.negativePrompt ?? getSettings().negativePrompt ?? '',
        };
    },
    async getCapabilities() {
        return getFreeimgCapabilities();
    },
    listPresets() {
        return [];
    },
    getCurrentPreset() {
        return null;
    },
    async switchPreset() {
        return null;
    },
    async getAvailableLoras() {
        return { names: [], includeWeight: false };
    },
};

/** 接管出图注册表：把 FreeImg 后端注册到出图注册表。后端还没注册返回 false。 */
async function applyWorkbenchTakeover() {
    if (workbenchApplied || workbenchApplying) {
        return workbenchApplied;
    }
    workbenchApplying = true;
    try {
        const registry = await getImageGenerationRegistry();
        if (!registry) {
            return false;
        }
        const current = registry.getImageGenerationProvider();
        if (!current) {
            // 内置后端还没注册（扩展还在加载），先等它出现
            console.warn('[freeimg] 出图后端还没注册，稍后重试');
            return false;
        }
        if (current === freeimgImageProvider) {
            workbenchApplied = true;
            return true;
        }
        if (!builtinImageProvider) {
            builtinImageProvider = current;
        }
        registry.setImageGenerationProvider(freeimgImageProvider);
        workbenchApplied = true;
        return true;
    } finally {
        workbenchApplying = false;
    }
}

/** 恢复工作台画室：把原内置后端注册回去。 */
async function restoreWorkbench() {
    if (!workbenchApplied) {
        return;
    }
    const registry = await getImageGenerationRegistry();
    if (registry && builtinImageProvider) {
        registry.setImageGenerationProvider(builtinImageProvider);
    }
    builtinImageProvider = null;
    workbenchApplied = false;
}

/** 勾选状态变化时立即应用或恢复接管。 */
async function setTakeoverWorkbench(enabled) {
    const settings = getSettings();
    settings.takeoverWorkbench = !!enabled;
    saveSettingsDebounced();
    if (!enabled) {
        await restoreWorkbench();
        return;
    }
    if (await applyWorkbenchTakeover()) {
        return;
    }
    if (registryUnavailable) {
        toastr.warning('工作台接管需要 Luker 2.9.0 及以上版本，当前版本没有出图注册表。', 'FreeImg 生图');
        return;
    }
    // 内置后端还没出现，再等两秒试一次
    setTimeout(async () => {
        if (getSettings().takeoverWorkbench) {
            await applyWorkbenchTakeover();
        }
    }, 2000);
}

/** 页面加载时若勾选了接管，等内置后端出现就接管。 */
function applyWorkbenchTakeoverWhenReady() {
    if (!getSettings().takeoverWorkbench) {
        return;
    }
    let tries = 0;
    const timer = setInterval(async () => {
        tries++;
        if (!getSettings().takeoverWorkbench || tries >= 20) {
            clearInterval(timer);
            return;
        }
        if (await applyWorkbenchTakeover()) {
            clearInterval(timer);
        }
    }, 500);
}

// ---- 画室走 Gitee ----
// 工作台画室出图走内置生图后端（按 Source 分发），不走出图注册表，所以
// 上面的注册表接管改不了画室。这个勾选改的是内置生图设置本身：
//   Source=OpenAI、连接=自动找的 Gitee 连接、模型=z-image-turbo。
// OpenAI 源调连接的 /images/generations；模型名不是 dall-e/gpt-image 时，
// quality/style/response_format 这些 OpenAI 专属字段都不会发，请求体只剩
// prompt/model/size/n，正好是 Gitee 接受的形状。
// 唯一卡住的地方是模型名：OpenAI 源的模型列表是写死的，没有 z-image-turbo，
// 生成前内置扩展还会把不在下拉里的模型重置掉。所以这里在 #sd_model 下拉里
// 补一个 z-image-turbo 选项，并用 MutationObserver 盯住它——内置扩展重载
// 列表（打开生图设置、点刷新、换预设）时会清掉补的选项，盯住才能补回去。
// 勾选前用户的生图设置先存下，取消勾选恢复。参考图和负向提示词在这条路
// 不生效（Gitee 没有 /images/edits，OpenAI 源也不发 negative 字段）。
// 全程只改设置和下拉 DOM，不改酒馆代码。

const STUDIO_GITEE_MODEL = 'z-image-turbo';
let studioGiteeApplied = false;
let sdModelObserver = null; // 盯住 #sd_model，列表被重载时把补的选项加回去
let sdModelObservedElement = null; // 当前被盯着的 #sd_model（面板重渲染会换一个元素）
let studioGiteeDomTimer = null; // 画室走 Gitee 开启时，定期把生图面板的显示值与模型选项补齐

/** 找 Gitee 连接：优先端点是 ai.gitee.com 的聊天补全连接，找不到再按名字 freeimg 找。 */
function findGiteeConnectionProfile() {
    const profiles = getContext()?.connectionProfiles?.list?.() || [];
    const isCompatible = (profile) => {
        const mode = String(profile?.mode || 'cc').trim();
        const api = String(profile?.api || '').trim().toLowerCase();
        return mode === 'cc' && (api === 'openai' || api === 'custom');
    };
    const endpointOf = (profile) => String(
        profile?.['api-url'] || profile?.['base-url'] || profile?.['proxy-url'] || '',
    ).trim();
    const byUrl = profiles.find((profile) => isCompatible(profile) && /ai\.gitee\.com/i.test(endpointOf(profile)));
    if (byUrl) {
        return byUrl;
    }
    return profiles.find((profile) => isCompatible(profile) && String(profile?.name || '').trim().toLowerCase() === 'freeimg') || null;
}

/** 保证 #sd_model 下拉里有指定模型的选项并选中它（生成前内置扩展会按下拉检查 model）。 */
function ensureSdModelOption(model) {
    const select = document.querySelector('#sd_model');
    const sd = extension_settings.sd;
    if (!select || !sd || !model) {
        return false;
    }
    if (!select.querySelector(`option[value="${model}"]`)) {
        const option = document.createElement('option');
        option.value = model;
        option.text = model;
        select.append(option);
    }
    select.value = model;
    return true;
}

/** 盯住 #sd_model：内置扩展重载模型列表时会清空下拉，补的选项丢了就加回去。 */
function startSdModelObserver() {
    const select = document.querySelector('#sd_model');
    if (!select || typeof MutationObserver === 'undefined') {
        return;
    }
    if (sdModelObserver && sdModelObservedElement === select) {
        return; // 已在盯着当前这个下拉
    }
    stopSdModelObserver();
    sdModelObserver = new MutationObserver(() => {
        if (!getSettings().studioGitee) {
            return;
        }
        const sd = extension_settings.sd;
        if (!sd || !sd.model) {
            return;
        }
        ensureSdModelOption(sd.model);
    });
    sdModelObserver.observe(select, { childList: true });
    sdModelObservedElement = select;
}

function stopSdModelObserver() {
    if (sdModelObserver) {
        sdModelObserver.disconnect();
        sdModelObserver = null;
    }
    sdModelObservedElement = null;
}

/**
 * 把生图面板的显示值与模型选项补齐。面板还没渲染出来时返回 false，
 * 由定时器稍后再试；只改显示值，不改生图设置本身。
 */
function applyStudioGiteeDom() {
    const select = document.querySelector('#sd_model');
    if (!select) {
        return false;
    }
    const sd = extension_settings.sd;
    if (!sd) {
        return false;
    }
    const sourceSelect = document.querySelector('#sd_source');
    if (sourceSelect) {
        sourceSelect.value = 'openai';
    }
    const profileSelect = document.querySelector('#sd_connection_profile');
    if (profileSelect && sd.connection_profile) {
        profileSelect.value = sd.connection_profile;
    }
    ensureSdModelOption(STUDIO_GITEE_MODEL);
    startSdModelObserver();
    return true;
}

/** 画室走 Gitee 开启时，定期补齐生图面板（面板可能还没渲染，列表也可能被重建）。 */
function startStudioGiteeDomTimer() {
    stopStudioGiteeDomTimer();
    studioGiteeDomTimer = setInterval(() => {
        if (!getSettings().studioGitee) {
            stopStudioGiteeDomTimer();
            return;
        }
        applyStudioGiteeDom();
    }, 1000);
}

function stopStudioGiteeDomTimer() {
    if (studioGiteeDomTimer) {
        clearInterval(studioGiteeDomTimer);
        studioGiteeDomTimer = null;
    }
}

/**
 * 把内置生图设置改成走 Gitee。返回 'ok'（设置与面板都已改好）、
 * 'ok-dom-pending'（设置已改好，面板还没渲染出来，定时器会稍后补齐）、
 * 'no-sd'（内置生图未加载）/ 'no-profile'（没找到 Gitee 连接）。
 * 设置本身不依赖面板是否渲染：生图生成读的是 extension_settings.sd，
 * 面板只是显示值，所以先改设置、面板稍后补。
 */
function applyStudioGitee() {
    const sd = extension_settings.sd;
    if (!sd) {
        return 'no-sd';
    }
    const profile = findGiteeConnectionProfile();
    if (!profile) {
        return 'no-profile';
    }
    const settings = getSettings();
    if (!settings.previousSdConfig) {
        settings.previousSdConfig = {
            source: sd.source,
            connection_profile: sd.connection_profile,
            model: sd.model,
        };
    }
    sd.source = 'openai';
    sd.connection_profile = String(profile.name);
    sd.model = STUDIO_GITEE_MODEL;
    saveSettingsDebounced();
    studioGiteeApplied = true;
    // 面板里的下拉只是显示值，生成读的是 extension_settings.sd；
    // 只改显示值、不触发 change 事件（触发会让内置扩展清空 model 再重载列表）。
    // 面板可能还没渲染（生图设置区收起时），这时先返回，定时器会等它出现再补。
    const domApplied = applyStudioGiteeDom();
    startStudioGiteeDomTimer();
    return domApplied ? 'ok' : 'ok-dom-pending';
}

/** 恢复勾选前的生图设置。 */
function restoreStudioGitee() {
    stopSdModelObserver();
    stopStudioGiteeDomTimer();
    const sd = extension_settings.sd;
    const settings = getSettings();
    const previousSdConfig = settings.previousSdConfig;
    if (sd && previousSdConfig) {
        sd.source = previousSdConfig.source;
        sd.connection_profile = previousSdConfig.connection_profile;
        sd.model = previousSdConfig.model;
        saveSettingsDebounced();
        const sourceSelect = document.querySelector('#sd_source');
        if (sourceSelect && previousSdConfig.source) {
            sourceSelect.value = previousSdConfig.source;
        }
        const profileSelect = document.querySelector('#sd_connection_profile');
        if (profileSelect && previousSdConfig.connection_profile) {
            profileSelect.value = previousSdConfig.connection_profile;
        }
        // 恢复后下拉还停留在 OpenAI 的模型列表：先给恢复的模型补一个选项，
        // 否则下次生成前内置扩展会把 model 重置成列表第一项。
        if (previousSdConfig.model) {
            ensureSdModelOption(previousSdConfig.model);
        }
        if (previousSdConfig.model !== STUDIO_GITEE_MODEL) {
            const giteeOption = document.querySelector(`#sd_model option[value="${STUDIO_GITEE_MODEL}"]`);
            if (giteeOption) {
                giteeOption.remove();
            }
        }
    } else {
        const giteeOption = document.querySelector(`#sd_model option[value="${STUDIO_GITEE_MODEL}"]`);
        if (giteeOption) {
            giteeOption.remove();
        }
    }
    settings.previousSdConfig = null;
    saveSettingsDebounced();
    studioGiteeApplied = false;
}

/** 勾选失败时把勾选打回去并告诉用户原因。 */
function uncheckStudioGitee(message) {
    getSettings().studioGitee = false;
    saveSettingsDebounced();
    $('#freeimg_studio_gitee').prop('checked', false);
    toastr.warning(message, 'FreeImg 生图');
}

/** 勾选状态变化时立即应用或恢复。 */
function setStudioGitee(enabled) {
    const settings = getSettings();
    settings.studioGitee = !!enabled;
    saveSettingsDebounced();
    if (!enabled) {
        restoreStudioGitee();
        return;
    }
    const status = applyStudioGitee();
    if (status === 'ok' || status === 'ok-dom-pending') {
        return;
    }
    if (status === 'no-profile') {
        uncheckStudioGitee('没找到 Gitee 连接：先在连接管理里新建一个 Custom 连接（聊天补全类型），端点填 https://ai.gitee.com/v1，建好后再勾选。');
        return;
    }
    // 内置生图还没加载，再等两秒试一次
    setTimeout(() => {
        if (!getSettings().studioGitee || studioGiteeApplied) {
            return;
        }
        const retry = applyStudioGitee();
        if (retry === 'no-profile') {
            uncheckStudioGitee('没找到 Gitee 连接：先在连接管理里新建一个 Custom 连接（聊天补全类型），端点填 https://ai.gitee.com/v1，建好后再勾选。');
        } else if (retry === 'no-sd') {
            uncheckStudioGitee('内置生图扩展未加载，画室走 Gitee 暂不可用。');
        }
    }, 2000);
}

/** 页面加载时若勾选了画室走 Gitee，等内置生图出现就改设置。 */
function applyStudioGiteeWhenReady() {
    if (!getSettings().studioGitee) {
        return;
    }
    let tries = 0;
    const timer = setInterval(() => {
        tries++;
        if (!getSettings().studioGitee || tries >= 20) {
            clearInterval(timer);
            return;
        }
        const status = applyStudioGitee();
        if (status === 'ok' || status === 'ok-dom-pending') {
            clearInterval(timer);
        }
    }, 500);
}

function addMenuButton() {
    const container = document.getElementById('extensionsMenu');
    if (!container) {
        return;
    }
    // 注意：图标本身的 .extensionsMenuExtensionButton 是 pointer-events: none，
    // 点击事件必须挂在外层 list-group-item 上（gallery / caption 都是这个结构），
    // 直接给图标绑 click 永远点不了（2026-11-28 踩过）。
    if (!document.getElementById('freeimg_menu_button')) {
        const button = document.createElement('div');
        button.id = 'freeimg_menu_button';
        button.classList.add('list-group-item', 'flex-container', 'flexGap5');
        const icon = document.createElement('div');
        icon.classList.add('fa-solid', 'fa-image', 'extensionsMenuExtensionButton');
        const text = document.createElement('span');
        text.textContent = 'FreeImg 生图';
        button.appendChild(icon);
        button.appendChild(text);
        button.title = 'FreeImg 生图：按输入框文字或当前对话出图';
        button.addEventListener('click', onGenerateClick);
        container.appendChild(button);
    }
    if (!document.getElementById('freeimg_convert_button')) {
        const convertButton = document.createElement('div');
        convertButton.id = 'freeimg_convert_button';
        convertButton.classList.add('list-group-item', 'flex-container', 'flexGap5');
        const convertIcon = document.createElement('div');
        convertIcon.classList.add('fa-solid', 'fa-wand-magic-sparkles', 'extensionsMenuExtensionButton');
        const convertText = document.createElement('span');
        convertText.textContent = '转提示词';
        convertButton.appendChild(convertIcon);
        convertButton.appendChild(convertText);
        convertButton.title = '把输入框文字或当前对话转成画面提示词，转完弹出，可复制，不出图';
        convertButton.addEventListener('click', onConvertClick);
        container.appendChild(convertButton);
    }
}

function bindSettings() {
    const settings = getSettings();
    $('#freeimg_api_key').val(settings.apiKey);
    $('#freeimg_size').val(settings.size);
    $('#freeimg_style').val(settings.stylePreset || '');
    $('#freeimg_steps').val(settings.steps);
    $('#freeimg_negative').val(settings.negativePrompt);
    $('#freeimg_summarize').prop('checked', !!settings.summarize);
    $('#freeimg_history').val(settings.historyCount);
    $('#freeimg_replace_builtin').prop('checked', !!settings.replaceBuiltin);
    $('#freeimg_takeover_workbench').prop('checked', !!settings.takeoverWorkbench);
    $('#freeimg_studio_gitee').prop('checked', !!settings.studioGitee);

    $('#freeimg_api_key').on('input', function () {
        settings.apiKey = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#freeimg_size').on('change', function () {
        settings.size = String($(this).val());
        saveSettingsDebounced();
    });
    $('#freeimg_style').on('change', function () {
        settings.stylePreset = String($(this).val() || '');
        const preset = STYLE_PRESETS.find((p) => p.id === settings.stylePreset);
        if (preset) {
            // 跟原项目一样：选预设自动切到它推荐的图片尺寸
            settings.size = preset.recommendedSize;
            $('#freeimg_size').val(preset.recommendedSize);
        }
        saveSettingsDebounced();
    });
    $('#freeimg_steps').on('input', function () {
        settings.steps = Math.max(1, Math.min(50, Number($(this).val()) || 8));
        saveSettingsDebounced();
    });
    $('#freeimg_negative').on('input', function () {
        settings.negativePrompt = String($(this).val() || '');
        saveSettingsDebounced();
    });
    $('#freeimg_summarize').on('change', function () {
        settings.summarize = !!$(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#freeimg_history').on('input', function () {
        settings.historyCount = Math.max(1, Math.min(20, Number($(this).val()) || 6));
        saveSettingsDebounced();
    });
    $('#freeimg_replace_builtin').on('change', function () {
        setReplaceBuiltin(!!$(this).prop('checked'));
    });
    $('#freeimg_takeover_workbench').on('change', function () {
        setTakeoverWorkbench(!!$(this).prop('checked'));
    });
    $('#freeimg_studio_gitee').on('change', function () {
        setStudioGitee(!!$(this).prop('checked'));
    });
}

export async function init() {
    getSettings();
    const settingsHtml = await renderExtensionTemplateAsync(getExtensionPath(), 'settings');
    $('#extensions_settings').append(settingsHtml);
    bindSettings();
    addMenuButton();
    applyReplaceBuiltinWhenReady();
    applyWorkbenchTakeoverWhenReady();
    applyStudioGiteeWhenReady();
    // 工作台接管需要 2.9.0+ 的出图注册表；没有就禁用该勾选
    getImageGenerationRegistry().then((registry) => {
        if (!registry) {
            $('#freeimg_takeover_workbench').prop('disabled', true);
            $('#freeimg_workbench_note').text('当前 Luker 版本没有出图注册表（需 2.9.0+），注册表接管不可用。');
        }
    });
}

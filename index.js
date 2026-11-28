// FreeImg 生图 — 独立扩展（third-party/freeimg）
// 按钮触发，不用斜杠命令：点输入框上方魔法棒菜单里的图片按钮出图。
// 输入框有文字 → 按文字出图；没文字 → 先选画什么内容（你自己/你的脸/
// 我/整个故事/最后的信息/原始最后一条消息/背景），再让当前聊天模型
// 提炼成一句画面描述出图。底层调 Gitee AI z-image-turbo（免费，约 100 张/天）。
// 魔法棒菜单里还有一个「转提示词」按钮：只把内容转成提示词、不出图，
// 转完弹出提示词，旁边有复制和生成图片两个按钮（输入框有文字转那段文字，
// 没文字先选内容再转）。
import {
    event_types,
    eventSource,
    generateQuietPrompt,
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

const defaultSettings = {
    apiKey: '',
    size: '1024x1024',
    steps: 8,
    negativePrompt: '文字,字母,水印,签名,模糊',
    summarize: true,
    historyCount: 6,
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

/** 按所选内容，让当前聊天模型把对话提炼成一句画面描述。只提炼正文内容，不加预设。 */
async function refinePrompt(choice) {
    const settings = getSettings();
    const context = getContext();
    const charName = context.name2 || '角色';
    const chatText = getRecentChatText(settings.historyCount);
    if (!chatText) {
        throw new Error('当前对话没有可参考的消息，先聊几句或在输入框里写提示词。');
    }
    // 约束：只根据对话正文内容提炼，不要加入角色预设、人物卡设定或对话之外的信息；
    // 正文里没提到的不要写（之前没加这句，模型会把人物卡里的设定也写进关键词）。
    const onlyText = '只根据对话正文内容提炼，不要加入角色预设、人物卡设定或对话之外的信息；正文里没提到的不要写。';
    // 转换要真的改写：去掉引号、对话和旁白语气，改成第三人称的画面描写，
    // 只保留看得见的东西（之前只说“只按正文”，模型就把原文照搬回来，
    // 用户 2026-11-28 反馈“转了跟没转一样”）。
    const rewrite = '去掉引号、对话和旁白语气，改成第三人称的画面描写，只保留看得见的东西。';
    const instructions = {
        character: `根据对话正文中对${charName}的描写，用一句简短的画面描述概括${charName}的外貌（种族、性别、年龄、服装、体型与外貌特征），只输出画面描述本身，不要解释、不要加引号，以“全身肖像，”开头。${onlyText}${rewrite}`,
        face: `根据对话正文中对${charName}的描写，用一句简短的画面描述概括${charName}的面部（五官、表情、发型、发饰、上身着装），只输出画面描述本身，不要解释、不要加引号，以“面部特写，”开头，不要描述脖子以下。${onlyText}${rewrite}`,
        user: `根据对话正文中对用户的描写，用一句简短的画面描述概括用户的外貌（种族、性别、年龄、服装、体型与外貌特征），只输出画面描述本身，不要解释、不要加引号，以“全身肖像，”开头。${onlyText}${rewrite}`,
        scenario: `根据最近对话的正文内容，用一句简短的画面描述概括最近发生的剧情、${charName}的外貌和周围环境，只输出画面描述本身，不要解释、不要加引号。${onlyText}${rewrite}`,
        last: `只根据下面这条消息的正文内容提炼画面关键词，概括其中的场景、人物动作和表情，只输出画面描述本身，不要解释、不要加引号。不要加入角色预设、人物卡设定或这条消息之外的任何信息，消息里没提到的不要写。${rewrite}消息：\n${getLastMessageText()}`,
        background: `根据对话正文内容，用一句简短的画面描述概括${charName}周围的环境（地点、时间、天气、光线），只输出画面描述本身，不要解释、不要加引号，以“背景，”开头，不要提及角色。${onlyText}${rewrite}`,
    };
    const quietPrompt = instructions[choice] || instructions.scenario;
    const reply = await generateQuietPrompt({ quietPrompt });
    const prompt = String(reply || '').trim();
    if (!prompt) {
        throw new Error('模型没有返回画面描述，再试一次。');
    }
    return prompt.slice(0, PROMPT_MAX_CHARS);
}

/** 把输入框里的一段文字直接转换成一句画面提示词（只按这段文字转）。 */
async function refineInputText(text) {
    const quietPrompt = `把下面这段文字改写成一句画面提示词：去掉引号、对话和旁白语气，改成第三人称的画面描写，只保留看得见的东西（场景、人物、动作、表情、环境）；只按这段文字改写，不要加入角色预设、人物卡设定或这段文字之外的信息。只输出提示词本身，不要解释、不要加引号。文字：\n${text}`;
    const reply = await generateQuietPrompt({ quietPrompt });
    const prompt = String(reply || '').trim();
    if (!prompt) {
        throw new Error('模型没有返回提示词，再试一次。');
    }
    return prompt.slice(0, PROMPT_MAX_CHARS);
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

/** 调 Gitee AI 生图，返回 base64（不含 data: 前缀）。502 退避重试 2 次。 */
async function generateImage(prompt) {
    const settings = getSettings();
    const { width, height } = parseSize(settings.size);
    const body = {
        model: MODEL,
        prompt,
        width,
        height,
        num_inference_steps: Number(settings.steps) || 8,
        negative_prompt: settings.negativePrompt || '',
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

/** 用给定的提示词出图并作为角色消息发进对话。失败时抛错，由调用方提示。
 *  生图按钮与转提示词弹窗共用。 */
async function generateAndSendImage(prompt) {
    const settings = getSettings();
    if (!settings.apiKey) {
        throw new Error('先在扩展设置里填 Gitee AI 令牌（FreeImg 生图设置）。');
    }
    const context = getContext();
    if (!Array.isArray(context.chat)) {
        throw new Error('没有打开的对话，先选个角色聊几句。');
    }
    // 生成提示常驻不消失，直到出图完成或报错才清掉（默认几秒就没了）
    const toast = toastr.info('正在出图…', 'FreeImg 生图', { timeOut: 0, extendedTimeOut: 0 });
    try {
        const base64 = await generateImage(prompt);
        const characterName = context.groupId ? 'group' : (context.name2 || 'freeimg');
        const imagePath = await saveBase64AsFile(base64, characterName, `freeimg_${Date.now()}`, 'png');
        await sendImageMessage(prompt, imagePath);
        toastr.success('出图完成。', 'FreeImg 生图');
    } finally {
        toastr.clear(toast);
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
            if (choice === 'rawLast') {
                // 原始最后一条消息：原文直接当提示词出图，不走模型提炼
                // （用户 2026-11-28 15:28 明确要求保留这个行为）
                prompt = getLastMessageText().slice(0, PROMPT_MAX_CHARS);
                if (!prompt) {
                    throw new Error('没有可用的最后一条消息。');
                }
            } else if (settings.summarize) {
                try {
                    prompt = await refinePrompt(choice);
                } catch (err) {
                    // 提炼走的是酒馆当前聊天模型，不是 Gitee：报错要分清，否则
                    // 用户会误以为 Gitee 令牌有问题（2026-11-28 真实案例）。
                    throw new Error('提炼画面时聊天接口报错（不是 Gitee 令牌的问题）：' + (err?.message || err));
                }
            } else {
                prompt = getRecentChatText(settings.historyCount).slice(0, PROMPT_MAX_CHARS);
                if (!prompt) {
                    throw new Error('当前对话没有可参考的消息，先聊几句或在输入框里写提示词。');
                }
            }
        }
        await generateAndSendImage(prompt);
    } catch (err) {
        console.error('[freeimg] 生成失败', err);
        toastr.error(String(err?.message || err || '生图失败。'), 'FreeImg 生图');
    } finally {
        isGenerating = false;
    }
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
    $('#freeimg_steps').val(settings.steps);
    $('#freeimg_negative').val(settings.negativePrompt);
    $('#freeimg_summarize').prop('checked', !!settings.summarize);
    $('#freeimg_history').val(settings.historyCount);

    $('#freeimg_api_key').on('input', function () {
        settings.apiKey = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#freeimg_size').on('change', function () {
        settings.size = String($(this).val());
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
    $('#freeimg_generate_btn').on('click', onGenerateClick);
    $('#freeimg_convert_btn').on('click', onConvertClick);
}

export async function init() {
    getSettings();
    const settingsHtml = await renderExtensionTemplateAsync(getExtensionPath(), 'settings');
    $('#extensions_settings').append(settingsHtml);
    bindSettings();
    addMenuButton();
}
